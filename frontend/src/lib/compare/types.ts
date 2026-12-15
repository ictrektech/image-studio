import type { GeneratePayload } from '../../api/client'

/** 参数值种类：决定归一化与比较方式（见 normalize.ts）。 */
export type ParamKind = 'int' | 'float' | 'bool' | 'enum' | 'text' | 'kvset' | 'set' | 'size' | 'seed'

/** 参数分组：决定表格分组与顺序（与设计文档第 4.3 节一致）。 */
export type ParamGroup = 'content' | 'canvas' | 'sampling' | 'advanced' | 'hires' | 'video' | 'memory' | 'backend'

/** 可复用的 i18n 标签键（i18n/index.ts 里已存在或本轮新增）。 */
export type LabelKey =
  | 'prompt' | 'negativePrompt' | 'model' | 'modelVariant'
  | 'compareSize'
  | 'steps' | 'cfgScale' | 'sampler' | 'scheduler' | 'seed' | 'batch' | 'rng' | 'samplerRng'
  | 'prediction' | 'eta' | 'guidance' | 'imgCfgScale' | 'flowShift' | 'strength' | 'clipSkip'
  | 'highNoiseSteps' | 'highNoiseCfg' | 'highNoiseSampler' | 'slgScale'
  | 'skipLayerStart' | 'skipLayerEnd' | 'qwenImageLayers'
  | 'hires' | 'hiresScale' | 'hiresSize' | 'hiresWidth' | 'hiresHeight' | 'hiresSteps' | 'hiresDenoise'
  | 'sourceImage'
  | 'videoFrames' | 'videoFps' | 'temporalTiling' | 'temporalTileFrames' | 'temporalTileOverlap'
  | 'vaeTiling' | 'vaeTileSize' | 'vaeTileOverlap' | 'maxVram' | 'streamLayers' | 'autoFit'
  | 'clipOnCpu' | 'offloadToCpu' | 'vaeCpuFallback'
  | 'weightType' | 'tensorTypeRules' | 'cacheMode' | 'cacheOption' | 'backendAssign' | 'paramsBackend'

export type ParamKey = keyof GeneratePayload | 'size'

export interface ParamSpec {
  /** 参数名；`size` 是由 width × height 合成的逻辑行。 */
  key: ParamKey
  group: ParamGroup
  kind: ParamKind
  labelKey: LabelKey
  /** float 比较精度（小数位）；缺省 2。 */
  precision?: number
  /** 语义上的「未设置 / 模型默认」取值，命中即折叠为 unset（不参与差异计数）。 */
  unsetValues?: readonly unknown[]
  /** 依赖不满足时整行标 not-applicable 并折叠。 */
  dependsOn?: (params: Partial<GeneratePayload>) => boolean
  /** 不进入差异表（也绝不进入复用 patch），例如 init_* 与计算位置。 */
  hidden?: boolean
  /** 复用时不建议带入的字段（如 batch_count）。 */
  reuseSafe?: boolean
}

/** 对比目标：任务 + 具体输出文件。 */
export interface CompareTarget {
  jobId: string
  filename: string
}

export interface ComparePair {
  left?: CompareTarget
  right?: CompareTarget
}

export type CompareMode = 'wipe' | 'side' | 'overlay'

export type SeedKind = 'fixed' | 'random' | 'unknown'

/** 一侧参数的归一化快照（JobRecord → ParamSnapshot，见 api/compare.ts）。 */
export interface ParamSnapshot {
  jobId: string
  filename: string
  modelKey: string
  modelVariant: string
  modelLabel: string
  /** 模型列表里找不到该 key/variant（老任务、已删模型、列表未加载）：只降级显示，不判 not-applicable。 */
  modelKnown: boolean
  createdAt: string
  prompt: string
  size: { width: number; height: number }
  params: Partial<GeneratePayload>
  /** 模型能力表判定为不支持的参数键。 */
  notApplicable: string[]
  /** 未记录的参数键（v-router 任务 / 老 JSON），显示「—」且不算差异。 */
  unknown: string[]
  seedKind: SeedKind
  /** outputs_meta 解析出的真实 seed（P1）；无记录或未解析时为 null。 */
  resolvedSeed: number | null
  source: 'local' | 'v-router'
}

export type DiffStatus =
  | 'same'
  | 'changed'
  | 'unset-value'
  | 'missing'
  | 'not-applicable'
  | 'invalid'

export interface DiffRow {
  key: string
  group: ParamGroup
  labelKey: LabelKey
  left: string
  right: string
  status: DiffStatus
  /** 附加说明的 i18n 键 + 可选插值参数。 */
  detailKey?: 'compareSeedRandom' | 'compareSideNotApplicable' | 'compareSideMissing' | 'compareInvalidValue'
  detailSide?: 'left' | 'right'
}

export interface DiffSummary {
  changed: number
  unsetValue: number
  notApplicable: number
  missing: number
  invalid: number
  same: number
}
