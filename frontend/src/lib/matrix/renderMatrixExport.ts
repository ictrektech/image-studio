import {
  matrixAnnotationLines, matrixExportFilename,
  type MatrixExportCell, type MatrixExportLayout, type MatrixExportPlan,
} from './exportPlan'

export interface RenderMatrixExportOptions {
  outputUrl: (jobId: string, filename: string) => string
  cfgDefaultLabel: string
  imageFailedLabel: string
  onProgress?: (done: number, total: number) => void
}

export interface MatrixExportRenderResult {
  width: number
  height: number
  scale: number
  placeholderCount: number
}

type DrawableImage = ImageBitmap | HTMLImageElement

const FONT_FAMILY = 'system-ui, -apple-system, "Segoe UI", "Noto Sans", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif'

export function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, maxLines: number): string[] {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (!normalized || maxLines <= 0) return []
  const lines: string[] = []
  let line = ''
  for (const ch of Array.from(normalized)) {
    const next = line + ch
    if (!line || ctx.measureText(next).width <= maxWidth) {
      line = next
      continue
    }
    lines.push(line.trimEnd())
    line = ch === ' ' ? '' : ch
  }
  if (line.trim()) lines.push(line.trimEnd())
  if (lines.length <= maxLines) return lines
  const clipped = lines.slice(0, maxLines)
  let last = clipped[maxLines - 1]
  while (last.length > 0 && ctx.measureText(`${last}…`).width > maxWidth) last = last.slice(0, -1)
  clipped[maxLines - 1] = `${last.trimEnd()}…`
  return clipped
}

async function loadDrawable(url: string): Promise<DrawableImage> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`image request failed: ${response.status}`)
  const blob = await response.blob()
  if (typeof createImageBitmap === 'function') return createImageBitmap(blob)
  const objectUrl = URL.createObjectURL(blob)
  try {
    return await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image()
      image.onload = () => resolve(image)
      image.onerror = () => reject(new Error('image decode failed'))
      image.src = objectUrl
    })
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}

function closeDrawable(image: DrawableImage) {
  if ('close' in image && typeof image.close === 'function') image.close()
}

function drawCard(ctx: CanvasRenderingContext2D, layout: MatrixExportLayout, x: number, y: number) {
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(x, y, layout.cellWidth, layout.cellHeight)
  const lineWidth = Math.max(1, layout.pad * 0.08)
  ctx.strokeStyle = '#cbd5e1'
  ctx.lineWidth = lineWidth
  ctx.strokeRect(x + lineWidth / 2, y + lineWidth / 2, layout.cellWidth - lineWidth, layout.cellHeight - lineWidth)
  ctx.fillStyle = '#f1f5f9'
  ctx.fillRect(x + layout.pad, y + layout.pad, layout.imageWidth, layout.imageHeight)
}

function drawContain(
  ctx: CanvasRenderingContext2D,
  image: DrawableImage,
  x: number,
  y: number,
  width: number,
  height: number,
) {
  const imageWidth = image.width
  const imageHeight = image.height
  if (!imageWidth || !imageHeight) return
  const factor = Math.min(width / imageWidth, height / imageHeight)
  const drawWidth = imageWidth * factor
  const drawHeight = imageHeight * factor
  ctx.drawImage(image, x + (width - drawWidth) / 2, y + (height - drawHeight) / 2, drawWidth, drawHeight)
}

function drawPlaceholder(
  ctx: CanvasRenderingContext2D,
  layout: MatrixExportLayout,
  x: number,
  y: number,
  text: string,
) {
  const maxWidth = layout.imageWidth - layout.pad * 2
  ctx.font = `500 ${layout.metaFont}px ${FONT_FAMILY}`
  const lines = wrapText(ctx, text, maxWidth, 4)
  if (!lines.length) return
  const lineHeight = layout.metaFont * layout.lineHeight
  ctx.fillStyle = '#64748b'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  let cursorY = y + layout.pad + layout.imageHeight / 2 - (lines.length * lineHeight) / 2 + lineHeight / 2
  for (const line of lines) {
    ctx.fillText(line, x + layout.pad + layout.imageWidth / 2, cursorY)
    cursorY += lineHeight
  }
  ctx.textAlign = 'left'
  ctx.textBaseline = 'top'
}

