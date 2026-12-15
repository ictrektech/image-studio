import type { GeneratePayload, JobRecord, ModelInfo } from '../../api/client'
import { PARAM_SCHEMA, REUSE_EXCLUDED_KEYS } from './paramSchema'
import type { CompareTarget, ParamSnapshot } from './types'

/** v-router 任务实际持久化的字段（见 app/services/generation.py::create_v_router_job）。 */
const V_ROUTER_RECORDED = new Set<string>([
  'prompt', 'negative_prompt', 'model_key', 'model_variant', 'width', 'height',
  'steps', 'cfg_scale', 'strength', 'sampler', 'seed', 'batch_count', 'video_frames', 'fps',
])

export function isVRouterJob(job: JobRecord): boolean {
  return job.model_key.startsWith('v-router/') || !!job.model_path?.includes('v-router')
}

/** 展平模型列表（含 variants），与 GeneratePage 的选择项保持同一口径。 */
export function flattenModels(models: ModelInfo[]): { model: ModelInfo; variantId: string }[] {
  return models.flatMap(model => [
    ...(model.variants || []).map(variant => ({ model: variant, variantId: variant.id || '' })),
    { model, variantId: '' },
  ])
}

export function findModel(models: ModelInfo[], modelKey: string, variantId: string): ModelInfo | undefined {
  const flat = flattenModels(models)
  return flat.find(entry => entry.model.key === modelKey && entry.variantId === variantId)?.model
    ?? flat.find(entry => entry.model.key === modelKey)?.model
}

/** 模型能力表里明确为 false 的参数（查不到模型就不判定，避免误标）。 */
function notApplicableKeys(model: ModelInfo | undefined): string[] {
  const capabilities = model?.runtime?.parameters
  if (!capabilities) return []
  return Object.entries(capabilities).filter(([, supported]) => supported === false).map(([key]) => key)
}

/**
 * JobRecord → 参数快照。
 *
 * 口径（P0）：比较「模型生效值」。v-router 任务只落盘了十几个字段，其余标记 unknown，
 * 让 diff 显示「—（未记录）」而不是拿 Pydantic 默认值刷出一屏假差异。
 */
export function buildSnapshot(job: JobRecord, models: ModelInfo[], filename?: string): ParamSnapshot {
  const model = findModel(models, job.model_key, job.model_variant)
  const targetFilename = filename || job.outputs[0] || ''
  const params: Partial<GeneratePayload> = {}
  for (const spec of PARAM_SCHEMA) {
    if (spec.key === 'size') continue
    const key = spec.key as keyof GeneratePayload
    const value = job[key]
    if (value !== undefined) params[key] = value as never
  }

  // P1：metadata.parameters.recorded_fields 精确判定 missing；老任务（无该字段）退回 v-router 启发式。
  const recordedFields = job.metadata?.parameters?.recorded_fields
  const recorded = Array.isArray(recordedFields) ? new Set(recordedFields.map(String)) : null
  const unknown = recorded
    ? PARAM_SCHEMA
      .filter(spec => !spec.hidden && spec.key !== 'size' && !recorded.has(String(spec.key)))
      .map(spec => String(spec.key))
    : isVRouterJob(job)
      ? PARAM_SCHEMA
        .filter(spec => !spec.hidden && spec.key !== 'size' && !V_ROUTER_RECORDED.has(String(spec.key)))
        .map(spec => String(spec.key))
      : []

  // P1：outputs_meta 落盘的真实 seed（随机 seed 解析或固定 seed 的 batch +i）。
  const outputMetas = job.metadata?.outputs_meta
  const outputMeta = outputMetas?.find(item => item.filename === targetFilename)
    ?? (job.outputs.length <= 1 ? outputMetas?.[0] : undefined)
  const resolvedSeed = outputMeta?.seed_resolved && typeof outputMeta.seed === 'number' && outputMeta.seed >= 0
    ? outputMeta.seed
    : null
  if (resolvedSeed !== null) params.seed = resolvedSeed

  return {
    jobId: job.job_id,
    filename: targetFilename,
    modelKey: job.model_key,
    modelVariant: job.model_variant || '',
    modelLabel: model?.name || job.model_key,
    modelKnown: Boolean(model),
    createdAt: job.created_at,
    prompt: job.prompt,
    size: { width: job.width, height: job.height },
    params,
    notApplicable: notApplicableKeys(model),
    unknown,
    seedKind: job.seed >= 0 ? 'fixed' : (isVRouterJob(job) ? 'unknown' : 'random'),
    resolvedSeed,
    source: isVRouterJob(job) ? 'v-router' : 'local',
  }
}

export function targetOf(job: JobRecord, filename?: string): CompareTarget {
  return { jobId: job.job_id, filename: filename || job.outputs[0] || '' }
}

/** 从快照生成复用 patch：排除 init_*、计算位置与模型身份，其余按字段取生效值。 */
export function reusePatch(
  snapshot: ParamSnapshot,
  options: { includeSize?: boolean; useRealSeed?: boolean } = {},
): Partial<GeneratePayload> {
  const patch: Partial<GeneratePayload> = {}
  for (const spec of PARAM_SCHEMA) {
    if (spec.hidden || spec.reuseSafe === false) continue
    if (spec.key === 'size') {
      if (options.includeSize) {
        patch.width = snapshot.size.width
        patch.height = snapshot.size.height
      }
      continue
    }
    if (REUSE_EXCLUDED_KEYS.has(String(spec.key))) continue
    if (snapshot.unknown.includes(String(spec.key))) continue
    const key = spec.key as keyof GeneratePayload
    if (key === 'seed' && options.useRealSeed === false && snapshot.seedKind === 'random') {
      patch.seed = -1
      continue
    }
    const value = snapshot.params[key]
    if (value === undefined) continue
    patch[key] = value as never
  }
  return patch
}

/**
 * 按目标模型能力表过滤 patch：明确为 false 的参数丢掉并回报键名，
 * 避免跨模型复用时把不支持的值带过去（见设计文档 5.2）。
 */
export function filterByCapabilities(
  patch: Partial<GeneratePayload>,
  parameters?: Record<string, boolean>,
): { patch: Partial<GeneratePayload>; skipped: string[] } {
  if (!parameters) return { patch, skipped: [] }
  const kept: Partial<GeneratePayload> = {}
  const skipped: string[] = []
  for (const [key, value] of Object.entries(patch)) {
    if (parameters[key] === false) {
      skipped.push(key)
      continue
    }
    ;(kept as Record<string, unknown>)[key] = value
  }
  return { patch: kept, skipped }
}
