import { describe, expect, it } from 'vitest'
import type { GeneratePayload, JobRecord, ModelInfo } from '../../api/client'
import { applyRuntimeDefaults, isPristineDefaultTemplate, resolveTemplateApply, switchModelDefaults } from '../../generationDefaults'
import { resolveReuse } from './reuseApply'
import { initialPayload, SELECTED_MODEL_STORAGE_KEY } from '../../pages/GeneratePage'
import { buildSnapshot, filterByCapabilities, reusePatch } from './buildSnapshot'
import { diffParams, diffParamsMulti } from './diffParams'
import { normalizeValue } from './normalize'
import { PARAM_BY_KEY, PARAM_SCHEMA } from './paramSchema'
import type { ParamSnapshot } from './types'

function snap(overrides: Partial<ParamSnapshot['params']> = {}, extra: Partial<ParamSnapshot> = {}): ParamSnapshot {
  return {
    jobId: 'job_a',
    filename: 'output.png',
    modelKey: 'sd15',
    modelVariant: '',
    modelLabel: 'SD 1.5',
    modelKnown: true,
    createdAt: '2026-01-01T00:00:00Z',
    prompt: 'a cat',
    size: { width: 768, height: 768 },
    params: {
      prompt: 'a cat',
      negative_prompt: '',
      model_key: 'sd15',
      model_variant: '',
      width: 768,
      height: 768,
      steps: 30,
      cfg_scale: 7,
      sampler: 'euler_a',
      seed: 42,
      batch_count: 1,
      strength: 0.75,
      hires: false,
      vae_tiling: false,
      video_frames: 0,
      ...overrides,
    },
    notApplicable: [],
    unknown: [],
    seedKind: 'fixed',
    resolvedSeed: null,
    source: 'local',
    ...extra,
  }
}

describe('diffParams：防误报硬规则', () => {
  it('同一组参数生成两次：差异为 0', () => {
    const { summary } = diffParams(snap(), snap())
    expect(summary.changed).toBe(0)
    expect(summary.unsetValue).toBe(0)
    expect(summary.invalid).toBe(0)
    expect(summary.missing).toBe(0)
  })

  it('只改 seed：只有 1 项不同', () => {
    const { rows, summary } = diffParams(snap({ seed: 42 }), snap({ seed: 43 }))
    expect(summary.changed).toBe(1)
    expect(rows.filter(row => row.status === 'changed').map(row => row.key)).toEqual(['seed'])
  })

  it('512 vs 768：画布行不同，且行数是 1', () => {
    const right = snap({ width: 512, height: 512 }, { size: { width: 512, height: 512 } })
    const { rows, summary } = diffParams(snap(), right)
    expect(summary.changed).toBe(1)
    expect(rows.find(row => row.key === 'size')).toMatchObject({ left: '768×768', right: '512×512', status: 'changed' })
  })

  it('float 精度内不误报：7 vs 7.004', () => {
    const { summary } = diffParams(snap({ cfg_scale: 7 }), snap({ cfg_scale: 7.004 }))
    expect(summary.changed).toBe(0)
  })

  it('float 超出精度要报：0.75 vs 0.8', () => {
    const { rows } = diffParams(snap({ strength: 0.75 }), snap({ strength: 0.8 }))
    expect(rows.find(row => row.key === 'strength')?.status).toBe('changed')
  })

  it('bool 三态：null（未设置）与 false 都折叠为 unset，不算差异', () => {
    const left = snap({ vae_tiling: null as unknown as boolean })
    const right = snap({ vae_tiling: false })
    const { rows } = diffParams(left, right)
    expect(rows.find(row => row.key === 'vae_tiling')?.status).toBe('same')
  })

  it('unset vs 具体值：算"默认值差异"，不算 changed', () => {
    const { rows, summary } = diffParams(snap({ clip_skip: -1 }), snap({ clip_skip: 2 }))
    expect(rows.find(row => row.key === 'clip_skip')?.status).toBe('unset-value')
    expect(summary.changed).toBe(0)
    expect(summary.unsetValue).toBe(1)
  })

  it('v-router 缺字段：标 missing，不算 changed', () => {
    const right = snap({ steps: 20 }, { unknown: ['steps'], source: 'v-router' })
    const { rows, summary } = diffParams(snap({ steps: 30 }), right)
    expect(rows.find(row => row.key === 'steps')?.status).toBe('missing')
    expect(summary.changed).toBe(0)
    expect(summary.missing).toBeGreaterThan(0)
  })

  it('模型能力表判定不支持：标 not-applicable，即便数值不同', () => {
    const right = snap({ strength: 0 }, { notApplicable: ['strength'] })
    const { rows, summary } = diffParams(snap({ strength: 0.75 }), right)
    expect(rows.find(row => row.key === 'strength')?.status).toBe('not-applicable')
    expect(summary.changed).toBe(0)
  })

  it('recorded_fields 缺 width/height：画布行标 missing，不当成差异', () => {
    const right = snap({}, { unknown: ['height'] })
    const { rows, summary } = diffParams(snap(), right)
    const row = rows.find(item => item.key === 'size')
    expect(row?.status).toBe('missing')
    expect(summary.changed).toBe(0)
  })

  it('逗号分隔的自由文本按集合语义比：顺序无关', () => {
    const left = snap({ tensor_type_rules: 'q4_0=f32,q8_0=f16' })
    const right = snap({ tensor_type_rules: ' q8_0=f16 , q4_0=f32 ' })
    const { rows } = diffParams(left, right)
    expect(rows.find(row => row.key === 'tensor_type_rules')?.status).toBe('same')
  })

  it('seed 均为 -1（随机）：判为相同，并带"随机"说明', () => {
    const left = snap({ seed: -1 })
    const right = snap({ seed: -1 })
    const row = diffParams(left, right).rows.find(item => item.key === 'seed')
    expect(row?.status).toBe('same')
    expect(row?.detailKey).toBe('compareSeedRandom')
  })

  it('sampler 大小写与空格不敏感', () => {
    const { rows } = diffParams(snap({ sampler: 'Euler_A' }), snap({ sampler: ' euler_a ' }))
    expect(rows.find(row => row.key === 'sampler')?.status).toBe('same')
  })

  it('max_vram 按 float 比较：1.5 vs 1.0 判 changed', () => {
    const { rows } = diffParams(snap({ max_vram: 1.5 }), snap({ max_vram: 1.0 }))
    expect(rows.find(row => row.key === 'max_vram')?.status).toBe('changed')
  })

  it('negative_prompt 空串是真实值：blurry vs 空负向判 changed', () => {
    const { rows } = diffParams(snap({ negative_prompt: 'blurry' }), snap({ negative_prompt: '' }))
    expect(rows.find(row => row.key === 'negative_prompt')?.status).toBe('changed')
  })
})

