import type { GeneratePayload, JobRecord, ModelInfo } from '../../api/client'

export const MATRIX_MAX_COMBOS = 24
export const MATRIX_GROUP_STORAGE_KEY = 'image-studio.matrix.groups'
const MAX_GROUPS = 20

export interface MatrixAxes {
  /** 模型引用：`<model_key>::<model_variant>`，与 GeneratePage 的 modelEntryKey 一致 */
  models: string[]
  samplers: string[]
  steps: number[]
  cfgs: number[]
  /** 每个组合使用的种子；-1 表示随机 */
  seeds: number[]
}

export interface MatrixCombo {
  modelRef: string
  sampler: string
  steps: number
  cfg: number
  seed: number
}

export interface MatrixGroup {
  id: string
  createdAt: string
  /** 提交时的生成参数；旧分组没有这些字段时为空值 */
  prompt: string
  negative_prompt: string
  width: number
  height: number
  axes: MatrixAxes
  /** 与 matrixCombos(axes) 的顺序一一对应；空字符串表示该组合提交失败 */
  jobIds: string[]
}

export type MatrixErrorCode = 'seed' | 'empty' | 'limit'

export class MatrixError extends Error {
  constructor(public code: MatrixErrorCode, public count = 0) {
    super(code)
    this.name = 'MatrixError'
  }
}

function parseModelRef(ref: string): { model_key: string; model_variant: string } {
  const [key, variant = ''] = ref.split('::')
  return { model_key: key, model_variant: variant }
}

/** 模型在矩阵网格与导出图中的显示名；找不到模型时回退到 key。 */
export function matrixModelLabel(models: ModelInfo[], key: string, variantId: string): string {
  const model = models.find(item => item.key === key)
  if (!model) return key
  if (!variantId) return model.name
  const variant = model.variants?.find(item => item.id === variantId)
  return variant ? `${model.name} · ${variant.name}` : model.name
}

/** 模型或 variant 的 runtime.parameters.cfg_scale === false 时，CFG 固定为模型默认值。 */
export function isCfgUnsupportedModel(models: ModelInfo[], modelRef: string): boolean {
  const [key, variant = ''] = modelRef.split('::')
  const base = models.find(model => model.key === key)
  const active = variant ? base?.variants?.find(item => item.id === variant) : base
  return (active?.runtime?.parameters?.cfg_scale ?? true) === false
}

/** 成功任务的首个非视频输出；与页面现有判断保持一致。 */
export function matrixImageOutput(job: JobRecord | undefined): string | undefined {
  if (!job || job.status !== 'succeeded') return undefined
  return job.outputs.find(name => !/\.(mp4|webm|mov)$/i.test(name))
}

/** 组合种子的显示值：固定种子直接用；随机种子只认 metadata 中已解析的真实值。 */
export function resolveCellSeed(
  seed: number,
  job: JobRecord | undefined,
  filename: string | undefined,
): number | null {
  if (seed >= 0) return seed
  if (!job || !filename) return null
  const meta = job.metadata?.outputs_meta?.find(item => item.filename === filename)
  if (meta?.seed_resolved === true && typeof meta.seed === 'number' && meta.seed >= 0) return meta.seed
  return null
}

export const isSeedValue = (value: number) => Number.isInteger(value) && value >= -1
export const isStepsValue = (value: number) => Number.isInteger(value) && value >= 1 && value <= 150
export const isCfgValue = (value: number) => Number.isFinite(value) && value >= 1 && value <= 30

/** 解析多值输入：返回去重后的数值；含非法值或非数字时返回 null；空输入返回 []。 */
export function parseValueTokens(raw: string, validate: (value: number) => boolean): number[] | null {
  const tokens = raw.split(/[,，\s]+/).filter(Boolean)
  if (!tokens.length) return []
  const parsed = tokens.map(Number)
  if (parsed.some(value => !Number.isFinite(value) || !validate(value))) return null
  return [...new Set(parsed)]
}

export function matrixCombos(axes: MatrixAxes): MatrixCombo[] {
  const combos: MatrixCombo[] = []
  for (const modelRef of axes.models) {
    for (const sampler of axes.samplers) {
      for (const steps of axes.steps) {
        for (const cfg of axes.cfgs) {
          for (const seed of axes.seeds) {
            combos.push({ modelRef, sampler, steps, cfg, seed })
          }
        }
      }
    }
  }
  return combos
}

export function matrixComboCount(axes: MatrixAxes): number {
  return axes.models.length * axes.samplers.length * axes.steps.length * axes.cfgs.length * axes.seeds.length
}

