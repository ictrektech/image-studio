import type { GeneratePayload, ModelInfo } from './api/client'

/**
 * 按目标模型的 runtime.defaults 补齐/覆盖参数。
 *
 * 语义：模型明确提供的默认值优先（换模型 / 套模板时由它决定）；模型没提供的键保留
 * `base` 里的值，只在 base 缺省时才落到常量兜底。这样复用来源参数不会被"洗"成通用默认值。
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
    scheduler: defaults.scheduler ?? base.scheduler,
    clip_skip: defaults.clip_skip ?? base.clip_skip,
    guidance: defaults.guidance ?? base.guidance,
    img_cfg_scale: defaults.img_cfg_scale ?? base.img_cfg_scale,
    eta: defaults.eta ?? base.eta,
    flow_shift: defaults.flow_shift ?? base.flow_shift,
    high_noise_steps: defaults.high_noise_steps ?? base.high_noise_steps,
    high_noise_cfg_scale: defaults.high_noise_cfg_scale ?? base.high_noise_cfg_scale,
    high_noise_sampler: defaults.high_noise_sampler ?? base.high_noise_sampler,
    slg_scale: defaults.slg_scale ?? base.slg_scale,
    skip_layer_start: defaults.skip_layer_start ?? base.skip_layer_start,
    skip_layer_end: defaults.skip_layer_end ?? base.skip_layer_end,
    rng: defaults.rng ?? base.rng,
    sampler_rng: defaults.sampler_rng ?? base.sampler_rng,
    prediction: defaults.prediction ?? base.prediction,
    weight_type: defaults.weight_type ?? base.weight_type,
    tensor_type_rules: defaults.tensor_type_rules ?? base.tensor_type_rules,
    cache_mode: defaults.cache_mode ?? base.cache_mode,
    cache_option: defaults.cache_option ?? base.cache_option,
    qwen_image_layers: defaults.qwen_image_layers ?? base.qwen_image_layers,
    hires: defaults.hires ?? base.hires,
    hires_scale: defaults.hires_scale ?? base.hires_scale,
    hires_width: defaults.hires_width ?? base.hires_width,
    hires_height: defaults.hires_height ?? base.hires_height,
    hires_steps: defaults.hires_steps ?? base.hires_steps,
    hires_denoising_strength: defaults.hires_denoising_strength ?? base.hires_denoising_strength,
    video_frames: defaults.video_frames ?? base.video_frames,
    fps: defaults.fps ?? base.fps,
    vae_tiling: defaults.vae_tiling ?? base.vae_tiling,
    vae_tile_size: defaults.vae_tile_size ?? base.vae_tile_size,
    vae_tile_overlap: defaults.vae_tile_overlap ?? base.vae_tile_overlap,
    temporal_tiling: defaults.temporal_tiling ?? base.temporal_tiling,
    temporal_tile_frames: defaults.temporal_tile_frames ?? base.temporal_tile_frames,
    temporal_tile_overlap: defaults.temporal_tile_overlap ?? base.temporal_tile_overlap,
    max_vram: defaults.max_vram ?? base.max_vram,
    stream_layers: defaults.stream_layers ?? base.stream_layers,
    auto_fit: defaults.auto_fit ?? base.auto_fit,
    clip_on_cpu: defaults.clip_on_cpu ?? base.clip_on_cpu,
    offload_to_cpu: defaults.offload_to_cpu ?? base.offload_to_cpu,
    vae_cpu_fallback: defaults.vae_cpu_fallback ?? base.vae_cpu_fallback,
    backend: defaults.backend ?? base.backend,
    params_backend: defaults.params_backend ?? base.params_backend,
    batch_count: nextVideoModel ? 1 : base.batch_count,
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
