import { describe, expect, it } from 'vitest'
import type { JobRecord, ModelInfo } from '../../api/client'
import { ApiError } from '../../api/client'
import { compareLoadError, isNotFoundError, loadCompareSide, loadCompareTargets } from './loadSide'

const models: ModelInfo[] = [
  {
    key: 'sd15', name: 'SD 1.5', model_id: 'sd15', source: 'local', family: 'sd', capabilities: ['txt2img'],
    preferred: false, description: '', expected_files: [], access_path: '/models/sd15.gguf',
    status: 'ready',
    runtime: { defaults: {}, parameters: { strength: false } },
  },
]

const job = {
  job_id: 'job_1',
  outputs: ['output.png'],
  prompt: 'a cat',
  model_key: 'sd15',
  model_variant: '',
  width: 768,
  height: 768,
  seed: 42,
  created_at: '2026-01-01T00:00:00Z',
} as unknown as JobRecord

const target = { jobId: 'job_1', filename: 'output.png' }

describe('loadCompareSide：loading / missing / error 三态不混用', () => {
  it('加载成功：产出快照', async () => {
    const side = await loadCompareSide(target, async () => job, models)
    expect(side.missing).toBe(false)
    expect(side.error).toBeUndefined()
    expect(side.snapshot?.jobId).toBe('job_1')
    expect(side.snapshot?.notApplicable).toContain('strength')
  })

  it('404 才算任务缺失（可提示「未记录」）', async () => {
    const side = await loadCompareSide(target, async () => { throw new ApiError('job not found', 404) }, models)
    expect(side).toMatchObject({ missing: true })
    expect(side.error).toBeUndefined()
    expect(side.snapshot).toBeUndefined()
  })

  it('5xx 是加载失败：不进 missing，带错误文案供重试', async () => {
    const side = await loadCompareSide(target, async () => { throw new ApiError('500 Internal Server Error', 500) }, models)
    expect(side.missing).toBe(false)
    expect(side.error).toBe('500 Internal Server Error')
    expect(side.snapshot).toBeUndefined()
  })

  it('输出文件已不在任务里：按缺失处理，不当接口错误', async () => {
    const side = await loadCompareSide({ jobId: 'job_1', filename: 'gone.png' }, async () => job, models)
    expect(side.missing).toBe(true)
    expect(side.error).toBeUndefined()
  })

  it('未选择的一侧不算错误', async () => {
    const sides = await loadCompareTargets([target, undefined], async () => job, models)
    expect(sides[0].snapshot?.jobId).toBe('job_1')
    expect(sides[1]).toEqual({ missing: false })
  })

  it('部分图片加载失败时返回第一条错误，供界面显示重试', async () => {
    const sides = await loadCompareTargets([target, target], async () => job, models)
    expect(compareLoadError(sides)).toBeUndefined()
    expect(compareLoadError([
      { missing: false, snapshot: sides[0].snapshot },
      { missing: false, error: '500 Internal Server Error' },
    ])).toBe('500 Internal Server Error')
  })
})

describe('isNotFoundError', () => {
  it('识别 status=404 与文案里的 not found', () => {
    expect(isNotFoundError(new ApiError('x', 404))).toBe(true)
    expect(isNotFoundError(new Error('job not found'))).toBe(true)
    expect(isNotFoundError(new ApiError('500 Internal Server Error', 500))).toBe(false)
  })
})
