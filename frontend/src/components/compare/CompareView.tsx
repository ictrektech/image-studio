import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, ArrowLeftRight, Info, X } from 'lucide-react'
import { toast } from 'sonner'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Spinner } from '@/components/ui/spinner'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { api, GeneratePayload, ModelInfo } from '../../api/client'
import { messages } from '../../i18n'
import {
  closeCompare, requestReuse, setCompareMode, swapCompareSides, useCompareState,
} from '../../lib/compare/compareStore'
import { diffParams } from '../../lib/compare/diffParams'
import { EMPTY_SIDE, loadCompareSides, type SideState } from '../../lib/compare/loadSide'
import type { CompareMode, ParamSnapshot } from '../../lib/compare/types'
import ParamDiffTable from './ParamDiffTable'
import ReuseParamsMenu from './ReuseParamsMenu'
import WipeCompare from './WipeCompare'

type Dict = typeof messages['zh-CN']

interface LoadedSides {
  /** 这批数据对应的 pairKey：与当前选择不一致时视为「还没加载好」，先显示骨架。 */
  key: string
  left: SideState
  right: SideState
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

/** 加载中骨架：2 张卡片 + 参数表的轮廓，避免先闪「请选择两张图片」再变内容。 */
function CompareSkeleton({ label }: { label: string }) {
  return (
    <div className="grid min-h-0 flex-1 gap-3 overflow-y-auto lg:grid-cols-[minmax(0,1fr)_minmax(360px,0.85fr)]" aria-busy="true">
      <div className="flex min-w-0 flex-col gap-2">
        <div className="min-h-[240px] animate-pulse rounded-lg border bg-secondary/60" />
        <div className="grid gap-2 sm:grid-cols-2">
          <div className="h-16 animate-pulse rounded-lg border bg-secondary/60" />
          <div className="h-16 animate-pulse rounded-lg border bg-secondary/60" />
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
 * 对比视图（全屏 Dialog）：舞台 + 模式切换 + 参数并排差异表 + 参数复用。
 * 选择与模式由 compareStore 持有（并同步 hash），这里只负责按 jobId 加载 JobRecord。
 *
 * 状态口径（P0 收尾）：loading / error / missing 三者互不冒充——
 * 首帧不渲染空态文案，接口失败给错误态 + 重试，只有任务真的不存在才是「未记录」。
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
  const { open, pair, mode } = useCompareState()
  const [sides, setSides] = useState<LoadedSides | null>(null)
  const [attempt, setAttempt] = useState(0)
  // models 每次轮询都会换新数组，用 ref 取值避免无意义重载
  const modelsRef = useRef(models)
  modelsRef.current = models

  const pairKey = `${pair.left?.jobId || ''}/${pair.left?.filename || ''}|${pair.right?.jobId || ''}/${pair.right?.filename || ''}`
  // 模型列表为空时也要在列表到位后重算一次 modelKnown / notApplicable
  const modelsPending = models.length === 0

  useEffect(() => {
    if (!open) {
      setSides(null)
      return
    }
    let cancelled = false
    loadCompareSides(pair, api.getJob, modelsRef.current)
      .then(next => { if (!cancelled) setSides({ key: pairKey, ...next }) })
    return () => { cancelled = true }
  }, [open, pairKey, attempt, modelsPending])

  const loaded = sides?.key === pairKey
  const loading = open && !loaded
  const left = loaded ? sides!.left : EMPTY_SIDE
  const right = loaded ? sides!.right : EMPTY_SIDE
  const loadErrors = loaded ? [left.error, right.error].filter((value): value is string => Boolean(value)) : []

  const both = left.snapshot && right.snapshot ? diffParams(left.snapshot, right.snapshot) : null
  const anyMissing = loaded && (left.missing || right.missing)
  const crossSource = Boolean(left.snapshot && right.snapshot && left.snapshot.source !== right.snapshot.source)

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
    if (!left.snapshot || !right.snapshot) return null
    return (
      <WipeCompare
        leftSrc={api.outputUrl(left.snapshot.jobId, left.snapshot.filename)}
        rightSrc={api.outputUrl(right.snapshot.jobId, right.snapshot.filename)}
        leftAlt={`${t.compareLeft} · ${left.snapshot.prompt}`}
        rightAlt={`${t.compareRight} · ${right.snapshot.prompt}`}
        mode={mode}
        handleLabel={t.compareWipeHandle}
        className={mode === 'side' ? undefined : 'h-[52vh]'}
      />
    )
  }, [left.snapshot, right.snapshot, mode, t])

