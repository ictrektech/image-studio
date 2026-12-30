import type { JobRecord, ModelInfo } from '../../api/client'
import {
  isCfgUnsupportedModel, matrixCombos, matrixImageOutput, matrixModelLabel, resolveCellSeed,
  type MatrixAxes, type MatrixCombo, type MatrixGroup,
} from './matrix'

export const MAX_CANVAS_SIDE = 4096
export const MAX_CANVAS_PIXELS = 16_777_216
export const MATRIX_EXPORT_DEFAULT_SIZE = 512

export type MatrixCellStatus = 'ready' | 'running' | 'failed' | 'missing' | 'submit-failed' | 'no-image'
export type MatrixExportBlocker = 'stale' | 'running' | 'empty' | null

export interface MatrixExportText {
  randomSeed: string
  cfgDefault: string
  submitFailed: string
  missingJob: string
  generationFailed: string
  noImage: string
  running: string
  cancelled?: string
}

export interface MatrixExportAnnotations {
  prompt: string
  negative: string
  model: string
  sampler: string
  steps: number
  cfg: string
  cfgDefault: boolean
  seed: string
}

export interface MatrixExportCell {
  index: number
  status: MatrixCellStatus
  jobId: string
  filename: string | null
  annotations: MatrixExportAnnotations
  placeholder: string | null
}

export interface MatrixExportLayout {
  imageWidth: number
  imageHeight: number
  pad: number
  gap: number
  margin: number
  modelFont: number
  metaFont: number
  lineHeight: number
  annotationHeight: number
  cellWidth: number
  cellHeight: number
  columns: number
  rows: number
  baseWidth: number
  baseHeight: number
  scale: number
  outputWidth: number
  outputHeight: number
}

export interface MatrixExportPlan {
  groupId: string
  cells: MatrixExportCell[]
  layout: MatrixExportLayout
  blocker: MatrixExportBlocker
}

export interface MatrixExportPlanInput {
  group: MatrixGroup | null | undefined
  groupMatches: boolean
  jobsById: Map<string, JobRecord>
  models: ModelInfo[]
  text: MatrixExportText
}

export function computeExportScale(baseWidth: number, baseHeight: number): number {
  if (baseWidth <= 0 || baseHeight <= 0) return 1
  return Math.min(
    1,
    MAX_CANVAS_SIDE / baseWidth,
    MAX_CANVAS_SIDE / baseHeight,
    Math.sqrt(MAX_CANVAS_PIXELS / (baseWidth * baseHeight)),
  )
}

/** 默认列数取接近正方形的布局：4 张为 2×2，9 张为 3×3。 */
export function resolveExportColumns(cellCount: number): number {
  return cellCount > 0 ? Math.min(cellCount, Math.ceil(Math.sqrt(cellCount))) : 0
}

export function computeMatrixLayout(
  cellCount: number,
  imageWidth: number,
  imageHeight: number,
  columnsOverride?: number,
): MatrixExportLayout {
  const pad = Math.max(12, Math.round(imageWidth * 0.025))
  const gap = Math.max(16, Math.round(imageWidth * 0.04))
  const margin = Math.max(24, Math.round(imageWidth * 0.05))
  const modelFont = Math.max(18, Math.round(imageWidth * 0.038))
  const metaFont = Math.max(15, Math.round(imageWidth * 0.030))
  const lineHeight = 1.35
  const modelLine = modelFont * lineHeight
  const metaLine = metaFont * lineHeight
  const annotationHeight = Math.ceil(modelLine * 2 + metaLine * 7)
  const cellWidth = imageWidth + pad * 2
  const cellHeight = imageHeight + Math.round(pad * 0.75) + annotationHeight + pad
  const requested = columnsOverride != null && Number.isFinite(columnsOverride)
    ? Math.floor(columnsOverride)
    : resolveExportColumns(cellCount)
  const columns = cellCount > 0 ? Math.min(cellCount, Math.max(1, requested)) : 0
  const rows = cellCount > 0 ? Math.ceil(cellCount / columns) : 0
  const baseWidth = margin * 2 + columns * cellWidth + Math.max(0, columns - 1) * gap
  const baseHeight = margin * 2 + rows * cellHeight + Math.max(0, rows - 1) * gap
  const scale = computeExportScale(baseWidth, baseHeight)
  return {
    imageWidth,
    imageHeight,
    pad,
    gap,
    margin,
    modelFont,
    metaFont,
    lineHeight,
    annotationHeight,
    cellWidth,
    cellHeight,
    columns,
    rows,
    baseWidth,
    baseHeight,
    scale,
    outputWidth: Math.floor(baseWidth * scale),
    outputHeight: Math.floor(baseHeight * scale),
  }
}

export function matrixAnnotationLines(
  annotations: MatrixExportAnnotations,
  text: Pick<MatrixExportText, 'cfgDefault'>,
): { prompt: string; negative: string; model: string; params: string; seed: string } {
  const cfgSuffix = annotations.cfgDefault ? ` (${text.cfgDefault})` : ''
  return {
    prompt: annotations.prompt,
    negative: annotations.negative,
    model: annotations.model,
    params: `${annotations.sampler} · ${annotations.steps} steps · CFG ${annotations.cfg}${cfgSuffix}`,
    seed: `seed ${annotations.seed}`,
  }
}

