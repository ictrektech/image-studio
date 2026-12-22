import type { GeneratePayload } from '../api/client'

/** 详情里可编辑的字段；其余字段归入「其他参数」，用 JSON 编辑。 */
export const TEMPLATE_EDITABLE_KEYS = new Set([
  'model_key', 'model_variant', 'width', 'height', 'steps', 'cfg_scale', 'sampler',
  'seed', 'prompt', 'negative_prompt', 'vae_tiling',
])

/** 与后端保存模板时的排除字段一致：不会写入模板。 */
export const TEMPLATE_EXCLUDED_KEYS = new Set([
  'scheduling', 'compute_deployment_id', 'init_job_id', 'init_filename', 'init_input_id',
])

/** 新建模板时从当前生成参数生成草稿：去掉不会保存的字段与 undefined。 */
export function cleanCreatePayload(payload: Partial<GeneratePayload>): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(payload)) {
    if (!TEMPLATE_EXCLUDED_KEYS.has(key) && value !== undefined) result[key] = value
  }
  return result
}

/** 从模板参数里取出「其他参数」（非可编辑字段）。 */
export function extractOtherParams(payload: Record<string, unknown>): Record<string, unknown> {
  const other: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(payload)) {
    if (!TEMPLATE_EDITABLE_KEYS.has(key)) other[key] = value
  }
  return other
}

/**
 * 把 JSON 编辑器解析后的值合并回模板参数：替换全部「其他参数」，保留可编辑字段。
 * 解析结果不是普通对象时返回 null。
 */
export function mergeOtherParams(payload: Record<string, unknown>, parsed: unknown): Record<string, unknown> | null {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const next: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(payload)) {
    if (TEMPLATE_EDITABLE_KEYS.has(key)) next[key] = value
  }
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (value !== undefined) next[key] = value
  }
  return next
}