  const sideCard = (side: SideState, label: string) => (
    <div className="min-w-0 rounded-lg border px-2.5 py-2 text-[11px]">
      <p className="font-bold text-muted-foreground">{label}</p>
      {side.snapshot ? (
        <>
          <p className="mt-1 truncate" title={side.snapshot.modelLabel}>
            {side.snapshot.modelLabel}
            {!side.snapshot.modelKnown && (
              <span className="ml-1 font-normal text-muted-foreground">· {t.compareModelUnknown}</span>
            )}
          </p>
          <p className="text-muted-foreground">
            {side.snapshot.size.width}×{side.snapshot.size.height} · seed {seedLabel(side.snapshot, t)}
          </p>
          <p className="text-muted-foreground">{formatTime(side.snapshot.createdAt)}</p>
          <code className="mt-0.5 block truncate font-mono text-[10px] text-muted-foreground">{side.snapshot.jobId}</code>
        </>
      ) : (
        <p className="mt-1 break-words text-muted-foreground">
          {side.error ? t.compareLoadFailed : side.missing ? t.compareNotRecorded : '—'}
        </p>
      )}
    </div>
  )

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
            <Button size="sm" variant="outline" className="h-8 gap-1.5 px-2 text-xs" onClick={swapCompareSides}>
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
        ) : loadErrors.length > 0 && !both ? (
          <div className="grid flex-1 place-items-center gap-2 rounded-lg border border-destructive/40 p-4 text-center text-xs text-muted-foreground">
            <p className="font-semibold text-destructive">{t.compareLoadFailed}</p>
            <code className="max-w-full break-all font-mono text-[10px] text-muted-foreground">{loadErrors[0]}</code>
            <Button size="sm" variant="outline" className="mt-1" onClick={() => { setSides(null); setAttempt(value => value + 1) }}>{t.retry}</Button>
          </div>
        ) : (
          <div className="grid min-h-0 flex-1 gap-3 overflow-y-auto lg:grid-cols-[minmax(0,1fr)_minmax(360px,0.85fr)]">
            <div className="flex min-w-0 flex-col gap-2">
              {stage ?? (
                <div className="grid min-h-[240px] place-items-center rounded-lg border border-dashed px-3 text-center text-xs text-muted-foreground">
                  {t.compareNeedTwo}
                </div>
              )}
              <div className="grid gap-2 sm:grid-cols-2">
                {sideCard(left, t.compareLeft)}
                {sideCard(right, t.compareRight)}
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                {left.snapshot && <ReuseParamsMenu snapshot={left.snapshot} t={t} onReuse={patch => handleReuse(patch, left.snapshot!)} />}
                {right.snapshot && <ReuseParamsMenu snapshot={right.snapshot} t={t} onReuse={patch => handleReuse(patch, right.snapshot!)} />}
              </div>
            </div>
            <div className="flex min-w-0 flex-col lg:min-h-0">
              {both
                ? <ParamDiffTable rows={both.rows} summary={both.summary} t={t} />
                : (
                  <div className="grid flex-1 place-items-center rounded-lg border border-dashed px-3 py-6 text-center text-xs text-muted-foreground">
                    {t.compareNeedTwo}
                  </div>
                )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