export function matrixExportFilename(date: Date = new Date()): string {
  const two = (value: number) => String(value).padStart(2, '0')
  const day = `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}`
  const time = `${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`
  return `image-studio-matrix-${day}-${time}.png`
}

function buildAnnotations(
  combo: MatrixCombo,
  job: JobRecord | undefined,
  filename: string | null,
  models: ModelInfo[],
  text: MatrixExportText,
): MatrixExportAnnotations {
  const [modelKey, modelVariant = ''] = combo.modelRef.split('::')
  const effectiveJob = job?.status === 'succeeded' ? job : undefined
  const sampler = effectiveJob?.sampler || combo.sampler
  const steps = typeof effectiveJob?.steps === 'number' ? effectiveJob.steps : combo.steps
  const cfgUnsupported = isCfgUnsupportedModel(models, combo.modelRef)
  let cfg: string
  let cfgDefault = false
  if (cfgUnsupported) {
    if (effectiveJob) {
      cfg = String(effectiveJob.cfg_scale)
      cfgDefault = true
    } else {
      cfg = text.cfgDefault
    }
  } else {
    cfg = String(effectiveJob?.cfg_scale ?? combo.cfg)
  }
  const resolvedSeed = resolveCellSeed(combo.seed, effectiveJob, filename ?? undefined)
  return {
    prompt: effectiveJob ? effectiveJob.prompt : combo.prompt,
    negative: effectiveJob ? effectiveJob.negative_prompt : combo.negativePrompt,
    model: matrixModelLabel(models, modelKey, modelVariant),
    sampler,
    steps,
    cfg,
    cfgDefault,
    seed: resolvedSeed != null ? String(resolvedSeed) : text.randomSeed,
  }
}

function buildCell(
  combo: MatrixCombo,
  index: number,
  jobId: string,
  job: JobRecord | undefined,
  models: ModelInfo[],
  text: MatrixExportText,
): MatrixExportCell {
  const filename = matrixImageOutput(job) ?? null
  let status: MatrixCellStatus
  let placeholder: string | null = null
  if (!jobId) {
    status = 'submit-failed'
    placeholder = text.submitFailed
  } else if (!job) {
    status = 'missing'
    placeholder = text.missingJob
  } else if (job.status === 'queued' || job.status === 'running') {
    status = 'running'
    placeholder = text.running
  } else if (job.status === 'failed') {
    status = 'failed'
    placeholder = job.metadata?.cancelled === true
      ? (text.cancelled || job.error || text.generationFailed)
      : (job.error || text.generationFailed)
  } else if (!filename) {
    status = 'no-image'
    placeholder = text.noImage
  } else {
    status = 'ready'
  }
  return {
    index,
    status,
    jobId,
    filename,
    annotations: buildAnnotations(combo, job, filename, models, text),
    placeholder,
  }
}

export function buildMatrixExportPlan(input: MatrixExportPlanInput): MatrixExportPlan {
  const { group, groupMatches, jobsById, models, text } = input
  if (!group) {
    return {
      groupId: '',
      cells: [],
      layout: computeMatrixLayout(0, MATRIX_EXPORT_DEFAULT_SIZE, MATRIX_EXPORT_DEFAULT_SIZE),
      blocker: 'stale',
    }
  }
  const axes: MatrixAxes = group.axes
  const combos = matrixCombos(axes)
  const cells = combos.map((combo, index) => {
    const jobId = group.jobIds[index] ?? ''
    return buildCell(combo, index, jobId, jobId ? jobsById.get(jobId) : undefined, models, text)
  })
  const firstReady = cells.find(cell => cell.status === 'ready') ?? cells[0]
  const sampleJob = firstReady?.jobId ? jobsById.get(firstReady.jobId) : undefined
  const imageWidth = group.width > 0 ? group.width : (sampleJob?.width || MATRIX_EXPORT_DEFAULT_SIZE)
  const imageHeight = group.height > 0 ? group.height : (sampleJob?.height || MATRIX_EXPORT_DEFAULT_SIZE)
  const layout = computeMatrixLayout(cells.length, imageWidth, imageHeight)
  const readyCount = cells.filter(cell => cell.status === 'ready').length
  let blocker: MatrixExportBlocker = null
  if (!groupMatches) blocker = 'stale'
  else if (cells.some(cell => cell.status === 'running')) blocker = 'running'
  else if (readyCount === 0) blocker = 'empty'
  return {
    groupId: group.id,
    cells,
    layout,
    blocker,
  }
}

/** 用指定列数重算导出布局；用于导出预览中动态调整行数与列数。 */
export function withMatrixExportColumns(plan: MatrixExportPlan, columns: number): MatrixExportPlan {
  return {
    ...plan,
    layout: computeMatrixLayout(
      plan.cells.length,
      plan.layout.imageWidth,
      plan.layout.imageHeight,
      columns,
    ),
  }
}
