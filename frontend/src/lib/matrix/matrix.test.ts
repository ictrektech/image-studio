import { describe, expect, it } from 'vitest'
import type { GeneratePayload, JobRecord } from '../../api/client'
import {
  expandMatrixPayloads, isCfgValue, isSeedValue, isStepsValue, loadMatrixGroups, MATRIX_GROUP_STORAGE_KEY,
  MATRIX_MAX_COMBOS, MatrixError, matrixCombos, matrixComboCount, matrixTemplatePayload, parseValueTokens, sameAxes,
  saveMatrixGroup, type MatrixAxes, type MatrixGroup,
} from './matrix'

function basePayload(overrides: Partial<GeneratePayload> = {}): GeneratePayload {
  return {
    prompt: 'a cat',
    negative_prompt: '',
    model_key: 'sd15',
    model_variant: '',
    init_job_id: '',
    init_filename: '',
    init_input_id: '',
    width: 512,
    height: 512,
    steps: 20,
    cfg_scale: 7,
    strength: 0.75,
    sampler: 'euler_a',
    seed: -1,
    batch_count: 2,
    scheduler: '',
    clip_skip: -1,
    guidance: 0,
    img_cfg_scale: 0,
    eta: 0,
    flow_shift: 0,
    high_noise_steps: 0,
    high_noise_cfg_scale: 0,
    high_noise_sampler: '',
    slg_scale: 0,
    skip_layer_start: 0.01,
    skip_layer_end: 0.2,
    rng: '',
    sampler_rng: '',
    prediction: '',
    weight_type: '',
    tensor_type_rules: '',
    cache_mode: '',
    cache_option: '',
    qwen_image_layers: 0,
    hires: false,
    hires_scale: 2,
    hires_width: 0,
    hires_height: 0,
    hires_steps: 0,
    hires_denoising_strength: 0.7,
    video_frames: 0,
    fps: 0,
    vae_tiling: false,
    vae_tile_size: '',
    vae_tile_overlap: 0.5,
    temporal_tiling: false,
    temporal_tile_frames: 4,
    temporal_tile_overlap: 1,
    max_vram: 0,
    stream_layers: false,
    auto_fit: false,
    clip_on_cpu: false,
    offload_to_cpu: false,
    vae_cpu_fallback: false,
    backend: '',
    params_backend: '',
    ...overrides,
  }
}

describe('parseValueTokens', () => {
  it('parses comma, full-width comma and space separated numbers and removes duplicates', () => {
    expect(parseValueTokens('4, 8，12 4', isStepsValue)).toEqual([4, 8, 12])
  })

  it('returns an empty list for empty input', () => {
    expect(parseValueTokens('  ,  ', isStepsValue)).toEqual([])
  })

  it('returns null when a token is not a number or fails the check', () => {
    expect(parseValueTokens('1, abc', isStepsValue)).toBeNull()
    expect(parseValueTokens('1.5', isStepsValue)).toBeNull()
    expect(parseValueTokens('0', isStepsValue)).toBeNull()
    expect(parseValueTokens('31', isCfgValue)).toBeNull()
    expect(parseValueTokens('-2', isSeedValue)).toBeNull()
  })

  it('accepts -1 as a seed value and floats as CFG values', () => {
    expect(parseValueTokens('42, -1, 42', isSeedValue)).toEqual([42, -1])
    expect(parseValueTokens('1, 2.5, 7', isCfgValue)).toEqual([1, 2.5, 7])
  })
})