describe('paramSchema 完整性', () => {
  it('覆盖 GeneratePage.initialPayload 的全部生成参数键', () => {
    const expected = new Set(Object.keys(initialPayload).filter(key => key !== 'width' && key !== 'height'))
    expected.add('size')
    const actual = new Set(PARAM_SCHEMA.map(spec => String(spec.key)))
    expect([...expected].filter(key => !actual.has(key))).toEqual([])
    expect([...actual].filter(key => !expected.has(key))).toEqual([])
  })
})

describe('normalizeValue', () => {
  it('NaN / 非数字标 invalid', () => {
    const result = normalizeValue(PARAM_BY_KEY.cfg_scale, 'abc')
    expect(result.invalid).toBe(true)
  })

  it('整数精度直接截断', () => {
    expect(normalizeValue(PARAM_BY_KEY.steps, 30.9).display).toBe('30')
  })

  it('kvset 统一大小写与顺序', () => {
    const a = normalizeValue(PARAM_BY_KEY.tensor_type_rules, 'A=1,b=2')
    const b = normalizeValue(PARAM_BY_KEY.tensor_type_rules, 'b=2, a=1')
    expect(a.compare).toBe(b.compare)
  })

  it('prompt 保留换行、折叠行尾空白', () => {
    const result = normalizeValue(PARAM_BY_KEY.prompt, 'line1   \r\n\r\n\r\nline2  ')
    expect(result.compare).toBe('line1\n\nline2')
  })
})

