import type { GeneratePayload, ModelInfo } from './api/client'

/**
 * 按目标模型的 runtime.defaults 补齐/覆盖参数。
 *
 * 语义（换模型 / 套模板）：模型明确提供的默认值优先；模型没提供的键一律回落常量默认值，
 * 避免把上一模型的 weight_type/max_vram/hires/backend 等专属字段带到不支持的新模型。
 * 对比复用的来源参数由调用方在最后回贴 patch（见 lib/compare/reuseApply.ts）。
 */
export function applyRuntimeDefaults(
  base: GeneratePayload,
  model: ModelInfo | undefined,
  nextVideoModel: boolean,
): GeneratePayload {
  const defaults = model?.runtime?.defaults || {}
  return {
    ...base,
    width: defaults.width ?? base.width,
    height: defaults.height ?? base.height,
    steps: defaults.steps ?? base.steps,
    cfg_scale: defaults.cfg_scale ?? base.cfg_scale,
    sampler: defaults.sampler ?? base.sampler,
    scheduler: defaults.scheduler ?? '',
    clip_skip: defaults.clip_skip ?? -1,
    guidance: defaults.guidance ?? 0,
    img_cfg_scale: defaults.img_cfg_scale ?? 0,
    eta: defaults.eta ?? 0,
    flow_shift: defaults.flow_shift ?? 0,
    high_noise_steps: defaults.high_noise_steps ?? 0,
    high_noise_cfg_scale: defaults.high_noise_cfg_scale ?? 0,
    high_noise_sampler: defaults.high_noise_sampler ?? '',
    slg_scale: defaults.slg_scale ?? 0,
    skip_layer_start: defaults.skip_layer_start ?? 0.01,
    skip_layer_end: defaults.skip_layer_end ?? 0.2,
    rng: defaults.rng ?? '',
    sampler_rng: defaults.sampler_rng ?? '',
    prediction: defaults.prediction ?? '',
    weight_type: defaults.weight_type ?? '',
    tensor_type_rules: defaults.tensor_type_rules ?? '',
    cache_mode: defaults.cache_mode ?? '',
    cache_option: defaults.cache_option ?? '',
    qwen_image_layers: defaults.qwen_image_layers ?? 0,
    hires: defaults.hires ?? false,
    hires_scale: defaults.hires_scale ?? 2,
    hires_width: defaults.hires_width ?? 0,
    hires_height: defaults.hires_height ?? 0,
    hires_steps: defaults.hires_steps ?? 0,
    hires_denoising_strength: defaults.hires_denoising_strength ?? 0.7,
    video_frames: defaults.video_frames ?? base.video_frames,
    fps: defaults.fps ?? base.fps,
    vae_tiling: defaults.vae_tiling ?? nextVideoModel,
    vae_tile_size: defaults.vae_tile_size ?? '',
    vae_tile_overlap: defaults.vae_tile_overlap ?? 0.5,
    temporal_tiling: defaults.temporal_tiling ?? model?.runtime?.parameters?.temporal_tiling ?? false,
    temporal_tile_frames: defaults.temporal_tile_frames ?? 4,
    temporal_tile_overlap: defaults.temporal_tile_overlap ?? 1,
    max_vram: defaults.max_vram ?? (nextVideoModel ? -2 : 0),
    stream_layers: defaults.stream_layers ?? nextVideoModel,
    auto_fit: defaults.auto_fit ?? false,
    clip_on_cpu: defaults.clip_on_cpu ?? false,
    offload_to_cpu: defaults.offload_to_cpu ?? false,
    vae_cpu_fallback: defaults.vae_cpu_fallback ?? nextVideoModel,
    backend: defaults.backend ?? '',
    params_backend: defaults.params_backend ?? '',
    batch_count: nextVideoModel ? 1 : base.batch_count,
  }
}

/**
 * 切换模型条目：
 * - 目标模型已有本地存储参数 → 原样恢复，保留该模型内的用户编辑；
 * - 否则按目标模型默认值重算，模型未声明的专属字段回到常量默认/空值。
 */
export function switchModelDefaults(
  payload: GeneratePayload,
  next: { key: string; variantId: string; model: ModelInfo | undefined },
  storedPayload: GeneratePayload | null,
): GeneratePayload {
  if (storedPayload) return storedPayload
  return applyRuntimeDefaults(
    { ...payload, model_key: next.key, model_variant: next.variantId },
    next.model,
    next.model?.runtime?.mode === 'video',
  )
}

/** 模板套用所需的模型条目最小形状（与 GeneratePage 展平后的 imageModels 一致）。 */
export interface TemplateModelEntry {
  base: { key: string }
  variantId: string
  active: ModelInfo
}

export type TemplateApplyResult =
  | { status: 'missing-model'; explicit: boolean }
  | { status: 'applied'; payload: GeneratePayload }

/**
 * 解析模板套用：模板指定模型（key + variant）时必须存在于当前模型列表，否则不动 payload；
 * 模板未指定模型时沿用当前选中模型，同样要求它仍在列表里（列表未就绪也不写坏 model_key）。
 */
export function resolveTemplateApply(
  current: GeneratePayload,
  templatePayload: Partial<GeneratePayload>,
  entries: TemplateModelEntry[],
): TemplateApplyResult {
  const explicit = Boolean(templatePayload.model_key)
  const key = templatePayload.model_key || current.model_key
  const variant = templatePayload.model_key
    ? (templatePayload.model_variant || '')
    : (templatePayload.model_variant ?? current.model_variant ?? '')
  const entry = entries.find(item => item.base.key === key && item.variantId === variant)
  if (!entry) return { status: 'missing-model', explicit }
  const merged = { ...current, ...templatePayload, model_key: key, model_variant: variant }
  return {
    status: 'applied',
    payload: applyRuntimeDefaults(merged, entry.active, entry.active.runtime?.mode === 'video'),
  }
}

/** Migrate the two previously published automatic L4T presets, preserving custom input. */
export function repairLegacyL4TDefaults(current: GeneratePayload, defaults: Partial<GeneratePayload>): GeneratePayload {
  if (current.model_key !== 'sd-turbo' || current.model_variant || defaults.weight_type !== 'q4_0'
    || !defaults.max_vram || !defaults.clip_on_cpu) return current
  const generic = ['', 'f16'].includes(current.weight_type || '') && current.max_vram === 0 && current.vae_tile_size === '128x128'
  const previousL4T = current.weight_type === 'q4_0' && current.max_vram === 2
    && ['', '128x128'].includes(current.vae_tile_size || '') && !current.clip_on_cpu
  if (!generic && !previousL4T) return current
  return { ...current, weight_type: defaults.weight_type, max_vram: defaults.max_vram,
    vae_tile_size: defaults.vae_tile_size ?? '', clip_on_cpu: defaults.clip_on_cpu }
}

/**
 * 首次使用判定：必须在挂载早期（payload 持久化 effect 写入 SELECTED_MODEL_STORAGE_KEY 之前）
 * 读取一次并保存布尔结果。异步回调里直接再读 localStorage 会被持久化 effect 污染。
 */
export function isPristineDefaultTemplate(
  storage: Pick<Storage, 'getItem'> | null | undefined,
  selectedModelKey: string,
): boolean {
  if (!storage) return false
  return !storage.getItem(selectedModelKey)
}