function sameList<T>(left: T[], right: T[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index])
}

/** 两组轴是否完全相同（顺序也一致，因为 jobIds 按 matrixCombos 顺序对应）。 */
export function sameAxes(left: MatrixAxes, right: MatrixAxes): boolean {
  return sameList(left.models, right.models) && sameList(left.samplers, right.samplers)
    && sameList(left.steps, right.steps) && sameList(left.cfgs, right.cfgs)
    && sameList(left.seeds, right.seeds)
}

/** 展开为任务 payload：每个组合带自己的 seed，batch_count 强制 1（否则后端按 seed + i 递增）。 */
export interface MatrixTemplateFallback {
  prompt: string
  negativePrompt: string
  resolvedSeed?: number | null
}

/** 用矩阵结果任务构造生成参数模板；矩阵任务固定 batch_count=1。 */
export function matrixTemplatePayload(
  base: GeneratePayload,
  job: JobRecord,
  fallback: MatrixTemplateFallback,
): Partial<GeneratePayload> {
  return {
    ...base,
    prompt: job.prompt || fallback.prompt,
    negative_prompt: job.negative_prompt || fallback.negativePrompt,
    model_key: job.model_key,
    model_variant: job.model_variant,
    width: job.width,
    height: job.height,
    steps: job.steps,
    cfg_scale: job.cfg_scale,
    sampler: job.sampler,
    seed: fallback.resolvedSeed ?? job.seed,
    batch_count: 1,
  }
}

export function expandMatrixPayloads(base: GeneratePayload, axes: MatrixAxes): GeneratePayload[] {
  if (!axes.seeds.length || axes.seeds.some(seed => !Number.isInteger(seed) || seed < -1)) {
    throw new MatrixError('seed')
  }
  const combos = matrixCombos(axes)
  if (!combos.length) throw new MatrixError('empty')
  if (combos.length > MATRIX_MAX_COMBOS) throw new MatrixError('limit', combos.length)
  return combos.map(combo => ({
    ...base,
    ...parseModelRef(combo.modelRef),
    sampler: combo.sampler,
    steps: combo.steps,
    cfg_scale: combo.cfg,
    seed: combo.seed,
    batch_count: 1,
  }))
}

type MatrixStorage = Pick<Storage, 'getItem' | 'setItem'>

/** 兼容旧分组：旧格式把种子放在 group.seed，axes 没有 seeds，也没有 prompt 等字段。 */
function normalizeGroup(value: unknown): MatrixGroup | null {
  const group = value as (Partial<MatrixGroup> & { seed?: unknown }) | null
  if (!group || typeof group.id !== 'string' || !Array.isArray(group.jobIds) || typeof group.createdAt !== 'string') return null
  const axes = group.axes as Partial<MatrixAxes> | undefined
  if (!axes || !Array.isArray(axes.models) || !Array.isArray(axes.samplers)
    || !Array.isArray(axes.steps) || !Array.isArray(axes.cfgs)) return null
  const legacySeed = typeof group.seed === 'number' && Number.isInteger(group.seed) && group.seed >= -1 ? group.seed : -1
  const seeds = Array.isArray(axes.seeds) && axes.seeds.length ? axes.seeds : [legacySeed]
  return {
    id: group.id,
    createdAt: group.createdAt,
    prompt: typeof group.prompt === 'string' ? group.prompt : '',
    negative_prompt: typeof group.negative_prompt === 'string' ? group.negative_prompt : '',
    width: typeof group.width === 'number' ? group.width : 0,
    height: typeof group.height === 'number' ? group.height : 0,
    axes: {
      models: axes.models,
      samplers: axes.samplers,
      steps: axes.steps,
      cfgs: axes.cfgs,
      seeds,
    },
    jobIds: group.jobIds,
  }
}

export function loadMatrixGroups(storage: MatrixStorage | null): MatrixGroup[] {
  if (!storage) return []
  try {
    const raw = storage.getItem(MATRIX_GROUP_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.map(normalizeGroup).filter((group): group is MatrixGroup => group !== null)
  } catch {
    return []
  }
}

export function saveMatrixGroup(storage: MatrixStorage | null, group: MatrixGroup): MatrixGroup[] {
  const next = [group, ...loadMatrixGroups(storage).filter(item => item.id !== group.id)].slice(0, MAX_GROUPS)
  try {
    storage?.setItem(MATRIX_GROUP_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // 存储不可用时仍返回内存列表，本次会话的网格可用。
  }
  return next
}
