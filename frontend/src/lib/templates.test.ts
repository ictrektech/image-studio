import { describe, expect, it } from 'vitest'
import type { GeneratePayload } from '../api/client'
import { cleanCreatePayload, extractOtherParams, mergeOtherParams } from './templates'

describe('template payload helpers', () => {
  it('新建草稿去掉不会保存的字段与 undefined', () => {
    const draft = cleanCreatePayload({
      model_key: 'sd-turbo', steps: 4, prompt: 'cat',
      init_job_id: 'job_1',
      scheduling: { priority: 'high' },
      seed: undefined,
    } as unknown as Partial<GeneratePayload>)
    expect(draft).toEqual({ model_key: 'sd-turbo', steps: 4, prompt: 'cat' })
  })

  it('提取其他参数时排除可编辑字段', () => {
    const other = extractOtherParams({
      model_key: 'sd-turbo', width: 512, steps: 4,
      vae_tile_size: '128x128', scheduler: 'karras',
    })
    expect(other).toEqual({ vae_tile_size: '128x128', scheduler: 'karras' })
  })

  it('合并非可编辑字段：新增、覆盖、删除都生效，可编辑字段保留', () => {
    const merged = mergeOtherParams(
      { model_key: 'sd-turbo', steps: 4, vae_tile_size: '128x128', scheduler: 'karras' },
      { vae_tile_size: '256x256', weight_type: 'q8_0' },
    )
    expect(merged).toEqual({
      model_key: 'sd-turbo',
      steps: 4,
      vae_tile_size: '256x256',
      weight_type: 'q8_0',
    })
  })

  it('非对象的 JSON 值返回 null', () => {
    expect(mergeOtherParams({ steps: 4 }, null)).toBeNull()
    expect(mergeOtherParams({ steps: 4 }, [1, 2])).toBeNull()
    expect(mergeOtherParams({ steps: 4 }, 'text')).toBeNull()
    expect(mergeOtherParams({ steps: 4 }, {})).toEqual({ steps: 4 })
  })
})