describe('复用 patch', () => {
  const snapshot = (): ParamSnapshot => snap({
    init_job_id: 'job_src', init_filename: 'output.png', init_input_id: '',
    batch_count: 4, steps: 30, seed: 42, width: 768, height: 768,
  })

  it('排除 init_*、模型身份与 batch_count', () => {
    const patch = reusePatch(snapshot())
    expect(patch.init_job_id).toBeUndefined()
    expect(patch.init_filename).toBeUndefined()
    expect(patch.model_key).toBeUndefined()
    expect(patch.batch_count).toBeUndefined()
    expect(patch.steps).toBe(30)
    expect(patch.width).toBeUndefined()
  })

  it('勾选画布尺寸后才带 width/height', () => {
    const patch = reusePatch(snapshot(), { includeSize: true })
    expect(patch.width).toBe(768)
    expect(patch.height).toBe(768)
  })

  it('不把 v-router 未记录的字段带过去', () => {
    const patch = reusePatch(snap({ sampler: 'euler_a' }, { unknown: ['sampler'] }))
    expect(patch.sampler).toBeUndefined()
  })

  it('按目标模型能力表过滤，回报被跳过的键', () => {
    const { patch, skipped } = filterByCapabilities({ strength: 0.75, steps: 30 }, { strength: false })
    expect(patch.strength).toBeUndefined()
    expect(patch.steps).toBe(30)
    expect(skipped).toEqual(['strength'])
  })
})

describe('buildSnapshot', () => {
  const models: ModelInfo[] = [
    {
      key: 'sd15', name: 'SD 1.5', model_id: 'sd15', source: 'local', family: 'sd', capabilities: ['txt2img'],
      preferred: false, description: '', expected_files: [], access_path: '/models/sd15.gguf',
      status: 'ready',
      runtime: { defaults: {}, parameters: { strength: false } },
    },
  ]

  const job = {
    job_id: 'job_1', user_key: 'u', status: 'succeeded', model_path: '/models/sd15.gguf', progress: 1,
    outputs: ['output.png'], error: '', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
    prompt: 'a cat', negative_prompt: '', model_key: 'sd15', model_variant: '', init_job_id: '',
    init_filename: '', init_input_id: '', width: 768, height: 768, steps: 30, cfg_scale: 7, strength: 0.75,
    sampler: 'euler_a', seed: 42, batch_count: 1, scheduler: '', clip_skip: -1, guidance: 0, img_cfg_scale: 0,
    eta: 0, flow_shift: 0, high_noise_steps: 0, high_noise_cfg_scale: 0, high_noise_sampler: '',
    slg_scale: 0, skip_layer_start: 0.01, skip_layer_end: 0.2, rng: '', sampler_rng: '', prediction: '',
    weight_type: '', tensor_type_rules: '', cache_mode: '', cache_option: '', qwen_image_layers: 0,
    hires: false, hires_scale: 0, hires_width: 0, hires_height: 0, hires_steps: 0, hires_denoising_strength: 0,
    video_frames: 0, fps: 0, vae_tiling: false, vae_tile_size: '', vae_tile_overlap: 0, temporal_tiling: false,
    temporal_tile_frames: 0, temporal_tile_overlap: 0, max_vram: 0, stream_layers: false, auto_fit: false,
    clip_on_cpu: false, offload_to_cpu: false, vae_cpu_fallback: false, backend: '', params_backend: '',
  } as unknown as JobRecord

  it('从 JobRecord 抽参数，并按模型能力表算 notApplicable', () => {
    const snapshot = buildSnapshot(job, models)
    expect(snapshot.seedKind).toBe('fixed')
    expect(snapshot.source).toBe('local')
    expect(snapshot.notApplicable).toContain('strength')
    expect(snapshot.params.steps).toBe(30)
    expect(snapshot.size).toEqual({ width: 768, height: 768 })
  })

  it('模型不在列表里：降级为未知模型，不判 not-applicable', () => {
    const snapshot = buildSnapshot({ ...job, model_key: 'removed-model' } as JobRecord, models)
    expect(snapshot.modelKnown).toBe(false)
    // 模型名回退成 key（不伪造名称），能力判定保持空，避免把老任务误标「不适用」
    expect(snapshot.modelLabel).toBe('removed-model')
    expect(snapshot.notApplicable).toEqual([])
  })

  it('模型列表未加载（拉取失败）：同样不判定不支持项', () => {
    const snapshot = buildSnapshot(job, [])
    expect(snapshot.modelKnown).toBe(false)
    expect(snapshot.notApplicable).toEqual([])
    expect(snapshot.modelLabel).toBe('sd15')
  })

  it('v-router 任务：未持久化字段进 unknown', () => {
    const snapshot = buildSnapshot({ ...job, model_key: 'v-router/flux' } as JobRecord, models)
    expect(snapshot.source).toBe('v-router')
    expect(snapshot.unknown).toContain('sampler_rng')
    expect(snapshot.unknown).not.toContain('steps')
  })

  it('recorded_fields 精确判定 unknown：不再依赖 v-router 启发式', () => {
    const partial = {
      ...job, model_key: 'v-router/flux',
      metadata: { parameters: { recorded_fields: ['prompt', 'negative_prompt', 'model_key', 'model_variant', 'width', 'height', 'steps', 'cfg_scale', 'strength', 'sampler', 'seed', 'batch_count', 'video_frames', 'fps'] } },
    } as unknown as JobRecord
    const snapshot = buildSnapshot(partial, models)
    expect(snapshot.unknown).toContain('scheduler')
    expect(snapshot.unknown).not.toContain('steps')

    const allKeys = PARAM_SCHEMA.filter(spec => spec.key !== 'size' && !spec.hidden).map(spec => String(spec.key))
    const full = { ...job, metadata: { parameters: { recorded_fields: allKeys } } } as unknown as JobRecord
    expect(buildSnapshot(full, models).unknown).toEqual([])
  })

  it('outputs_meta：随机 seed 解析到真实值后参与 diff 与复用', () => {
    const resolved = {
      ...job, seed: -1, outputs: ['output.png'],
      metadata: { outputs_meta: [{ filename: 'output.png', seed: 12345, seed_resolved: true }] },
    } as unknown as JobRecord
    const snapshot = buildSnapshot(resolved, models)
    expect(snapshot.seedKind).toBe('random')
    expect(snapshot.resolvedSeed).toBe(12345)
    expect(snapshot.params.seed).toBe(12345)
    expect(reusePatch(snapshot).seed).toBe(12345)
    expect(reusePatch(snapshot, { useRealSeed: false }).seed).toBe(-1)

    const unresolved = {
      ...job, seed: -1, outputs: ['output.png'],
      metadata: { outputs_meta: [{ filename: 'output.png', seed: null, seed_resolved: false }] },
    } as unknown as JobRecord
    const other = buildSnapshot(unresolved, models)
    expect(other.resolvedSeed).toBeNull()
    expect(other.params.seed).toBe(-1)
    expect(diffParams(snapshot, other).rows.find(row => row.key === 'seed')?.status).toBe('unset-value')
  })

  it('复用链路：buildSnapshot → reusePatch → applyRuntimeDefaults → 回贴 patch 保留来源参数', () => {
    const sourced = {
      ...job,
      scheduler: 'karras', clip_skip: 2, guidance: 3.5, eta: 0.5,
      hires: true, hires_scale: 1.5, hires_steps: 18,
      weight_type: 'q8_0', max_vram: 2, vae_tiling: true, vae_tile_size: '256x256',
    } as unknown as JobRecord
    const patch = reusePatch(buildSnapshot(sourced, models))
    const filled = applyRuntimeDefaults(
      { ...initialPayload, ...patch, model_key: 'sd15', model_variant: '' },
      models[0],
      false,
    )
    // 兜底已恢复常量默认值，来源参数必须靠最后回贴 patch 生效（与 GeneratePage 一致）
    const applied = { ...filled, ...patch }
    expect(applied).toMatchObject({
      scheduler: 'karras', clip_skip: 2, guidance: 3.5, eta: 0.5,
      hires: true, hires_scale: 1.5, hires_steps: 18,
      weight_type: 'q8_0', max_vram: 2, vae_tiling: true, vae_tile_size: '256x256',
    })
  })
})