function drawAnnotations(
  ctx: CanvasRenderingContext2D,
  layout: MatrixExportLayout,
  x: number,
  y: number,
  cell: MatrixExportCell,
  options: RenderMatrixExportOptions,
) {
  const lines = matrixAnnotationLines(cell.annotations, { cfgDefault: options.cfgDefaultLabel })
  const modelLineHeight = layout.modelFont * layout.lineHeight
  const metaLineHeight = layout.metaFont * layout.lineHeight
  const textX = x + layout.pad
  const maxWidth = layout.imageWidth
  let cursorY = y + layout.pad + layout.imageHeight + Math.round(layout.pad * 0.75)
  ctx.textAlign = 'left'
  ctx.textBaseline = 'top'

  ctx.fillStyle = '#0f172a'
  ctx.font = `bold ${layout.modelFont}px ${FONT_FAMILY}`
  for (const line of wrapText(ctx, lines.model, maxWidth, 2)) {
    ctx.fillText(line, textX, cursorY)
    cursorY += modelLineHeight
  }

  ctx.fillStyle = '#475569'
  ctx.font = `400 ${layout.metaFont}px ${FONT_FAMILY}`
  for (const line of wrapText(ctx, lines.prompt, maxWidth, 2)) {
    ctx.fillText(line, textX, cursorY)
    cursorY += metaLineHeight
  }
  if (lines.negative) {
    ctx.fillStyle = '#64748b'
    for (const line of wrapText(ctx, `− ${lines.negative}`, maxWidth, 2)) {
      ctx.fillText(line, textX, cursorY)
      cursorY += metaLineHeight
    }
    ctx.fillStyle = '#475569'
  }
  for (const line of wrapText(ctx, lines.params, maxWidth, 2)) {
    ctx.fillText(line, textX, cursorY)
    cursorY += metaLineHeight
  }
  for (const line of wrapText(ctx, lines.seed, maxWidth, 1)) {
    ctx.fillText(line, textX, cursorY)
    cursorY += metaLineHeight
  }
}

function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (blob) resolve(blob)
      else reject(new Error('canvas toBlob returned null'))
    }, 'image/png')
  })
}

function triggerDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.rel = 'noopener'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export async function renderMatrixExport(
  plan: MatrixExportPlan,
  options: RenderMatrixExportOptions,
): Promise<MatrixExportRenderResult> {
  if (plan.blocker) throw new Error(`matrix export blocked: ${plan.blocker}`)
  const { layout } = plan
  if (!plan.cells.length || layout.outputWidth <= 0 || layout.outputHeight <= 0) {
    throw new Error('matrix export has no cells')
  }
  const canvas = document.createElement('canvas')
  canvas.width = layout.outputWidth
  canvas.height = layout.outputHeight
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('canvas 2d is unavailable')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.scale(layout.scale, layout.scale)
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'

  const total = plan.cells.length
  let readyCount = 0
  options.onProgress?.(0, total)

  for (const cell of plan.cells) {
    const column = cell.index % layout.columns
    const row = Math.floor(cell.index / layout.columns)
    const x = layout.margin + column * (layout.cellWidth + layout.gap)
    const y = layout.margin + row * (layout.cellHeight + layout.gap)
    drawCard(ctx, layout, x, y)
    let placeholderText = cell.placeholder
    if (cell.status === 'ready' && cell.jobId && cell.filename) {
      let image: DrawableImage | null = null
      try {
        image = await loadDrawable(options.outputUrl(cell.jobId, cell.filename))
        drawContain(ctx, image, x + layout.pad, y + layout.pad, layout.imageWidth, layout.imageHeight)
        readyCount += 1
      } catch {
        placeholderText = options.imageFailedLabel
      } finally {
        if (image) closeDrawable(image)
      }
    }
    if (placeholderText) drawPlaceholder(ctx, layout, x, y, placeholderText)
    drawAnnotations(ctx, layout, x, y, cell, options)
    options.onProgress?.(cell.index + 1, total)
  }

  if (readyCount === 0) throw new Error('matrix export loaded no images')
  const blob = await canvasToBlob(canvas)
  triggerDownload(blob, matrixExportFilename())
  return {
    width: canvas.width,
    height: canvas.height,
    scale: layout.scale,
    placeholderCount: total - readyCount,
  }
}