describe('matrix expansion', () => {
  const axes: MatrixAxes = {
    models: ['sd15::', 'sd-turbo::v2'],
    samplers: ['euler_a', 'dpm++2m'],
    steps: [8, 12],
    cfgs: [1, 2.5],
    seeds: [42],
  }

  it('counts the cartesian product', () => {
    expect(matrixComboCount(axes)).toBe(16)
    expect(matrixCombos(axes)).toHaveLength(16)
  })

  it('expands payloads in model → sampler → steps → cfg → seed order', () => {
    const payloads = expandMatrixPayloads(basePayload(), axes)
    expect(payloads).toHaveLength(16)
    expect(payloads[0]).toMatchObject({
      model_key: 'sd15', model_variant: '', sampler: 'euler_a', steps: 8, cfg_scale: 1, seed: 42, batch_count: 1,
    })
    expect(payloads[1]).toMatchObject({ steps: 8, cfg_scale: 2.5 })
    expect(payloads[4]).toMatchObject({ sampler: 'dpm++2m' })
    expect(payloads[8]).toMatchObject({ model_key: 'sd-turbo', model_variant: 'v2' })
    expect(payloads[15]).toMatchObject({
      model_key: 'sd-turbo', model_variant: 'v2', sampler: 'dpm++2m', steps: 12, cfg_scale: 2.5, seed: 42,
    })
  })

  it('treats seeds as an axis and keeps -1 as random per combination', () => {
    const withSeeds = { ...axes, models: ['sd15::'], samplers: ['euler_a'], steps: [8], cfgs: [1], seeds: [42, 43] }
    const payloads = expandMatrixPayloads(basePayload(), withSeeds)
    expect(payloads.map(item => item.seed)).toEqual([42, 43])
    const random = expandMatrixPayloads(basePayload(), { ...withSeeds, seeds: [-1] })
    expect(random.map(item => item.seed)).toEqual([-1])
  })

  it('keeps base fields such as prompt, size and negative prompt', () => {
    const [first] = expandMatrixPayloads(basePayload({ prompt: 'hello', width: 768, negative_prompt: 'bad' }), axes)
    expect(first).toMatchObject({ prompt: 'hello', width: 768, negative_prompt: 'bad' })
  })

  it('rejects missing or invalid seeds', () => {
    expect(() => expandMatrixPayloads(basePayload(), { ...axes, seeds: [] })).toThrow(MatrixError)
    expect(() => expandMatrixPayloads(basePayload(), { ...axes, seeds: [-2] })).toThrow(MatrixError)
    expect(() => expandMatrixPayloads(basePayload(), { ...axes, seeds: [1.5] })).toThrow(MatrixError)
  })

  it('rejects empty axes and more than the combo limit', () => {
    expect(() => expandMatrixPayloads(basePayload(), { ...axes, samplers: [] })).toThrow(MatrixError)
    const tooMany = {
      models: ['a::', 'b::'],
      samplers: ['euler_a', 'euler', 'dpm2'],
      steps: [1, 2, 3, 4],
      cfgs: [1, 2],
      seeds: [1],
    }
    expect(matrixComboCount(tooMany)).toBeGreaterThan(MATRIX_MAX_COMBOS)
    expect(() => expandMatrixPayloads(basePayload(), tooMany)).toThrow(MatrixError)
  })
})

describe('sameAxes', () => {
  it('compares order-sensitive axis lists including seeds', () => {
    const left: MatrixAxes = { models: ['a::'], samplers: ['euler_a'], steps: [8], cfgs: [1], seeds: [42] }
    expect(sameAxes(left, { ...left, steps: [8] })).toBe(true)
    expect(sameAxes(left, { ...left, steps: [8, 12] })).toBe(false)
    expect(sameAxes(left, { ...left, seeds: [42, 43] })).toBe(false)
  })
})

describe('matrix template payload', () => {
  it('uses the selected job parameters and keeps batch_count at 1', () => {
    const base = basePayload({ batch_count: 4, prompt: 'base prompt', steps: 10 })
    const job = {
      ...basePayload({
        batch_count: 1, prompt: 'job prompt', negative_prompt: 'job negative',
        model_key: 'sd2', model_variant: 'q8_0', steps: 20, cfg_scale: 5,
        sampler: 'dpmpp_2m', seed: -1,
      }),
      job_id: 'job_1',
    } as unknown as JobRecord
    const payload = matrixTemplatePayload(base, job, {
      prompt: 'fallback prompt', negativePrompt: 'fallback negative', resolvedSeed: 123,
    })
    expect(payload).toMatchObject({
      prompt: 'job prompt', negative_prompt: 'job negative', model_key: 'sd2', model_variant: 'q8_0',
      steps: 20, cfg_scale: 5, sampler: 'dpmpp_2m', seed: 123, batch_count: 1,
    })
  })
})