describe('模型切换重置与复用守卫', () => {
  const modelWith = (
    key: string,
    defaults: Partial<GeneratePayload> = {},
    parameters?: Record<string, boolean>,
  ): ModelInfo => ({
    key, name: key, model_id: key, source: 'local', family: 'sd', capabilities: ['txt2img'],
    preferred: false, description: '', expected_files: [], access_path: `/models/${key}.gguf`,
    status: 'ready',
    runtime: { defaults, parameters },
  })

  const oldModel = modelWith('l4t', {
    weight_type: 'q4_0', max_vram: 2, backend: 'cuda', params_backend: 'cuda',
    cache_mode: 'easycache', cache_option: 'opt', tensor_type_rules: 'q4_0=f32',
    hires: true, hires_steps: 18, vae_tile_size: '256x256', vae_tile_overlap: 0.8,
    temporal_tiling: true, temporal_tile_frames: 8,
  })
  const plainModel = modelWith('plain')
  const entries = [oldModel, plainModel].map(model => ({ base: model, variantId: '', active: model }))

  it('换到无这些默认值的模型：模型专属字段回到新模型默认/空值', () => {
    const withOldDefaults = applyRuntimeDefaults({ ...initialPayload, model_key: 'l4t' }, oldModel, false)
    expect(withOldDefaults.weight_type).toBe('q4_0')
    const switched = switchModelDefaults(
      withOldDefaults,
      { key: 'plain', variantId: '', model: plainModel },
      null,
    )
    expect(switched).toMatchObject({
      model_key: 'plain',
      weight_type: '', max_vram: 0, backend: '', params_backend: '',
      cache_mode: '', cache_option: '', tensor_type_rules: '',
      hires: false, hires_steps: 0, vae_tile_size: '', vae_tile_overlap: 0.5,
      temporal_tiling: false, temporal_tile_frames: 4,
    })
  })

  it('换到自带默认值的模型：采用新模型的默认值', () => {
    const next = modelWith('next', { weight_type: 'f16', max_vram: 1.5, hires: true, hires_steps: 12, backend: 'cpu' })
    const switched = switchModelDefaults(
      { ...initialPayload, model_key: 'l4t', weight_type: 'q4_0', max_vram: 2 },
      { key: 'next', variantId: '', model: next },
      null,
    )
    expect(switched).toMatchObject({
      weight_type: 'f16', max_vram: 1.5, hires: true, hires_steps: 12, backend: 'cpu',
    })
  })

  it('同一模型内改参数后再切换回来：恢复本地存储，不丢用户编辑', () => {
    const edited: GeneratePayload = {
      ...initialPayload, model_key: 'l4t', weight_type: 'q5_0', max_vram: 3, hires: true, prompt: 'my edit',
    }
    const restored = switchModelDefaults(
      { ...initialPayload, model_key: 'plain' },
      { key: 'l4t', variantId: '', model: oldModel },
      edited,
    )
    expect(restored).toBe(edited)
  })

  it('换模型保留用户改过的提示词与核心输入', () => {
    const edited: GeneratePayload = { ...initialPayload, prompt: 'my prompt', negative_prompt: 'bad', seed: 123 }
    const switched = switchModelDefaults(edited, { key: 'plain', variantId: '', model: plainModel }, null)
    expect(switched.prompt).toBe('my prompt')
    expect(switched.negative_prompt).toBe('bad')
    expect(switched.seed).toBe(123)
  })

  it('模型列表未就绪（空列表）：resolveReuse 返回 not-ready，不产生 payload 更新', () => {
    const resolved = resolveReuse({ patch: { steps: 30 }, modelKey: 'sd15', modelVariant: '' }, [])
    expect(resolved.status).toBe('not-ready')
    expect('update' in resolved).toBe(false)
  })

  it('来源模型不在列表（已删 / v-router）：resolveReuse 返回 unavailable，不产生 payload 更新', () => {
    const resolved = resolveReuse({ patch: { steps: 30 }, modelKey: 'removed-model', modelVariant: '' }, entries)
    expect(resolved.status).toBe('unavailable')
    expect('update' in resolved).toBe(false)
  })

  it('模板指定模型不可用（含列表未就绪）：resolveTemplateApply 不改 payload', () => {
    expect(resolveTemplateApply(initialPayload, { model_key: 'removed-model', steps: 12 }, entries))
      .toEqual({ status: 'missing-model', explicit: true })
    expect(resolveTemplateApply(initialPayload, { model_key: 'sd15', steps: 12 }, []))
      .toEqual({ status: 'missing-model', explicit: true })
  })

  it('模板显式指定有效模型：写入 model_key/model_variant 并触发默认值推导', () => {
    const resolved = resolveTemplateApply(
      { ...initialPayload, model_key: 'plain', model_variant: '' },
      { model_key: 'l4t', model_variant: '', steps: 12 },
      entries,
    )
    expect(resolved.status).toBe('applied')
    if (resolved.status !== 'applied') return
    expect(resolved.payload).toMatchObject({ model_key: 'l4t', model_variant: '', steps: 12, weight_type: 'q4_0', max_vram: 2 })
  })

  it('模板正常套用：未指定模型沿用当前模型并触发默认值推导', () => {
    const resolved = resolveTemplateApply(
      { ...initialPayload, model_key: 'l4t', model_variant: '' },
      { steps: 12 },
      entries,
    )
    expect(resolved.status).toBe('applied')
    if (resolved.status !== 'applied') return
    expect(resolved.payload).toMatchObject({ model_key: 'l4t', steps: 12, weight_type: 'q4_0', max_vram: 2 })
  })

  it('首次使用判定：localStorage 为空时 pristine=true，之后写入 selected key 不改变已冻结结果', () => {
    const data = new Map<string, string>()
    const storage = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => { data.set(key, value) },
    }
    const pristine = isPristineDefaultTemplate(storage, SELECTED_MODEL_STORAGE_KEY)
    storage.setItem(SELECTED_MODEL_STORAGE_KEY, 'sd-turbo::')
    expect(pristine).toBe(true)
    expect(isPristineDefaultTemplate(storage, SELECTED_MODEL_STORAGE_KEY)).toBe(false)
  })

  it('首次使用判定：localStorage 已有 selected key 时 pristine=false', () => {
    const data = new Map<string, string>([[SELECTED_MODEL_STORAGE_KEY, 'sd15::']])
    const storage = { getItem: (key: string) => data.get(key) ?? null }
    expect(isPristineDefaultTemplate(storage, SELECTED_MODEL_STORAGE_KEY)).toBe(false)
  })

  it('来源模型存在：按目标能力过滤并回贴来源 patch', () => {
    const target = modelWith('sd15', { cfg_scale: 1, weight_type: '' }, { strength: false })
    const resolved = resolveReuse(
      { patch: { cfg_scale: 7, strength: 0.75, weight_type: 'q8_0', steps: 30 }, modelKey: 'sd15', modelVariant: '' },
      [{ base: target, variantId: '', active: target }],
    )
    expect(resolved.status).toBe('applied')
    if (resolved.status !== 'applied') return
    expect(resolved.skipped).toEqual(['strength'])
    const next = resolved.update({ ...initialPayload, model_key: 'other', strength: 0.5 })
    expect(next).toMatchObject({
      model_key: 'sd15', model_variant: '', cfg_scale: 7, weight_type: 'q8_0', steps: 30, strength: 0.5,
    })
  })
})

