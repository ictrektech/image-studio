import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { api } from '../../api/client'
import { messages } from '../../i18n'
import {
  matrixAnnotationLines, resolveExportColumns, withMatrixExportColumns, type MatrixExportPlan,
} from '../../lib/matrix/exportPlan'
import { renderMatrixExport } from '../../lib/matrix/renderMatrixExport'

type Dict = typeof messages['zh-CN']

export default function MatrixExportDialog({ open, plan, t, onClose }: {
  open: boolean
  plan: MatrixExportPlan
  t: Dict
  onClose: () => void
}) {
  const maxColumns = Math.max(1, plan.cells.length)
  const [columns, setColumns] = useState(() => Math.max(1, resolveExportColumns(plan.cells.length)))
  const [exporting, setExporting] = useState(false)
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [failedImages, setFailedImages] = useState<Set<string>>(() => new Set())

  useEffect(() => {
    if (!open) return
    setColumns(Math.max(1, resolveExportColumns(plan.cells.length)))
    setProgress(null)
    setFailedImages(new Set())
  }, [open, plan.groupId, plan.cells.length])

  const previewPlan = useMemo(() => withMatrixExportColumns(plan, columns), [plan, columns])
  const { layout } = previewPlan
  const resolution = t.matrixExportResolution
    .replace('{width}', String(layout.outputWidth))
    .replace('{height}', String(layout.outputHeight))
    + (layout.scale < 1 ? ` ${t.matrixExportedScaled.replace('{scale}', String(Math.round(layout.scale * 100)))}` : '')

  const handleColumnsChange = (raw: string) => {
    const next = Number(raw)
    if (!Number.isFinite(next)) return
    setColumns(Math.min(maxColumns, Math.max(1, Math.floor(next))))
  }

  const startExport = async () => {
    if (exporting) return
    setExporting(true)
    setProgress({ done: 0, total: previewPlan.cells.length })
    try {
      const result = await renderMatrixExport(previewPlan, {
        outputUrl: api.outputUrl,
        cfgDefaultLabel: t.matrixCfgDefault,
        imageFailedLabel: t.matrixExportNoImage,
        onProgress: (done, total) => setProgress({ done, total }),
      })
      const summary = (result.placeholderCount > 0 ? t.matrixExportedPlaceholders : t.matrixExported)
        .replace('{width}', String(result.width))
        .replace('{height}', String(result.height))
        .replace('{n}', String(result.placeholderCount))
      toast.success(result.scale < 1
        ? `${summary} ${t.matrixExportedScaled.replace('{scale}', String(Math.round(result.scale * 100)))}`
        : summary)
      onClose()
    } catch {
      toast.error(t.matrixExportFailed)
    } finally {
      setExporting(false)
      setProgress(null)
    }
  }

  return (
    <Dialog open={open} onOpenChange={next => { if (!next && !exporting) onClose() }}>
      <DialogContent className="w-[min(960px,calc(100vw-2rem))] gap-4 p-4 sm:max-w-[960px]">
        <DialogHeader>
          <DialogTitle className="text-base">{t.matrixExportPreviewTitle}</DialogTitle>
        </DialogHeader>
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <label className="flex items-center gap-1.5">
            <span>{t.matrixExportColumns}</span>
            <Input
              type="number"
              min={1}
              max={maxColumns}
              value={columns}
              disabled={exporting}
              onChange={event => handleColumnsChange(event.target.value)}
              className="h-8 w-20 text-xs"
            />
          </label>
          <span className="text-muted-foreground">
            {t.matrixExportLayoutSummary.replace('{rows}', String(layout.rows)).replace('{cols}', String(layout.columns))}
          </span>
          <span className="text-muted-foreground">{resolution}</span>
        </div>
        <p className="text-xs text-muted-foreground">{t.matrixExportPreviewHint}</p>
        <div className="max-h-[55vh] overflow-auto rounded-lg border p-3" style={{ background: '#ffffff', borderColor: '#cbd5e1' }}>
          <div
            style={{
              display: 'grid',
              gap: 8,
              gridTemplateColumns: `repeat(${Math.max(1, layout.columns)}, minmax(120px, 1fr))`,
            }}
          >
            {previewPlan.cells.map(cell => {
              const lines = matrixAnnotationLines(cell.annotations, { cfgDefault: t.matrixCfgDefault })
              const imageUrl = cell.status === 'ready' && cell.jobId && cell.filename
                ? api.outputUrl(cell.jobId, cell.filename)
                : null
              const previewUrl = imageUrl && !failedImages.has(imageUrl) ? imageUrl : null
              return (
                <div
                  key={cell.index}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                    minWidth: 0,
                    padding: 6,
                    border: '1px solid #cbd5e1',
                    borderRadius: 6,
                    background: '#ffffff',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      overflow: 'hidden',
                      aspectRatio: `${layout.imageWidth} / ${layout.imageHeight}`,
                      borderRadius: 4,
                      background: '#f1f5f9',
                    }}
                  >
                    {previewUrl ? (
                      <img
                        className="size-full object-contain"
                        src={previewUrl}
                        alt=""
                        onError={() => setFailedImages(previous => (
                          previous.has(previewUrl) ? previous : new Set(previous).add(previewUrl)
                        ))}
                      />
                    ) : (
                      <span className="px-2 text-center text-[11px]" style={{ color: '#64748b' }}>
                        {cell.placeholder || t.matrixExportNoImage}
                      </span>
                    )}
                  </div>
                  <div className="grid gap-0.5 break-words text-[11px] leading-tight">
                    <span className="font-semibold" style={{ color: '#0f172a' }}>{lines.model}</span>
                    <span className="line-clamp-2" style={{ color: '#475569' }}>{lines.prompt}</span>
                    {lines.negative && <span className="line-clamp-2" style={{ color: '#64748b' }}>− {lines.negative}</span>}
                    <span style={{ color: '#475569' }}>{lines.params}</span>
                    <span style={{ color: '#475569' }}>{lines.seed}</span>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="outline" size="sm" disabled={exporting} onClick={onClose}>{t.dialogCancel}</Button>
          <Button size="sm" disabled={exporting || previewPlan.blocker !== null} onClick={() => void startExport()}>
            {exporting && <Spinner className="size-3.5" />}
            {exporting && progress
              ? t.matrixExporting.replace('{done}', String(progress.done)).replace('{total}', String(progress.total))
              : t.matrixExportStart}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
