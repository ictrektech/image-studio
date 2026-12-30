import type { GeneratePayload, JobRecord, ModelInfo } from '../../api/client'

export const MATRIX_MAX_COMBOS = 24
export const MATRIX_MAX_PROMPT_ROWS = 24
export const MATRIX_GROUP_STORAGE_KEY = 'image-studio.matrix.groups'
export const MATRIX_PROMPT_DRAFT_STORAGE_KEY = 'image-studio.matrix.prompt-draft'
const MAX_GROUPS = 20

export interface MatrixPromptPair {
  prompt: string
  negative_prompt: string
}

export interface MatrixAxes {
  /** 提示词对轴：每个（正向，负向）对生成一组组合 */
  promptPairs: MatrixPromptPair[]
  /** 模型引用：`<model_key>::<model_variant>`，与 GeneratePage 的 modelEntryKey 一致 */
  models: string[]
  samplers: string[]
  steps: number[]
  cfgs: number[]
  /** 每个组合使用的种子；-1 表示随机 */
  seeds: number[]
}

export interface MatrixCombo {
  prompt: string
  negativePrompt: string
  modelRef: string
  sampler: string
  steps: number
  cfg: number
  seed: number
}

export interface MatrixComputeOverride {
  deployment_id: string
  model_id: string
  runtime_parameters: Partial<GeneratePayload>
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
  /** 与 matrixCombos(axes) 的顺序一一对应；空字符串表示未拿到 jobId */
  jobIds: string[]
  /** 与 jobIds 对应；false 表示尚未发起提交。旧分组缺省视为全部已尝试 */
  attempted?: boolean[]
  /** 提交时的基础参数快照；重试与恢复优先使用它，不依赖当前表单 */
  basePayload?: GeneratePayload
  /** 提交时生效的算力部署覆盖快照 */
  compute?: MatrixComputeOverride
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
  for (const pair of axes.promptPairs) {
    for (const modelRef of axes.models) {
      for (const sampler of axes.samplers) {
        for (const steps of axes.steps) {
          for (const cfg of axes.cfgs) {
            for (const seed of axes.seeds) {
              combos.push({
                prompt: pair.prompt, negativePrompt: pair.negative_prompt,
                modelRef, sampler, steps, cfg, seed,
              })
            }
          }
        }
      }
    }
  }
  return combos
}

export function matrixComboCount(axes: MatrixAxes): number {
  return axes.promptPairs.length * axes.models.length * axes.samplers.length
    * axes.steps.length * axes.cfgs.length * axes.seeds.length
}

function sameList<T>(left: T[], right: T[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index])
}

function samePromptPairs(left: MatrixPromptPair[], right: MatrixPromptPair[]): boolean {
  return left.length === right.length
    && left.every((item, index) => item.prompt === right[index]?.prompt
      && item.negative_prompt === right[index]?.negative_prompt)
}

