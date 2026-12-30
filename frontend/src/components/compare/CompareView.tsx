import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, ArrowLeftRight, Info, X } from 'lucide-react'
import { cn } from 'cn'
import { toast } from 'sonner'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Spinner } from '@/components/ui/spinner'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { api, GeneratePayload, ModelInfo } from '../../api/client'
import { messages } from '../../i18n'
import {
  closeCompare, requestReuse, setCompareActive, setCompareBaseline, setCompareMode,
  swapCompareSides, toggleCompareTarget, useCompareState,
} from '../../lib/compare/compareStore'
import { diffParams } from '../../lib/compare/diffParams'
import { compareLoadError, EMPTY_SIDE, loadCompareTargets, type SideState } from '../../lib/compare/loadSide'
import type { CompareMode, ParamSnapshot } from '../../lib/compare/types'
import ParamDiffTable from './ParamDiffTable'
import ReuseParamsMenu from './ReuseParamsMenu'
import WipeCompare from './WipeCompare'

type Dict = typeof messages['zh-CN']

interface LoadedSides {
  /** 这批数据对应的选择 key：与当前选择不一致时视为「还没加载好」，先显示骨架。 */
  key: string
  sides: SideState[]
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString()
  } catch {
    return iso
  }
}

function seedLabel(snapshot: ParamSnapshot, t: Dict): string {
  if (snapshot.resolvedSeed !== null) {
    return snapshot.seedKind === 'random'
      ? t.compareSeedResolved.replace('{n}', String(snapshot.resolvedSeed))
      : String(snapshot.resolvedSeed)
  }
  if (snapshot.seedKind === 'fixed') return String(snapshot.params.seed)
  return t.compareMissing
}

/** 加载中骨架：舞台 + 卡片 + 参数表的轮廓，避免先闪空态再变内容。 */
function CompareSkeleton({ label }: { label: string }) {
  return (
    <div className="grid min-h-0 flex-1 gap-3 overflow-y-auto lg:grid-cols-[minmax(0,1fr)_minmax(360px,0.85fr)]" aria-busy="true">
      <div className="flex min-w-0 flex-col gap-2">
        <div className="min-h-[240px] animate-pulse rounded-lg border bg-secondary/60" />
        <div className="grid gap-2 sm:grid-cols-3">
          <div className="h-24 animate-pulse rounded-lg border bg-secondary/60" />
          <div className="h-24 animate-pulse rounded-lg border bg-secondary/60" />
          <div className="h-24 animate-pulse rounded-lg border bg-secondary/60" />
        </div>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Spinner className="size-4" />{label}
        </div>
      </div>
      <div className="grid min-h-[200px] animate-pulse place-items-start rounded-lg border bg-secondary/60 p-3">
        <div className="w-full space-y-2">
          <div className="h-3 w-1/3 rounded bg-secondary-foreground/20" />
          <div className="h-3 w-2/3 rounded bg-secondary-foreground/10" />
          <div className="h-3 w-1/2 rounded bg-secondary-foreground/10" />
          <div className="h-3 w-3/5 rounded bg-secondary-foreground/10" />
        </div>
      </div>
    </div>
  )
}

/**
 * 对比视图（全屏 Dialog）：基准图 + 对比对象舞台、多图卡片、参数差异表与参数复用。
 * 选择与模式由 compareStore 持有（并同步 hash），这里只负责按 jobId 加载 JobRecord。
 * 基准默认是第一张选中图，可以切换；差异表始终比较「基准 vs 当前对比对象」。
 */
