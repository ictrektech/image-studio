import { describe, expect, it } from 'vitest'
import type { JobRecord, ModelInfo } from '../../api/client'
import { applyRuntimeDefaults } from '../../generationDefaults'
import { initialPayload } from '../../pages/GeneratePage'
import { buildSnapshot, filterByCapabilities, reusePatch } from './buildSnapshot'
import { diffParams } from './diffParams'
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

  it('复用链路：buildSnapshot → reusePatch → applyRuntimeDefaults 保留来源参数', () => {
    const sourced = {
      ...job,
      scheduler: 'karras', clip_skip: 2, guidance: 3.5, eta: 0.5,
      hires: true, hires_scale: 1.5, hires_steps: 18,
      weight_type: 'q8_0', max_vram: 2, vae_tiling: true, vae_tile_size: '256x256',
    } as unknown as JobRecord
    const patch = reusePatch(buildSnapshot(sourced, models))
    const applied = applyRuntimeDefaults(
      { ...initialPayload, ...patch, model_key: 'sd15', model_variant: '' },
      models[0],
      false,
    )
    expect(applied).toMatchObject({
      scheduler: 'karras', clip_skip: 2, guidance: 3.5, eta: 0.5,
      hires: true, hires_scale: 1.5, hires_steps: 18,
      weight_type: 'q8_0', max_vram: 2, vae_tiling: true, vae_tile_size: '256x256',
    })
  })
})