/** 两组轴是否完全相同（顺序也一致，因为 jobIds 按 matrixCombos 顺序对应）。 */
export function sameAxes(left: MatrixAxes, right: MatrixAxes): boolean {
  return samePromptPairs(left.promptPairs, right.promptPairs) && sameList(left.models, right.models)
    && sameList(left.samplers, right.samplers) && sameList(left.steps, right.steps)
    && sameList(left.cfgs, right.cfgs) && sameList(left.seeds, right.seeds)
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

/** 单个矩阵组合的 payload；与 expandMatrixPayloads 的元素构造保持一致。 */
export function matrixComboPayload(base: GeneratePayload, combo: MatrixCombo): GeneratePayload {
  return {
    ...base,
    prompt: combo.prompt || base.prompt,
    negative_prompt: combo.negativePrompt,
    ...parseModelRef(combo.modelRef),
    sampler: combo.sampler,
    steps: combo.steps,
    cfg_scale: combo.cfg,
    seed: combo.seed,
    batch_count: 1,
  }
}

export function expandMatrixPayloads(base: GeneratePayload, axes: MatrixAxes): GeneratePayload[] {
  if (!axes.seeds.length || axes.seeds.some(seed => !Number.isInteger(seed) || seed < -1)) {
    throw new MatrixError('seed')
  }
  if (!axes.promptPairs.length || axes.promptPairs.some(pair => !pair.prompt.trim())) throw new MatrixError('empty')
  const combos = matrixCombos(axes)
  if (!combos.length) throw new MatrixError('empty')
  if (combos.length > MATRIX_MAX_COMBOS) throw new MatrixError('limit', combos.length)
  return combos.map(combo => matrixComboPayload(base, combo))
}

/** 套用提交时的算力部署覆盖；与初始提交的 compute 合并规则一致。 */
export function applyMatrixCompute(payload: GeneratePayload, compute?: MatrixComputeOverride): GeneratePayload {
  const itemModelId = payload.model_variant ? `${payload.model_key}@${payload.model_variant}` : payload.model_key
  if (!compute || compute.model_id !== itemModelId) {
    return { ...payload, compute_deployment_id: compute?.deployment_id || '' }
  }
  return { ...payload, ...compute.runtime_parameters, compute_deployment_id: compute.deployment_id }
}

/** 把负向选择索引换成去空格后的文本；-1 或空白项表示无负向，空选择回退为无负向。 */
export function resolveNegativeTexts(selection: number[], negatives: string[]): string[] {
  const texts: string[] = []
  for (const index of selection) {
    const text = index < 0 ? '' : (negatives[index] ?? '').trim()
    if (!texts.includes(text)) texts.push(text)
  }
  if (!texts.length) texts.push('')
  return texts
}

export interface MatrixPromptEditorState {
  prompts: string[]
  negatives: string[]
  selections: number[][]
}

/** 从提示词对快照恢复编辑器状态：同一正向的多个负向合并成一行多选。 */
export function buildPromptEditorState(
  pairs: MatrixPromptPair[],
  fallbackPrompt: string,
  fallbackNegative: string,
): MatrixPromptEditorState {
  const source = pairs.length ? pairs : [{ prompt: fallbackPrompt, negative_prompt: fallbackNegative }]
  const negatives: string[] = []
  for (const pair of source) {
    const negative = pair.negative_prompt
    if (negative.trim() && !negatives.includes(negative)) negatives.push(negative)
  }
  const placeholder = negatives.length === 0
  if (placeholder) negatives.push('')
  const prompts: string[] = []
  const selections: number[][] = []
  for (const pair of source) {
    let index = prompts.indexOf(pair.prompt)
    if (index === -1) {
      prompts.push(pair.prompt)
      selections.push([])
      index = selections.length - 1
    }
    const negative = pair.negative_prompt
    const selectedIndex = negative.trim() ? negatives.indexOf(negative) : (placeholder ? 0 : -1)
    if (!selections[index].includes(selectedIndex)) selections[index].push(selectedIndex)
  }
  if (!prompts.length) {
    prompts.push(fallbackPrompt)
    selections.push([0])
  }
  return { prompts, negatives, selections }
}

/** 重试/恢复使用的基础参数：优先用分组快照；旧分组回退到分组字段加当前表单其余默认值。 */
export function matrixGroupBasePayload(group: MatrixGroup, fallback: GeneratePayload): GeneratePayload {
  if (group.basePayload) return { ...group.basePayload }
  return {
    ...fallback,
    prompt: group.prompt || fallback.prompt,
    negative_prompt: group.negative_prompt,
    width: group.width || fallback.width,
    height: group.height || fallback.height,
  }
}

type MatrixStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

function normalizePromptEditorState(value: unknown): MatrixPromptEditorState | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Partial<MatrixPromptEditorState>
  if (!Array.isArray(raw.prompts) || !Array.isArray(raw.negatives) || !Array.isArray(raw.selections)) return null
  if (!raw.prompts.length || raw.prompts.length > MATRIX_MAX_PROMPT_ROWS) return null
  if (!raw.negatives.length || raw.negatives.length > MATRIX_MAX_PROMPT_ROWS) return null
  const prompts = raw.prompts.filter((item): item is string => typeof item === 'string')
  const negatives = raw.negatives.filter((item): item is string => typeof item === 'string')
  if (prompts.length !== raw.prompts.length || negatives.length !== raw.negatives.length) return null
  if (raw.selections.length !== prompts.length) return null
  const selections = raw.selections.map(item => (
    Array.isArray(item) && item.every(index => typeof index === 'number' && Number.isInteger(index))
      ? [...item]
      : null
  ))
  if (selections.some(item => item === null)) return null
  return { prompts, negatives, selections: selections as number[][] }
}