export default function CompareView({
  models, modelsError = '', onRetryModels, onGoGenerate, t,
}: {
  models: ModelInfo[]
  modelsError?: string
  onRetryModels?: () => void
  onGoGenerate?: () => void
  t: Dict
}) {
  const { open, targets, baseline, active, mode } = useCompareState()
  const [sides, setSides] = useState<LoadedSides | null>(null)
  const [attempt, setAttempt] = useState(0)
  // models 每次轮询都会换新数组，用 ref 取值避免无意义重载
  const modelsRef = useRef(models)
  modelsRef.current = models

  const selectionKey = targets.map(target => `${target.jobId}/${target.filename}`).join('|')
  // 模型列表为空时也要在列表到位后重算一次 modelKnown / notApplicable
  const modelsPending = models.length === 0

  useEffect(() => {
    if (!open) {
      setSides(null)
      return
    }
    let cancelled = false
    loadCompareTargets(targets, api.getJob, modelsRef.current)
      .then(next => { if (!cancelled) setSides({ key: selectionKey, sides: next }) })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, selectionKey, attempt, modelsPending])

  const loaded = sides?.key === selectionKey
  const loading = open && !loaded
  const list = loaded ? sides!.sides : []
  const baselineSide = list[baseline] ?? EMPTY_SIDE
  const activeSide = list[active] ?? EMPTY_SIDE
  const baselineSnap = baselineSide.snapshot
  const activeSnap = activeSide.snapshot
  const loadError = loaded ? compareLoadError(list) : undefined
  const anyMissing = loaded && list.some(side => side.missing)
  const crossSource = new Set(list.map(side => side.snapshot?.source).filter(Boolean)).size > 1

  const allSnapshots = loaded && list.length > 0 && list.every(side => side.snapshot)
    ? list.map(side => side.snapshot!)
    : null

  const handleReuse = (patch: Partial<GeneratePayload>, snapshot: ParamSnapshot) => {
    // 随机 seed 未被解析（或用户关了「使用真实 seed」）时提醒会重新随机
    if (snapshot.seedKind === 'random' && (patch.seed === undefined || Number(patch.seed) < 0)) {
      toast.info(t.compareSeedRandomReuse)
    }
    // 交给 GeneratePage 的 applyRuntimeDefaults 链路：pendingReuse + nonce
    requestReuse(patch, snapshot.modelKey, snapshot.modelVariant, snapshot.jobId)
    // 从 JobsPage 等其它 tab 发起复用时，确保生成页挂载来消费 pendingReuse 并出 toast。
    onGoGenerate?.()
  }

  const modeItems = useMemo<{ value: CompareMode; label: string }[]>(() => [
    { value: 'wipe', label: t.compareModeWipe },
    { value: 'side', label: t.compareModeSide },
    { value: 'overlay', label: t.compareModeOverlay },
  ], [t])

  const stage = useMemo(() => {
    if (targets.length < 2 || baseline === active || !baselineSnap || !activeSnap) return null
    return (
      <WipeCompare
        leftSrc={api.outputUrl(baselineSnap.jobId, baselineSnap.filename)}
        rightSrc={api.outputUrl(activeSnap.jobId, activeSnap.filename)}
        leftAlt={`${t.compareBaseline} · ${baselineSnap.prompt}`}
        rightAlt={`${t.compareActive} · ${activeSnap.prompt}`}
        mode={mode}
        handleLabel={t.compareWipeHandle}
        className={mode === 'side' ? undefined : 'h-[40vh]'}
      />
    )
  }, [targets.length, baseline, active, baselineSnap, activeSnap, mode, t])

  const cards = loaded ? targets.map((target, index) => {
    const side = list[index] ?? EMPTY_SIDE
    const snapshot = side.snapshot
    const isBase = index === baseline
    const isActive = index === active
    const changed = snapshot && baselineSnap && !isBase
      ? diffParams(baselineSnap, snapshot).summary.changed
      : null
    return (
      <div
        key={`${target.jobId}/${target.filename}`}
        className={cn(
          'flex min-w-0 flex-col gap-1.5 rounded-lg border p-2 text-[11px]',
          isBase && 'border-primary',
          isActive && !isBase && 'border-amber-400',
        )}
      >
        <div className="relative aspect-square overflow-hidden rounded-md border bg-secondary">
          {snapshot ? (
            <img
              className="size-full object-contain"
              src={api.outputUrl(snapshot.jobId, snapshot.filename)}
              alt={`${snapshot.prompt}`}
            />
          ) : (
            <div className="grid size-full place-items-center px-2 text-center text-muted-foreground">
              {side.error ? t.compareLoadFailed : side.missing ? t.compareNotRecorded : '—'}
            </div>
          )}
          {isBase && (
            <span className="absolute left-1 top-1 rounded bg-primary px-1.5 py-0.5 text-[10px] text-primary-foreground">
              {t.compareBaseline}
            </span>
          )}
          {isActive && !isBase && (
            <span className="absolute left-1 top-1 rounded bg-amber-500 px-1.5 py-0.5 text-[10px] text-white">
              {t.compareActive}
            </span>
          )}
        </div>
        {snapshot ? (
          <>
            <p className="truncate font-medium" title={snapshot.modelLabel}>
              {snapshot.modelLabel}
              {!snapshot.modelKnown && (
                <span className="ml-1 font-normal text-muted-foreground">· {t.compareModelUnknown}</span>
              )}
            </p>
            <p className="text-muted-foreground">
              {snapshot.size.width}×{snapshot.size.height} · seed {seedLabel(snapshot, t)}
            </p>
            <p className="text-muted-foreground">{formatTime(snapshot.createdAt)}</p>
            {changed !== null && (
              <p className="text-muted-foreground">{t.compareDiffVsBaseline.replace('{n}', String(changed))}</p>
            )}
          </>
        ) : (
          <p className="break-words text-muted-foreground">
            {side.error ? t.compareLoadFailed : side.missing ? t.compareNotRecorded : '—'}
          </p>
        )}
        <div className="flex flex-wrap gap-1">
          {!isBase && (
            <Button size="xs" variant="outline" className="h-6 px-1.5 text-[10px]" onClick={() => setCompareBaseline(index)}>
              {t.compareSetBaseline}
            </Button>
          )}
          {!isBase && !isActive && (
            <Button size="xs" variant="outline" className="h-6 px-1.5 text-[10px]" onClick={() => setCompareActive(index)}>
              {t.compareCompareWith}
            </Button>
          )}
          <Button
            size="xs"
            variant="ghost"
            className="h-6 px-1.5 text-[10px] text-muted-foreground"
            onClick={() => toggleCompareTarget(target)}
          >
            {t.compareRemove}
          </Button>
        </div>
      </div>
    )
  }) : []

  return (
    <Dialog open={open} onOpenChange={next => { if (!next) closeCompare() }}>
      <DialogContent
        className="flex h-[92vh] w-[min(1180px,calc(100%-1.5rem))] flex-col gap-3 overflow-hidden p-4 sm:max-w-[1180px]"
        showCloseButton={false}
      >
        <DialogHeader className="flex-row flex-wrap items-center gap-2 sm:gap-3">
          <div className="min-w-0">
            <DialogTitle className="text-base">{t.compareTitle}</DialogTitle>
            <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
              {t.compareEffective} · {t.compareEffectiveHint}
            </p>
          </div>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <ToggleGroup
              type="single"
              value={mode}
              onValueChange={value => { if (value) setCompareMode(value as CompareMode) }}
              size="sm"
              variant="outline"
            >
              {modeItems.map(item => (
                <ToggleGroupItem key={item.value} value={item.value} className="px-2 text-xs">{item.label}</ToggleGroupItem>
              ))}
            </ToggleGroup>
            <Button size="sm" variant="outline" className="h-8 gap-1.5 px-2 text-xs" onClick={swapCompareSides} title={t.compareSwap}>
              <ArrowLeftRight size={14} />{t.compareSwap}
            </Button>
            <Button size="sm" variant="ghost" className="size-8 p-0" onClick={closeCompare} aria-label={t.compareClose} title={t.compareClose}>
              <X size={16} />
            </Button>
          </div>
        </DialogHeader>

        {modelsError && (
          <Alert className="py-2 text-xs">
            <Info />
            <AlertDescription className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="min-w-0">{t.compareModelListMissing}</span>
              {onRetryModels && (
                <Button size="xs" variant="outline" className="ml-auto" onClick={onRetryModels}>{t.retry}</Button>
              )}
            </AlertDescription>
          </Alert>
        )}
        {anyMissing && (
          <Alert className="py-2 text-xs">
            <AlertTriangle />
            <AlertDescription>{t.compareTargetMissing}</AlertDescription>
          </Alert>
        )}
        {crossSource && (
          <Alert className="py-2 text-xs">
            <AlertTriangle />
            <AlertDescription>{t.compareSourceRemote}</AlertDescription>
          </Alert>
        )}

        {loading ? (
          <CompareSkeleton label={t.compareLoading} />
        ) : loadError ? (
          <div className="grid flex-1 place-items-center gap-2 rounded-lg border border-destructive/40 p-4 text-center text-xs text-muted-foreground">
            <p className="font-semibold text-destructive">{t.compareLoadFailed}</p>
            <code className="max-w-full break-all font-mono text-[10px] text-muted-foreground">{loadError}</code>
            <Button size="sm" variant="outline" className="mt-1" onClick={() => { setSides(null); setAttempt(value => value + 1) }}>{t.retry}</Button>
          </div>
        ) : (
          <div className="-m-1 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-1">
            <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
              <div className="flex min-w-0 flex-col gap-2">
                {stage ?? (
                  <div className="grid min-h-[200px] place-items-center rounded-lg border border-dashed px-3 text-center text-xs text-muted-foreground">
                    {t.compareNeedTwo}
                  </div>
                )}
              </div>
              <div className="flex min-w-0 flex-col gap-2">
                <div className="grid gap-2 [grid-template-columns:repeat(auto-fill,minmax(140px,1fr))]">
                  {cards}
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  {baselineSnap && (
                    <ReuseParamsMenu snapshot={baselineSnap} t={t} onReuse={patch => handleReuse(patch, baselineSnap)} />
                  )}
                  {activeSnap && (
                    <ReuseParamsMenu snapshot={activeSnap} t={t} onReuse={patch => handleReuse(patch, activeSnap)} />
                  )}
                </div>
              </div>
            </div>
            <div className="min-w-0">
              {allSnapshots && allSnapshots.length >= 2
                ? <ParamDiffTable snapshots={allSnapshots} baseline={baseline} t={t} />
                : (
                  <div className="grid place-items-center rounded-lg border border-dashed px-3 py-6 text-center text-xs text-muted-foreground">
                    {anyMissing ? t.compareTargetMissing : t.compareNeedTwo}
                  </div>
                )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
