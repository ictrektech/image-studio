import type { ParamSpec } from './types'

/**
 * 参数元数据唯一事实源。
 *
 * 顺序 = 对比表格的默认顺序，与 GeneratePage 控件顺序对齐（内容 → 画布 → 采样 → 进阶 → 高清修复 → 视频 → 显存 → 后端）。
 * `hidden` 的字段不进入对比表，也绝不进入复用 patch（如 init_* / 计算位置）。
 *
 * 关于 `unsetValues`：后端会把"模型不支持"的参数改写成 0/''/false，把用户填的 0/-1 折叠成模型默认，
 * 因此这些取值在语义上等价于"未设置"，diff 时折叠成 unset，避免刷出假差异（见设计文档 4.4）。
 */
export const PARAM_SCHEMA: ParamSpec[] = [
  // ── 内容 ────────────────────────────────────────────────
  { key: 'prompt', group: 'content', kind: 'text', labelKey: 'prompt' },
  { key: 'negative_prompt', group: 'content', kind: 'text', labelKey: 'negativePrompt' },
  { key: 'model_key', group: 'content', kind: 'text', labelKey: 'model' },
  { key: 'model_variant', group: 'content', kind: 'text', labelKey: 'modelVariant' },

  // ── 画布 ────────────────────────────────────────────────
  { key: 'size', group: 'canvas', kind: 'size', labelKey: 'compareSize' },
  { key: 'batch_count', group: 'canvas', kind: 'int', labelKey: 'batch', unsetValues: [0], reuseSafe: false },

  // ── 采样 ────────────────────────────────────────────────
  { key: 'steps', group: 'sampling', kind: 'int', labelKey: 'steps', unsetValues: [0] },
  { key: 'cfg_scale', group: 'sampling', kind: 'float', precision: 2, labelKey: 'cfgScale', unsetValues: [0] },
  { key: 'sampler', group: 'sampling', kind: 'enum', labelKey: 'sampler', unsetValues: [''] },
  { key: 'scheduler', group: 'sampling', kind: 'enum', labelKey: 'scheduler', unsetValues: [''] },
  { key: 'seed', group: 'sampling', kind: 'seed', labelKey: 'seed', unsetValues: [-1] },
  { key: 'strength', group: 'sampling', kind: 'float', precision: 2, labelKey: 'strength', unsetValues: [0] },
  { key: 'eta', group: 'sampling', kind: 'float', precision: 2, labelKey: 'eta', unsetValues: [0] },
  { key: 'guidance', group: 'sampling', kind: 'float', precision: 2, labelKey: 'guidance', unsetValues: [0] },
  { key: 'img_cfg_scale', group: 'sampling', kind: 'float', precision: 2, labelKey: 'imgCfgScale', unsetValues: [0] },
  { key: 'flow_shift', group: 'sampling', kind: 'float', precision: 2, labelKey: 'flowShift', unsetValues: [0] },
  { key: 'rng', group: 'sampling', kind: 'enum', labelKey: 'rng', unsetValues: [''] },
  { key: 'sampler_rng', group: 'sampling', kind: 'enum', labelKey: 'samplerRng', unsetValues: [''] },
  { key: 'prediction', group: 'sampling', kind: 'enum', labelKey: 'prediction', unsetValues: [''] },

  // ── 进阶 ────────────────────────────────────────────────
  { key: 'clip_skip', group: 'advanced', kind: 'int', labelKey: 'clipSkip', unsetValues: [-1] },
  { key: 'slg_scale', group: 'advanced', kind: 'float', precision: 2, labelKey: 'slgScale', unsetValues: [0] },
  { key: 'skip_layer_start', group: 'advanced', kind: 'float', precision: 2, labelKey: 'skipLayerStart', unsetValues: [0] },
  { key: 'skip_layer_end', group: 'advanced', kind: 'float', precision: 2, labelKey: 'skipLayerEnd', unsetValues: [0] },
  { key: 'qwen_image_layers', group: 'advanced', kind: 'int', labelKey: 'qwenImageLayers', unsetValues: [0] },
  {
    key: 'high_noise_steps', group: 'advanced', kind: 'int', labelKey: 'highNoiseSteps', unsetValues: [0],
    dependsOn: p => hasHighNoise(p),
  },
  {
    key: 'high_noise_cfg_scale', group: 'advanced', kind: 'float', precision: 2, labelKey: 'highNoiseCfg', unsetValues: [0],
    dependsOn: p => hasHighNoise(p),
  },
  {
    key: 'high_noise_sampler', group: 'advanced', kind: 'enum', labelKey: 'highNoiseSampler', unsetValues: [''],
    dependsOn: p => hasHighNoise(p),
  },

  // ── 高清修复 ─────────────────────────────────────────────
  { key: 'hires', group: 'hires', kind: 'bool', labelKey: 'hires', unsetValues: [false] },
  { key: 'hires_scale', group: 'hires', kind: 'float', precision: 1, labelKey: 'hiresScale', unsetValues: [0], dependsOn: p => !!p.hires },
  { key: 'hires_width', group: 'hires', kind: 'int', labelKey: 'hiresWidth', unsetValues: [0], dependsOn: p => !!p.hires },
  { key: 'hires_height', group: 'hires', kind: 'int', labelKey: 'hiresHeight', unsetValues: [0], dependsOn: p => !!p.hires },
  { key: 'hires_steps', group: 'hires', kind: 'int', labelKey: 'hiresSteps', unsetValues: [0], dependsOn: p => !!p.hires },
  {
    key: 'hires_denoising_strength', group: 'hires', kind: 'float', precision: 2, labelKey: 'hiresDenoise', unsetValues: [0],
    dependsOn: p => !!p.hires,
  },

  // ── 视频 ────────────────────────────────────────────────
  { key: 'video_frames', group: 'video', kind: 'int', labelKey: 'videoFrames', unsetValues: [0, 1] },
  { key: 'fps', group: 'video', kind: 'int', labelKey: 'videoFps', unsetValues: [0], dependsOn: p => (p.video_frames ?? 0) > 1 },
  { key: 'temporal_tiling', group: 'video', kind: 'bool', labelKey: 'temporalTiling', unsetValues: [false], dependsOn: p => (p.video_frames ?? 0) > 1 },
  {
    key: 'temporal_tile_frames', group: 'video', kind: 'int', labelKey: 'temporalTileFrames', unsetValues: [0],
    dependsOn: p => (p.video_frames ?? 0) > 1 && !!p.temporal_tiling,
  },
  {
    key: 'temporal_tile_overlap', group: 'video', kind: 'int', labelKey: 'temporalTileOverlap', unsetValues: [0],
    dependsOn: p => (p.video_frames ?? 0) > 1 && !!p.temporal_tiling,
  },

  // ── 显存 ────────────────────────────────────────────────
  { key: 'vae_tiling', group: 'memory', kind: 'bool', labelKey: 'vaeTiling', unsetValues: [false] },
  { key: 'vae_tile_size', group: 'memory', kind: 'text', labelKey: 'vaeTileSize', unsetValues: [''], dependsOn: p => !!p.vae_tiling },
  { key: 'vae_tile_overlap', group: 'memory', kind: 'float', precision: 2, labelKey: 'vaeTileOverlap', unsetValues: [0], dependsOn: p => !!p.vae_tiling },
  { key: 'max_vram', group: 'memory', kind: 'float', precision: 2, labelKey: 'maxVram', unsetValues: [0] },
  { key: 'stream_layers', group: 'memory', kind: 'bool', labelKey: 'streamLayers', unsetValues: [false] },
  { key: 'auto_fit', group: 'memory', kind: 'bool', labelKey: 'autoFit', unsetValues: [false] },
  { key: 'clip_on_cpu', group: 'memory', kind: 'bool', labelKey: 'clipOnCpu', unsetValues: [false] },
  { key: 'offload_to_cpu', group: 'memory', kind: 'bool', labelKey: 'offloadToCpu', unsetValues: [false] },
  { key: 'vae_cpu_fallback', group: 'memory', kind: 'bool', labelKey: 'vaeCpuFallback', unsetValues: [false] },

  // ── 后端 / 精度 ──────────────────────────────────────────
  { key: 'weight_type', group: 'backend', kind: 'enum', labelKey: 'weightType', unsetValues: [''] },
  { key: 'tensor_type_rules', group: 'backend', kind: 'kvset', labelKey: 'tensorTypeRules', unsetValues: [''] },
  { key: 'cache_mode', group: 'backend', kind: 'enum', labelKey: 'cacheMode', unsetValues: [''] },
  { key: 'cache_option', group: 'backend', kind: 'kvset', labelKey: 'cacheOption', unsetValues: [''] },
  { key: 'backend', group: 'backend', kind: 'kvset', labelKey: 'backendAssign', unsetValues: [''] },
  { key: 'params_backend', group: 'backend', kind: 'kvset', labelKey: 'paramsBackend', unsetValues: [''] },

  // ── 不进对比表 ───────────────────────────────────────────
  { key: 'init_job_id', group: 'canvas', kind: 'text', labelKey: 'sourceImage', hidden: true },
  { key: 'init_filename', group: 'canvas', kind: 'text', labelKey: 'sourceImage', hidden: true },
  { key: 'init_input_id', group: 'canvas', kind: 'text', labelKey: 'sourceImage', hidden: true },
]