/** 读取未提交的提示词列表草稿；只接受当前分组作用域的草稿。 */
export function loadMatrixPromptDraft(
  storage: MatrixStorage | null,
  scopeId: string,
): MatrixPromptEditorState | null {
  if (!storage) return null
  try {
    const raw = storage.getItem(MATRIX_PROMPT_DRAFT_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { scopeId?: unknown } | null
    if (!parsed || typeof parsed !== 'object' || parsed.scopeId !== scopeId) return null
    return normalizePromptEditorState(parsed)
  } catch {
    return null
  }
}

export function saveMatrixPromptDraft(
  storage: MatrixStorage | null,
  scopeId: string,
  state: MatrixPromptEditorState,
): void {
  try {
    storage?.setItem(MATRIX_PROMPT_DRAFT_STORAGE_KEY, JSON.stringify({ scopeId, ...state }))
  } catch {
    // 存储不可用时忽略；本次会话内的提示词列表仍然可用。
  }
}

export function clearMatrixPromptDraft(storage: MatrixStorage | null): void {
  try {
    storage?.removeItem(MATRIX_PROMPT_DRAFT_STORAGE_KEY)
  } catch {
    // 存储不可用时忽略。
  }
}

/** 兼容旧分组：旧格式把种子放在 group.seed，axes 没有 seeds，也没有 prompt 等字段。 */
function normalizeGroup(value: unknown): MatrixGroup | null {
  const group = value as (Partial<MatrixGroup> & { seed?: unknown }) | null
  if (!group || typeof group.id !== 'string' || !Array.isArray(group.jobIds) || typeof group.createdAt !== 'string') return null
  const axes = group.axes as Partial<MatrixAxes> | undefined
  if (!axes || !Array.isArray(axes.models) || !Array.isArray(axes.samplers)
    || !Array.isArray(axes.steps) || !Array.isArray(axes.cfgs)) return null
  const legacySeed = typeof group.seed === 'number' && Number.isInteger(group.seed) && group.seed >= -1 ? group.seed : -1
  const seeds = Array.isArray(axes.seeds) && axes.seeds.length ? axes.seeds : [legacySeed]
  const jobIds = group.jobIds.map(item => (typeof item === 'string' ? item : ''))
  const attempted = Array.isArray(group.attempted)
    ? jobIds.map((_, index) => Boolean(group.attempted![index]))
    : jobIds.map(() => true)
  const rawBase = group.basePayload
  const basePayload = rawBase && typeof rawBase === 'object' && !Array.isArray(rawBase)
    ? rawBase as GeneratePayload
    : undefined
  const rawCompute = group.compute
  const compute = rawCompute && typeof rawCompute === 'object' && typeof rawCompute.deployment_id === 'string'
    ? rawCompute
    : undefined
  const anyAxes = axes as Partial<MatrixAxes> & { prompts?: unknown }
  const rawPairs = Array.isArray(anyAxes.promptPairs)
    ? anyAxes.promptPairs.filter((item): item is MatrixPromptPair => (
      Boolean(item) && typeof item === 'object'
      && typeof (item as MatrixPromptPair).prompt === 'string'
      && typeof (item as MatrixPromptPair).negative_prompt === 'string'
    ))
    : []
  const prompt = typeof group.prompt === 'string' ? group.prompt : ''
  const negativePrompt = typeof group.negative_prompt === 'string' ? group.negative_prompt : ''
  const savedPrompts = !rawPairs.length && Array.isArray(anyAxes.prompts)
    ? anyAxes.prompts.filter((item): item is string => typeof item === 'string')
    : []
  const fallbackPrompt = prompt.trim() || basePayload?.prompt || ''
  const fallbackNegative = (negativePrompt.trim() || basePayload?.negative_prompt || '').trim()
  const promptPairs = rawPairs.length
    ? rawPairs.map(pair => ({ prompt: pair.prompt.trim(), negative_prompt: pair.negative_prompt.trim() }))
    : (savedPrompts.length ? savedPrompts : [fallbackPrompt])
      .map(item => ({ prompt: item.trim(), negative_prompt: fallbackNegative }))
  return {
    id: group.id,
    createdAt: group.createdAt,
    prompt: promptPairs[0]?.prompt || prompt,
    negative_prompt: promptPairs[0]?.negative_prompt ?? negativePrompt,
    width: typeof group.width === 'number' ? group.width : 0,
    height: typeof group.height === 'number' ? group.height : 0,
    axes: {
      promptPairs,
      models: axes.models,
      samplers: axes.samplers,
      steps: axes.steps,
      cfgs: axes.cfgs,
      seeds,
    },
    jobIds,
    attempted,
    ...(basePayload ? { basePayload } : {}),
    ...(compute ? { compute } : {}),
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
  const current = loadMatrixGroups(storage)
  const exists = current.some(item => item.id === group.id)
  // 已存在的分组原位更新，避免重试旧分组时把最新分组挤出 20 个上限。
  const next = exists
    ? current.map(item => (item.id === group.id ? group : item))
    : [group, ...current].slice(0, MAX_GROUPS)
  try {
    storage?.setItem(MATRIX_GROUP_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // 存储不可用时仍返回内存列表，本次会话的网格可用。
  }
  return next
}
