import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, CloudUpload, Download, GitCompareArrows, Pencil, RefreshCw, RotateCcw, Trash2, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Empty, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { Panel, PanelTitle } from '@/components/app/panel'
import { StatusBadge } from '@/components/app/status-badge'
import { useConfirm } from '@/components/app/confirm'
import { api, JobSummary } from '../api/client'
import { openInPhotoCraft } from '../api/photoCraft'
import { toast } from 'sonner'
import { messages } from '../i18n'
import { hasFailedUpload, hasPendingUpload, hasPendingUploads, ImmichUploadStatus, useImmichUploads } from '../immichUploads'
import { paginateEntries } from '../lib/modelCards'
import {
  clearComparePair, isPicked as isComparePicked, MAX_COMPARE_TARGETS, openCompare, toggleCompareTarget,
  useCompareState,
} from '../lib/compare/compareStore'

const JOBS_PAGE_SIZE = 20

export default function JobsPage({ t }: { t: typeof messages['zh-CN'] }) {
  const [jobs, setJobs] = useState<JobSummary[]>([])
  const [page, setPage] = useState(1)
  const panelRef = useRef<HTMLDivElement>(null)
  // 对比选择模式：从标题行「对比」进入后，缩略图上才显示勾选框；进入前列表保持干净。
  const [selecting, setSelecting] = useState(false)
  const { targets } = useCompareState()
  const selectedCount = targets.length
  const isPicked = (jobId: string, filename: string) => isComparePicked(jobId, filename)

  const load = async () => setJobs(await api.listJobsSummary())
  const paged = useMemo(() => paginateEntries(jobs, page, JOBS_PAGE_SIZE), [jobs, page])
  useEffect(() => {
    if (page > paged.totalPages) setPage(paged.totalPages)
  }, [page, paged.totalPages])
  const goToPage = (nextPage: number) => {
    setPage(nextPage)
    panelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }
  const { confirm, confirmElement } = useConfirm(t)
  const { upload, retry, busy } = useImmichUploads(t, load, confirm)

  const remove = async (jobId: string) => {
    if (!(await confirm(t.confirmDelete))) return
    await api.deleteJob(jobId)
    await load()
  }

  useEffect(() => {
    load().catch(() => undefined)
  }, [])

  // 依赖布尔值而不是 jobs 数组：否则每次刷新都会重建定时器，间隔被拉长。
  const pendingUploads = hasPendingUploads(jobs)

  useEffect(() => {
    if (!pendingUploads) return
    const timer = window.setInterval(() => load().catch(() => undefined), 2000)
    return () => window.clearInterval(timer)
  }, [pendingUploads])

  return (
    <Panel className="p-3" ref={panelRef}>
      {confirmElement}
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div>
          <PanelTitle>{t.jobs}</PanelTitle>
          <p className="mt-0.5 text-xs text-muted-foreground">{t.jobsHelp}</p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Button
            variant={selecting ? 'ghost' : 'outline'}
            onClick={() => {
              // 取消对比 = 退出选择态并清空已选，避免旧的选中高亮/勾选残留
              if (selecting) clearComparePair()
              setSelecting(prev => !prev)
            }}
          >
            {selecting ? <X size={15} /> : <GitCompareArrows size={15} />}
            {selecting ? t.compareExit : t.compareEnter}
          </Button>
          {selecting && (
            <Button
              disabled={selectedCount < 2}
              onClick={() => {
                openCompare()
                setSelecting(false)
              }}
            >
              <GitCompareArrows size={15} />{t.compareStartSelected.replace('{n}', String(selectedCount))}
            </Button>
          )}
          <Button variant="outline" onClick={load}><RefreshCw size={15} />{t.refresh}</Button>
        </div>
      </div>
      {selecting && (
        <div className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border bg-secondary px-2.5 py-2 text-xs">
          <GitCompareArrows size={14} />
          <span className="font-medium">{t.compareSelected.replace('{n}', String(selectedCount))}</span>
          {selectedCount < 2 && <span className="text-muted-foreground">{t.comparePickMore}</span>}
          {selectedCount >= MAX_COMPARE_TARGETS && <span className="text-muted-foreground">{t.compareMaxTargets}</span>}
          {selectedCount > 0 && (
            <Button variant="ghost" size="sm" className="ml-auto" onClick={clearComparePair}>
              <X size={14} />{t.compareClear}
            </Button>
          )}
        </div>
      )}
      <div className="grid gap-2">
        {paged.items.map(job => {
          const output = job.outputs[0]
          const isVideo = output ? /\.(mp4|webm|mov)$/i.test(output) : false
          const pending = hasPendingUpload(job)
          const failed = hasFailedUpload(job)
          const selectable = !!(output && !isVideo)
          const picked = selectable && isPicked(job.job_id, output)
          return (
            <Card
              className={`grid min-w-0 items-center gap-2.5 p-2.5 text-xs transition-colors max-lg:grid-cols-1 lg:grid-cols-[64px_84px_minmax(0,1fr)_64px_56px_minmax(0,1fr)_max-content] lg:gap-2 ${selecting && picked ? 'border-primary bg-primary/5' : ''} ${selecting && selectable ? 'cursor-pointer hover:border-primary/60' : ''}`}
              key={job.job_id}
            >
              <div className="relative grid size-16 place-items-center overflow-hidden rounded-md border bg-secondary text-xs text-muted-foreground">
                {output && isVideo ? (
                  <video className="size-full object-cover" src={api.outputUrl(job.job_id, output)} preload="metadata" muted />
                ) : output ? (
                  <img className="size-full object-cover" src={api.outputUrl(job.job_id, output)} alt="" />
                ) : (
                  <span>{job.status}</span>
                )}
                {selecting && selectable && (
                  <label
                    className="absolute left-1 top-1 grid size-5 cursor-pointer place-items-center rounded bg-white/90 shadow-sm dark:bg-slate-900/80"
                    title={t.compareAdd}
                  >
                    <Checkbox
                      className="size-3.5"
                      checked={picked}
                      disabled={!picked && selectedCount >= MAX_COMPARE_TARGETS}
                      onCheckedChange={() => toggleCompareTarget({ jobId: job.job_id, filename: output })}
                      aria-label={`${t.compareAdd} ${job.job_id}`}
                    />
                  </label>
                )}
              </div>
              <StatusBadge status={job.status}>{job.status}</StatusBadge>
              <Tooltip>
                <TooltipTrigger asChild>
                  <code className="min-w-0 truncate font-mono">{job.job_id}</code>
                </TooltipTrigger>
                <TooltipContent>{job.job_id}</TooltipContent>
              </Tooltip>
              <span>{job.width} x {job.height}</span>
              <span>{job.steps} steps</span>
              <p className="min-w-0 truncate">{job.prompt}</p>
              <div className="flex shrink-0 gap-1.5">
                {output && (
                  <Button variant="outline" size="icon-sm" asChild>
                    <a href={api.outputUrl(job.job_id, output)} download title={t.downloadOutput}><Download size={15} /></a>
                  </Button>
                )}
                {output && !isVideo && (
                  <Button
                    variant="outline"
                    size="icon-sm"
                    title={t.editInPhotoCraft}
                    onClick={() => {
                      openInPhotoCraft(job.job_id, output, t.editInPhotoCraft).catch(error => toast.error(error instanceof Error ? error.message : t.generationFailed))
                    }}
                  >
                    <Pencil size={15} />
                  </Button>
                )}
                {job.status === 'succeeded' && !pending && !failed && (
                  <Button variant="outline" size="icon-sm" onClick={() => upload(job)} disabled={busy === job.job_id} title={t.immichUpload}><CloudUpload size={15} /></Button>
                )}
                {failed && (
                  <Button variant="outline" size="icon-sm" onClick={() => retry(job)} disabled={busy === job.job_id} title={t.immichRetry}><RotateCcw size={15} /></Button>
                )}
                <Button variant="outline" size="icon-sm" className="text-destructive hover:text-destructive" onClick={() => remove(job.job_id)} title={t.deleteJob}><Trash2 size={15} /></Button>
              </div>
              <ImmichUploadStatus job={job} t={t} />
            </Card>
          )
        })}
        {jobs.length === 0 && (
          <Empty className="border-0 py-6">
            <EmptyHeader>
              <EmptyTitle>{t.noTask}</EmptyTitle>
            </EmptyHeader>
          </Empty>
        )}
      </div>
      {paged.totalPages > 1 && (
        <div className="mt-3 flex flex-wrap items-center justify-end gap-2 text-xs text-muted-foreground">
          <Button variant="outline" size="sm" disabled={paged.page <= 1} onClick={() => goToPage(paged.page - 1)}>
            <ChevronLeft size={14} />{t.prevPage}
          </Button>
          <span>{t.pageIndicator.replace('{current}', String(paged.page)).replace('{total}', String(paged.totalPages))}</span>
          <Button variant="outline" size="sm" disabled={paged.page >= paged.totalPages} onClick={() => goToPage(paged.page + 1)}>
            {t.nextPage}<ChevronRight size={14} />
          </Button>
        </div>
      )}
    </Panel>
  )
}