/** 表格里实际展示的行（顺序即渲染顺序）。 */
export const VISIBLE_PARAM_SCHEMA = PARAM_SCHEMA.filter(spec => !spec.hidden)

export const PARAM_GROUP_ORDER: ParamSpec['group'][] = ['content', 'canvas', 'sampling', 'advanced', 'hires', 'video', 'memory', 'backend']

/** 高斯噪声模型（Flux 类）才有 high_noise_* 语义；查不到模型时不判定（返回 true，避免误标不适用）。 */
function hasHighNoise(params: Partial<Record<string, unknown>>): boolean {
  const steps = params.high_noise_steps
  const cfg = params.high_noise_cfg_scale
  const sampler = params.high_noise_sampler
  return Number(steps ?? 0) > 0 || Number(cfg ?? 0) > 0 || String(sampler ?? '') !== ''
}

export const PARAM_BY_KEY: Record<string, ParamSpec> = Object.fromEntries(PARAM_SCHEMA.map(spec => [spec.key, spec]))

/** 复用时不带入的字段：来源图相关的 init_* 与计算位置，以及"按模型重新推导"的字段。 */
export const REUSE_EXCLUDED_KEYS = new Set<string>([
  'init_job_id', 'init_filename', 'init_input_id', 'compute_deployment_id', 'model_key', 'model_variant', 'size',
])