describe('matrix group storage', () => {
  function memoryStorage(): Pick<Storage, 'getItem' | 'setItem'> {
    const map = new Map<string, string>()
    return {
      getItem: key => map.get(key) ?? null,
      setItem: (key, value) => { map.set(key, value) },
    }
  }

  const group = (id: string): MatrixGroup => ({
    id,
    createdAt: '2026-01-01T00:00:00Z',
    prompt: 'a cat',
    negative_prompt: 'bad',
    width: 512,
    height: 512,
    axes: { models: ['sd15::'], samplers: ['euler_a'], steps: [8], cfgs: [1], seeds: [42] },
    jobIds: [`job_${id}`],
  })

  it('round-trips groups, newest first, and ignores malformed entries', () => {
    const storage = memoryStorage()
    storage.setItem(MATRIX_GROUP_STORAGE_KEY, JSON.stringify([{ id: 1 }, group('a')]))
    expect(loadMatrixGroups(storage).map(item => item.id)).toEqual(['a'])
    const next = saveMatrixGroup(storage, group('b'))
    expect(next.map(item => item.id)).toEqual(['b', 'a'])
    expect(loadMatrixGroups(storage).map(item => item.id)).toEqual(['b', 'a'])
  })

  it('normalizes legacy groups without axes.seeds and prompt fields', () => {
    const storage = memoryStorage()
    storage.setItem(MATRIX_GROUP_STORAGE_KEY, JSON.stringify([{
      id: 'legacy',
      createdAt: '2026-01-01T00:00:00Z',
      seed: 42,
      axes: { models: ['sd15::'], samplers: ['euler_a'], steps: [8], cfgs: [1] },
      jobIds: ['job_legacy'],
    }]))
    const loaded = loadMatrixGroups(storage)[0]
    expect(loaded.axes.seeds).toEqual([42])
    expect(loaded.prompt).toBe('')
    expect(loaded.width).toBe(0)
    expect(loaded.attempted).toEqual([true])
  })

  it('preserves explicit attempted flags and basePayload on saved groups', () => {
    const storage = memoryStorage()
    storage.setItem(MATRIX_GROUP_STORAGE_KEY, JSON.stringify([{
      id: 'partial',
      createdAt: '2026-12-28T00:00:00Z',
      prompt: 'p',
      negative_prompt: '',
      width: 640,
      height: 640,
      axes: { models: ['sd15::'], samplers: ['euler_a'], steps: [8], cfgs: [1], seeds: [1, 2, 3] },
      jobIds: ['job_a', '', ''],
      attempted: [true, true, false],
      basePayload: { prompt: 'p', width: 640, height: 640 },
    }]))
    const loaded = loadMatrixGroups(storage)[0]
    expect(loaded.attempted).toEqual([true, true, false])
    expect(loaded.basePayload?.width).toBe(640)
  })

  it('returns an empty list for missing or broken storage', () => {
    const storage = memoryStorage()
    expect(loadMatrixGroups(storage)).toEqual([])
    storage.setItem(MATRIX_GROUP_STORAGE_KEY, '{not json')
    expect(loadMatrixGroups(storage)).toEqual([])
    expect(loadMatrixGroups(null)).toEqual([])
  })

  it('caps stored groups', () => {
    const storage = memoryStorage()
    for (let index = 0; index < 25; index += 1) saveMatrixGroup(storage, group(`g${index}`))
    expect(loadMatrixGroups(storage)).toHaveLength(20)
    expect(loadMatrixGroups(storage)[0].id).toBe('g24')
  })

  it('updates an existing group in place without evicting the newest group', () => {
    const storage = memoryStorage()
    for (let index = 0; index < 20; index += 1) saveMatrixGroup(storage, group(`g${index}`))
    const beforeIds = loadMatrixGroups(storage).map(item => item.id)
    saveMatrixGroup(storage, { ...group('g0'), jobIds: ['job_retried'] })
    expect(loadMatrixGroups(storage).map(item => item.id)).toEqual(beforeIds)
    expect(loadMatrixGroups(storage).find(item => item.id === 'g0')?.jobIds).toEqual(['job_retried'])
  })
})