describe('diffParamsMulti：多图并排列', () => {
  it('三张图：每张一列，行状态取全部列是否一致', () => {
    const { rows, summary } = diffParamsMulti([
      snap({ seed: 42, steps: 30 }),
      snap({ seed: 42, steps: 30 }),
      snap({ seed: 43, steps: 30 }),
    ])
    const seed = rows.find(row => row.key === 'seed')!
    expect(seed.values).toEqual(['42', '42', '43'])
    expect(seed.status).toBe('changed')
    expect(seed.differs).toEqual([false, false, true])
    expect(summary.changed).toBe(1)
  })

  it('切换基准列后，differs 跟着变', () => {
    const snapshots = [snap({ seed: 42 }), snap({ seed: 42 }), snap({ seed: 43 })]
    const row = diffParamsMulti(snapshots, 2).rows.find(item => item.key === 'seed')!
    expect(row.values).toEqual(['42', '42', '43'])
    expect(row.differs).toEqual([true, true, false])
    expect(row.status).toBe('changed')
  })

  it('三张完全一致：状态 same，无列高亮', () => {
    const { rows } = diffParamsMulti([snap(), snap(), snap()])
    const seed = rows.find(row => row.key === 'seed')!
    expect(seed.status).toBe('same')
    expect(seed.differs).toEqual([false, false, false])
  })

  it('任一列缺字段：整行 missing，不判 changed', () => {
    const { rows, summary } = diffParamsMulti([
      snap({ steps: 30 }),
      snap({ steps: 20 }, { unknown: ['steps'], source: 'v-router' }),
      snap({ steps: 30 }),
    ])
    const steps = rows.find(row => row.key === 'steps')!
    expect(steps.status).toBe('missing')
    expect(steps.differs).toEqual([false, false, false])
    expect(summary.changed).toBe(0)
  })

  it('非法基准下标回退到第一列，不崩溃', () => {
    const row = diffParamsMulti([snap({ seed: 42 }), snap({ seed: 43 })], Number.NaN)
      .rows.find(item => item.key === 'seed')!
    expect(row.differs).toEqual([false, true])
  })

  it('不支持且非法的依赖字段在单对比和多图对比中状态一致', () => {
    const left = snap({ hires: false, hires_scale: 'bad' as unknown as number })
    const right = snap({ hires: false, hires_scale: 'bad' as unknown as number })
    const two = diffParams(left, right).rows.find(row => row.key === 'hires_scale')
    const multi = diffParamsMulti([left, right]).rows.find(row => row.key === 'hires_scale')
    expect(two?.status).toBe('invalid')
    expect(multi?.status).toBe('invalid')
  })
})
