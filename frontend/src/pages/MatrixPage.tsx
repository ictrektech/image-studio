import { useEffect, useMemo, useRef, useState } from 'react'
import { Bookmark, ChevronDown, Download, GitCompareArrows, Plus, SquareCheck, X } from 'lucide-react'
import { cn } from 'cn'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { Textarea } from '@/components/ui/textarea'
import { Panel, PanelTitle } from '@/components/app/panel'
import { ModeSwitch } from '@/components/app/mode-switch'
import { toast } from 'sonner'
import { StatusBadge } from '@/components/app/status-badge'
import { api, type GeneratePayload, type JobRecord, type ModelInfo } from '../api/client'
import { messages } from '../i18n'
import { MAX_COMPARE_TARGETS, openCompareWithTargets } from '../lib/compare/compareStore'
import type { CompareTarget } from '../lib/compare/types'
import {
  buildPromptEditorState, clearMatrixPromptDraft, isCfgUnsupportedModel, isCfgValue, isSeedValue, isStepsValue,
  loadMatrixPromptDraft, MATRIX_MAX_COMBOS, MATRIX_MAX_PROMPT_ROWS,
  matrixCombos, matrixComboCount, matrixImageOutput, matrixModelLabel as modelLabel, matrixTemplatePayload,
  parseValueTokens, resolveCellSeed, resolveNegativeTexts, sameAxes, saveMatrixPromptDraft,
  type MatrixAxes, type MatrixGroup, type MatrixPromptEditorState, type MatrixPromptPair,
} from '../lib/matrix/matrix'
import { analyzeMatrixRun, isJobCancelled, type MatrixRunAction } from '../lib/matrix/runControl'
import { buildMatrixExportPlan } from '../lib/matrix/exportPlan'
import MatrixExportDialog from '../components/matrix/MatrixExportDialog'

type Dict = typeof messages['zh-CN']

export interface MatrixModelOption {
  /** `<model_key>::<model_variant>` */
  ref: string
  label: string
}

const STEP_PRESETS = [4, 8, 12, 20, 30]
const CFG_PRESETS = [1, 2, 3.5, 5, 7]
const DEFAULT_SIZE = 512
const MIN_SIZE = 256
const MAX_SIZE = 2048

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString()
  } catch {
    return iso
  }
}

/** 负向提示词选择器：正向提示词右侧，多选负向提示词，含“无负向”。 */
function NegativePicker({ negatives, selected, onChange, t }: {
  negatives: string[]
  selected: number[]
  onChange: (next: number[]) => void
  t: Dict
}) {
  const [open, setOpen] = useState(false)
  const available = negatives
    .map((text, index) => ({ index, text: text.trim() }))
    .filter(item => Boolean(item.text))
  const picked = selected.filter(index => index >= 0 && Boolean(negatives[index]?.trim()))
  const includesNone = selected.includes(-1)
    || selected.some(index => index >= 0 && !negatives[index]?.trim())
    || picked.length === 0
  const optionCount = picked.length + (includesNone ? 1 : 0)
  const summary = picked.length === 0
    ? t.matrixNegativeNone
    : picked.length === 1
      ? (includesNone
        ? `${t.matrixNegativeNone} + ${negatives[picked[0]].trim()}`
        : negatives[picked[0]].trim())
      : t.matrixNegativesCount.replace('{n}', String(optionCount))

  /** 规范化当前选择：空白负向项并到 -1，去掉重复，至少保留一项。 */
  const canonicalSelection = (): number[] => {
    const next: number[] = []
    for (const item of selected) {
      const value = item < 0 || !negatives[item]?.trim() ? -1 : item
      if (!next.includes(value)) next.push(value)
    }
    return next.length ? next : [-1]
  }
  const toggleNegative = (index: number, checked: boolean) => {
    const base = canonicalSelection()
    const next = checked ? [...new Set([...base, index])] : base.filter(item => item !== index)
    onChange(next.length ? next : [-1])
  }
  const toggleNone = (checked: boolean) => {
    const base = canonicalSelection()
    const next = checked ? [...new Set([...base, -1])] : base.filter(item => item !== -1)
    onChange(next.length ? next : [-1])
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          className="h-auto min-h-[52px] w-[104px] shrink-0 flex-col items-start justify-center gap-0.5 rounded-md px-2 py-1 text-left text-[11px] font-normal"
          aria-label={t.negativePrompt}
          title={t.negativePrompt}
        >
          <span className="text-[10px] leading-none text-muted-foreground">{t.negativePrompt}</span>
          <span className={cn(
            'flex w-full items-center justify-between gap-1 leading-tight',
            picked.length === 0 && 'text-muted-foreground',
          )}>
            <span className="min-w-0 flex-1 truncate">{summary}</span>
            <ChevronDown size={12} className="shrink-0 text-muted-foreground" />
          </span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[min(300px,calc(100vw-2rem))] p-2">
        <div className="-m-1 grid max-h-64 gap-1 overflow-y-auto p-1">
          <label className="flex items-start gap-2 rounded px-1 py-1 text-xs hover:bg-secondary">
            <Checkbox
              checked={includesNone}
              onCheckedChange={checked => toggleNone(checked === true)}
            />
            <span>{t.matrixNegativeNone}</span>
          </label>
          {available.map(item => (
            <label key={item.index} className="flex items-start gap-2 rounded px-1 py-1 text-xs hover:bg-secondary">
              <Checkbox
                checked={picked.includes(item.index)}
                onCheckedChange={checked => toggleNegative(item.index, checked === true)}
              />
              <span className="line-clamp-2 break-words">{item.text}</span>
            </label>
          ))}
          {available.length === 0 && (
            <span className="px-1 py-2 text-xs text-muted-foreground">{t.matrixNoNegatives}</span>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}

function ToggleList({ options, selected, onChange, placeholder, t }: {
  options: { value: string; label: string }[]
  selected: string[]
  onChange: (next: string[]) => void
  placeholder: string
  t: Dict
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const needle = query.trim().toLowerCase()
  const filtered = needle
    ? options.filter(option => option.label.toLowerCase().includes(needle) || option.value.toLowerCase().includes(needle))
    : options
  const toggle = (value: string, checked: boolean) => {
    onChange(checked ? [...selected, value] : selected.filter(item => item !== value))
  }
  const selectedLabels = options.filter(option => selected.includes(option.value)).map(option => option.label)
  return (
    <Popover open={open} onOpenChange={next => { setOpen(next); if (!next) setQuery('') }}>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" className="h-8 w-full min-w-0 justify-between gap-2 px-2 text-xs font-normal">
          <span className={cn('min-w-0 flex-1 truncate text-left', !selected.length && 'text-muted-foreground')}>
            {selected.length
              ? `${t.matrixSelectedCount.replace('{n}', String(selected.length))}：${selectedLabels.join('、')}`
              : placeholder}
          </span>
          <ChevronDown size={13} className="shrink-0 text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[min(320px,calc(100vw-2rem))] p-2">
        <Input
          autoFocus
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder={t.matrixSearchPlaceholder}
          className="mb-2 h-8 text-xs"
        />
        <div className="-m-1 grid max-h-64 gap-1.5 overflow-y-auto p-1">
          {filtered.length === 0 && <span className="px-1 py-2 text-xs text-muted-foreground">{t.matrixNoMatch}</span>}
          {filtered.map(option => (
            <label key={option.value} className="flex items-center gap-2 rounded px-1 py-0.5 text-xs hover:bg-secondary">
              <Checkbox
                checked={selected.includes(option.value)}
                onCheckedChange={checked => toggle(option.value, checked === true)}
              />
              <span className="break-all">{option.label}</span>
            </label>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  )
}

/** 多值数值输入：标签展示已选值，输入后回车或逗号添加，可点预设快速增删。 */
function NumberChips({ values, onChange, presets, placeholder, validate, t }: {
  values: number[]
  onChange: (next: number[]) => void
  presets?: number[]
  placeholder: string
  validate: (value: number) => boolean
  t: Dict
}) {
  const [draft, setDraft] = useState('')
  const [invalid, setInvalid] = useState(false)

  const commit = (raw: string) => {
    const parsed = parseValueTokens(raw, validate)
    if (parsed === null) {
      setInvalid(true)
      return
    }
    if (!parsed.length) {
      setDraft('')
      setInvalid(false)
      return
    }
    const next = [...values]
    for (const value of parsed) if (!next.includes(value)) next.push(value)
    onChange(next)
    setDraft('')
    setInvalid(false)
  }

  const togglePreset = (value: number) => {
    onChange(values.includes(value) ? values.filter(item => item !== value) : [...values, value])
  }

  return (
    <div className="grid min-w-0 gap-1.5">
      <div className={cn(
        'flex min-h-8 min-w-0 flex-wrap items-center gap-1 rounded-md border bg-input/30 px-2 py-1',
        invalid && 'border-destructive',
      )}>
        {values.map(value => (
          <span key={value} className="inline-flex items-center gap-1 rounded bg-secondary px-1.5 py-0.5 text-xs">
            {value}
            <button
              type="button"
              className="text-muted-foreground hover:text-foreground"
              onClick={() => onChange(values.filter(item => item !== value))}
              aria-label={`remove ${value}`}
            >×</button>
          </span>
        ))}
        <input
          className="min-w-[70px] flex-1 border-0 bg-transparent text-xs outline-none"
          value={draft}
          placeholder={placeholder}
          onChange={e => { setDraft(e.target.value); setInvalid(false) }}
          onKeyDown={e => {
            if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
              e.preventDefault()
              commit(draft)
            }
          }}
          onBlur={() => commit(draft)}
        />
      </div>
      {presets && presets.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {presets.map(value => (
            <button
              key={value}
              type="button"
              className={cn(
                'rounded-full border px-2 py-0.5 text-xs',
                values.includes(value)
                  ? 'border-primary bg-primary text-primary-foreground'
                  : 'border-border text-muted-foreground hover:border-primary',
              )}
              onClick={() => togglePreset(value)}
            >{value}</button>
          ))}
        </div>
      )}
      {invalid && <span className="text-xs text-destructive">{t.matrixInvalidValue}</span>}
    </div>
  )
}

export default function MatrixPage({ models, samplerOptions, payload, t, busy, progress, cancelling, jobsLoaded, groups, activeGroupId, onSelectGroup, onSubmit, onRunIndices, onCancelQueued, onBack, jobs, allModels }: {
  models: MatrixModelOption[]
  samplerOptions: string[]
  payload: GeneratePayload
  t: Dict
  busy: boolean
  progress: { done: number; total: number } | null
  cancelling: boolean
  jobsLoaded: boolean
  groups: MatrixGroup[]
  activeGroupId: string
  onSelectGroup: (id: string) => void
  onSubmit: (base: GeneratePayload, axes: MatrixAxes) => Promise<void>
  onRunIndices: (groupId: string, indices: number[]) => Promise<void>
  onCancelQueued: (groupId: string) => Promise<void>
  onBack: () => void
  jobs: JobRecord[]
  allModels: ModelInfo[]
}) {
  const activeGroup = groups.find(item => item.id === activeGroupId) || groups[0]
  const [seeds, setSeeds] = useState<number[]>([])
  const [selectedModels, setSelectedModels] = useState<string[]>([])
  const [selectedSamplers, setSelectedSamplers] = useState<string[]>([])
  const [steps, setSteps] = useState<number[]>([])
  const [cfgs, setCfgs] = useState<number[]>([])
  const [width, setWidth] = useState(DEFAULT_SIZE)
  const [height, setHeight] = useState(DEFAULT_SIZE)
  const [prompts, setPrompts] = useState<string[]>([''])
  const [negatives, setNegatives] = useState<string[]>([''])
  const [negSelections, setNegSelections] = useState<number[][]>([[0]])
  const [negOpen, setNegOpen] = useState(false)
  const [error, setError] = useState('')
  const [selecting, setSelecting] = useState(false)
  const [selected, setSelected] = useState<{ target: CompareTarget; template: Partial<GeneratePayload> }[]>([])
  const [templateOpen, setTemplateOpen] = useState(false)
  const [templateName, setTemplateName] = useState('')
  const [templateSaving, setTemplateSaving] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  const [confirmRunAction, setConfirmRunAction] = useState<MatrixRunAction | null>(null)
  const hydratedEditorRef = useRef<{
    scopeId: string
    prompts: string[]
    negatives: string[]
    selections: number[][]
  } | null>(null)
  const hydratingRef = useRef(false)

  const selectedCount = selected.length
  const isSelected = (jobId: string, filename: string) => selected.some(
    item => item.target.jobId === jobId && item.target.filename === filename,
  )
  const toggleSelected = (selection: { target: CompareTarget; template: Partial<GeneratePayload> }) => {
    setSelected(previous => {
      if (previous.some(item => item.target.jobId === selection.target.jobId
        && item.target.filename === selection.target.filename)) {
        return previous.filter(item => item.target.jobId !== selection.target.jobId
          || item.target.filename !== selection.target.filename)
      }
      return previous.length >= MAX_COMPARE_TARGETS ? previous : [...previous, selection]
    })
  }
  const toggleSelecting = () => {
    if (selecting) setSelected([])
    setSelecting(previous => !previous)
  }
  const compareSelected = () => {
    if (selectedCount < 2) return
    openCompareWithTargets(selected.map(item => item.target))
    setSelected([])
    setSelecting(false)
  }
  const openTemplateDialog = () => {
    if (selectedCount !== 1) return
    setTemplateName('')
    setTemplateOpen(true)
  }
  const saveTemplate = async () => {
    const name = templateName.trim()
    if (!name || selectedCount !== 1 || templateSaving) return
    setTemplateSaving(true)
    try {
      await api.saveTemplate(name, selected[0].template)
      if (typeof window !== 'undefined') window.dispatchEvent(new Event('image-studio:templates-updated'))
      toast.success(t.matrixTemplateSaved)
      setTemplateOpen(false)
      setTemplateName('')
    } catch {
      toast.error(t.matrixTemplateSaveFailed)
    } finally {
      setTemplateSaving(false)
    }
  }

  // 进入页面或切换分组时，用该分组参数回填；提示词列表优先恢复未提交的草稿。
  useEffect(() => {
    const storage = typeof window === 'undefined' ? null : window.localStorage
    const scopeId = activeGroup?.id || ''
    let editor: MatrixPromptEditorState
    if (activeGroup) {
      setSeeds(activeGroup.axes.seeds)
      setSelectedModels(activeGroup.axes.models)
      setSelectedSamplers(activeGroup.axes.samplers)
      setSteps(activeGroup.axes.steps)
      setCfgs(activeGroup.axes.cfgs)
      setWidth(activeGroup.width || DEFAULT_SIZE)
      setHeight(activeGroup.height || DEFAULT_SIZE)
      editor = buildPromptEditorState(
        activeGroup.axes.promptPairs,
        activeGroup.prompt || payload.prompt,
        activeGroup.prompt ? activeGroup.negative_prompt : payload.negative_prompt,
      )
    } else {
      setSeeds([payload.seed])
      setSelectedModels([`${payload.model_key}::${payload.model_variant}`])
      setSelectedSamplers([payload.sampler])
      setSteps([payload.steps])
      setCfgs([payload.cfg_scale])
      setWidth(DEFAULT_SIZE)
      setHeight(DEFAULT_SIZE)
      editor = buildPromptEditorState([], payload.prompt, payload.negative_prompt)
    }
    const draft = loadMatrixPromptDraft(storage, scopeId)
    if (!draft) clearMatrixPromptDraft(storage)
    const next = draft ?? editor
    hydratedEditorRef.current = {
      scopeId,
      prompts: next.prompts,
      negatives: next.negatives,
      selections: next.selections,
    }
    hydratingRef.current = true
    setPrompts(next.prompts)
    setNegatives(next.negatives)
    setNegSelections(next.selections)
    setNegOpen(false)
    setError('')
    setSelecting(false)
    setSelected([])
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeGroup?.id])

  // 用户改动提示词列表后保存草稿；刷新或再次进入矩阵页时恢复，提交后按新分组覆盖。
  useEffect(() => {
    if (hydratingRef.current) {
      hydratingRef.current = false
      return
    }
    if (typeof window === 'undefined') return
    const scopeId = activeGroup?.id || ''
    const hydrated = hydratedEditorRef.current
    if (!hydrated || hydrated.scopeId !== scopeId) return
    if (prompts === hydrated.prompts && negatives === hydrated.negatives && negSelections === hydrated.selections) return
    saveMatrixPromptDraft(window.localStorage, scopeId, { prompts, negatives, selections: negSelections })
  }, [prompts, negatives, negSelections, activeGroup?.id])

  const promptPairs = useMemo<MatrixPromptPair[]>(() => {
    const pairs: MatrixPromptPair[] = []
    prompts.forEach((rawPrompt, index) => {
      const prompt = rawPrompt.trim()
      if (!prompt) return
      for (const negativePrompt of resolveNegativeTexts(negSelections[index] ?? [0], negatives)) {
        pairs.push({ prompt, negative_prompt: negativePrompt })
      }
    })
    return pairs
  }, [prompts, negSelections, negatives])
  const axes = useMemo<MatrixAxes>(() => ({
    promptPairs,
    models: selectedModels,
    samplers: selectedSamplers,
    steps,
    cfgs,
    seeds,
  }), [promptPairs, selectedModels, selectedSamplers, steps, cfgs, seeds])

  const promptLimitReached = prompts.length >= MATRIX_MAX_PROMPT_ROWS
  const negativeLimitReached = negatives.length >= MATRIX_MAX_PROMPT_ROWS
  const addPrompt = () => {
    if (prompts.length >= MATRIX_MAX_PROMPT_ROWS) return
    setPrompts(prev => [...prev, ''])
    setNegSelections(prev => [...prev, prev.length ? [...prev[prev.length - 1]] : [0]])
  }
  const removePrompt = (index: number) => {
    setPrompts(prev => prev.filter((_, i) => i !== index))
    setNegSelections(prev => prev.filter((_, i) => i !== index))
  }
  const addNegative = () => {
    if (negatives.length >= MATRIX_MAX_PROMPT_ROWS) return
    setNegatives(prev => [...prev, ''])
  }
  const removeNegative = (index: number) => {
    setNegatives(prev => prev.filter((_, i) => i !== index))
    setNegSelections(prev => prev.map(selection => {
      const next = selection
        .filter(item => item !== index)
        .map(item => (item > index ? item - 1 : item))
      return next.length ? [...new Set(next)] : [-1]
    }))
  }
  const negativeCount = negatives.filter(item => item.trim()).length
  const hasMultiplePrompts = new Set(promptPairs.map(pair => pair.prompt)).size > 1
  const hasMultipleNegatives = new Set(promptPairs.map(pair => pair.negative_prompt)).size > 1

  const count = matrixComboCount(axes)
  const overLimit = count > MATRIX_MAX_COMBOS
  const combos = useMemo(() => (count > 0 && !overLimit ? matrixCombos(axes) : []), [axes, count, overLimit])
  const sizeValid = Number.isInteger(width) && Number.isInteger(height)
    && width >= MIN_SIZE && width <= MAX_SIZE && height >= MIN_SIZE && height <= MAX_SIZE
  const validation = seeds.length === 0
    ? t.matrixSeedInvalid
    : promptPairs.length === 0
      ? t.matrixPromptRequired
      : !sizeValid
        ? t.matrixSizeInvalid
        : count === 0
          ? t.matrixEmpty
          : overLimit
            ? t.matrixLimit.replace('{n}', String(count)).replace('{max}', String(MATRIX_MAX_COMBOS))
            : ''

  const cfgUnsupportedRefs = new Set(selectedModels.filter(ref => isCfgUnsupportedModel(allModels, ref)))
  const cfgUnsupportedNames = [...new Set(selectedModels
    .filter(ref => cfgUnsupportedRefs.has(ref))
    .map(ref => {
      const [key, variant = ''] = ref.split('::')
      return modelLabel(allModels, key, variant)
    }))]

  const shownWidth = width
  const shownHeight = height

  const groupMatches = Boolean(activeGroup) && sameAxes(activeGroup!.axes, axes)
    && width === (activeGroup!.width || DEFAULT_SIZE)
    && height === (activeGroup!.height || DEFAULT_SIZE)
  const jobsById = useMemo(() => new Map(jobs.map(job => [job.job_id, job])), [jobs])
  const exportPlan = useMemo(() => buildMatrixExportPlan({
    group: activeGroup,
    groupMatches,
    jobsById,
    models: allModels,
    text: {
      randomSeed: t.matrixRandomSeed,
      cfgDefault: t.matrixCfgDefault,
      submitFailed: t.matrixSubmitFailed,
      missingJob: t.matrixMissingJob,
      generationFailed: t.generationFailed,
      noImage: t.matrixExportNoImage,
      running: t.matrixExportRunning,
      cancelled: t.matrixStateCancelled,
    },
  }), [activeGroup, groupMatches, jobsById, allModels, t])
  const exportBlockedText = exportPlan.blocker === 'stale'
    ? t.matrixExportBlockedStale
    : exportPlan.blocker === 'running'
      ? t.matrixExportBlockedRunning
      : exportPlan.blocker === 'empty'
        ? t.matrixExportBlockedEmpty
        : ''

  const runAnalysis = useMemo(
    () => analyzeMatrixRun(activeGroup, jobsById, jobsLoaded),
    [activeGroup, jobsById, jobsLoaded],
  )
  const runBusy = busy || cancelling
  const cancelQueuedEnabled = !cancelling && (busy || runAnalysis.targets['cancel-queued'].length > 0)
  const runSummaryText = useMemo(() => {
    if (!activeGroup) return ''
    const counts = runAnalysis.counts
    const total = Object.values(counts).reduce((sum, value) => sum + value, 0)
    const parts: string[] = []
    const pushPart = (label: string, value: number) => { if (value > 0) parts.push(`${label} ${value}`) }
    pushPart(t.matrixLabelSucceeded, counts.succeeded)
    pushPart(t.matrixLabelFailed, counts.failed + counts['submit-failed'])
    pushPart(t.matrixStateCancelled, counts.cancelled)
    pushPart(t.matrixLabelQueued, counts.queued)
    pushPart(t.matrixLabelRunning, counts.running)
    pushPart(t.matrixStateUnsubmitted, counts.unsubmitted)
    return [t.matrixRunTotal.replace('{n}', String(total)), ...parts].join(' · ')
  }, [activeGroup, runAnalysis, t])

  const runActionDialogContent = (() => {
    if (confirmRunAction === 'resume') {
      return {
        title: t.matrixConfirmResumeTitle,
        body: t.matrixConfirmResumeBody.replace('{n}', String(runAnalysis.targets.resume.length)),
        confirmLabel: t.matrixResume,
      }
    }
    if (confirmRunAction === 'retry-failed') {
      return {
        title: t.matrixConfirmRetryTitle,
        body: t.matrixConfirmRetryBody.replace('{n}', String(runAnalysis.targets['retry-failed'].length)),
        confirmLabel: t.matrixRetryFailed,
      }
    }
    if (confirmRunAction === 'cancel-queued') {
      return {
        title: t.matrixConfirmCancelTitle,
        body: t.matrixConfirmCancelBody
          .replace('{n}', String(runAnalysis.targets['cancel-queued'].length))
          .replace('{u}', String(runAnalysis.counts.unsubmitted))
          .replace('{r}', String(runAnalysis.counts.running)),
        confirmLabel: t.matrixCancelQueued,
      }
    }
    return null
  })()

  const executeRunAction = async (action: MatrixRunAction) => {
    if (!activeGroup) return
    setConfirmRunAction(null)
    if (action === 'cancel-queued') {
      await onCancelQueued(activeGroup.id)
    } else {
      await onRunIndices(activeGroup.id, runAnalysis.targets[action])
    }
  }

  const submit = async () => {
    if (validation) return
    setError('')
    const firstPair = promptPairs[0]
    await onSubmit({
      ...payload,
      prompt: firstPair?.prompt || '',
      negative_prompt: firstPair?.negative_prompt || '',
      width,
      height,
    }, axes)
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-2.5 md:px-3 lg:overflow-hidden">
      <div className="flex flex-wrap items-center gap-2">
        <ModeSwitch mode="matrix" t={t} onChange={mode => { if (mode === 'chat') onBack() }} />
        <PanelTitle className="text-sm">{t.matrixTitle}</PanelTitle>
        <span className="text-xs text-muted-foreground">{t.matrixCount.replace('{n}', String(count))}</span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {groups.length > 0 && (
            <Select value={activeGroup?.id || ''} onValueChange={onSelectGroup}>
              <SelectTrigger className="h-8 w-[220px] text-xs"><SelectValue /></SelectTrigger>
              <SelectContent>
                {groups.map(item => (
                  <SelectItem key={item.id} value={item.id}>
                    {formatTime(item.createdAt)} · {item.jobIds.filter(Boolean).length} {t.imageCount}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <Button size="sm" className="h-8 text-xs" disabled={Boolean(validation) || busy} onClick={submit}>
            {busy && <Spinner className="size-3.5" />}
            {t.matrixSubmit.replace('{n}', String(count))}
          </Button>
        </div>
      </div>

      <div className="flex flex-col gap-2.5 lg:min-h-0 lg:flex-1 lg:flex-row">
        {/* 左栏：Prompt + 实时网格 */}
        <div className="flex min-w-0 flex-col gap-2.5 lg:min-h-0 lg:flex-1 lg:overflow-x-hidden lg:overflow-y-auto lg:pr-0.5">
          <Panel className="min-w-0 shrink-0 p-2.5">
            <div className="mb-1 flex flex-wrap items-center gap-2">
              <PanelTitle className="text-xs">{t.matrixPrompts}</PanelTitle>
              <span className="text-xs text-muted-foreground">{t.matrixPromptEditable}</span>
              <span className="ml-auto text-xs text-muted-foreground">{shownWidth}×{shownHeight}</span>
            </div>
            <div className="-m-1 grid max-h-80 gap-1.5 overflow-y-auto p-1">
              {prompts.map((prompt, index) => (
                <div key={index} className="flex items-stretch gap-1.5">
                  <Textarea
                    value={prompt}
                    onChange={e => setPrompts(prev => prev.map((item, i) => (i === index ? e.target.value : item)))}
                    className="max-h-28 min-h-[52px] flex-1 resize-none text-xs"
                    rows={2}
                    placeholder={prompts.length > 1 ? `${t.positivePrompt} ${index + 1}` : t.positivePrompt}
                  />
                  <NegativePicker
                    negatives={negatives}
                    selected={negSelections[index] ?? [0]}
                    onChange={next => setNegSelections(prev => prev.map((item, i) => (i === index ? next : item)))}
                    t={t}
                  />
                  {prompts.length > 1 && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      className="h-auto min-h-[52px] w-7 shrink-0 text-muted-foreground"
                      onClick={() => removePrompt(index)}
                      aria-label={t.matrixRemovePrompt}
                      title={t.matrixRemovePrompt}
                    >
                      <X size={14} />
                    </Button>
                  )}
                </div>
              ))}
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 w-fit px-2 text-xs"
                disabled={promptLimitReached}
                onClick={addPrompt}
              >
                <Plus size={13} />{t.matrixAddPrompt}
              </Button>
              {promptLimitReached && (
                <span className="text-xs text-muted-foreground">
                  {t.matrixPromptLimit.replace('{n}', String(MATRIX_MAX_PROMPT_ROWS))}
                </span>
              )}
            </div>
            <div className="mt-2 rounded-md border">
              <button
                type="button"
                className="flex w-full items-center gap-2 px-2 py-1.5 text-left text-xs"
                onClick={() => setNegOpen(open => !open)}
                aria-expanded={negOpen}
              >
                <span className="font-medium text-muted-foreground">
                  {t.matrixNegativePrompts.replace('{n}', String(negativeCount))}
                </span>
                <ChevronDown size={13} className={cn('ml-auto transition-transform', negOpen && 'rotate-180')} />
              </button>
              {negOpen && (
                <div className="grid gap-1.5 border-t p-2">
                  <div className="-m-1 grid max-h-60 gap-1.5 overflow-y-auto p-1">
                    {negatives.map((negative, index) => (
                      <div key={index} className="flex items-stretch gap-1.5">
                        <Textarea
                          value={negative}
                          onChange={e => setNegatives(prev => prev.map((item, i) => (i === index ? e.target.value : item)))}
                          className="max-h-20 min-h-[44px] flex-1 resize-none text-xs"
                          rows={2}
                          placeholder={`${t.negativePrompt} ${index + 1}`}
                        />
                        {negatives.length > 1 && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            className="h-auto min-h-[44px] w-7 shrink-0 text-muted-foreground"
                            onClick={() => removeNegative(index)}
                            aria-label={t.matrixRemoveNegativePrompt}
                            title={t.matrixRemoveNegativePrompt}
                          >
                            <X size={13} />
                          </Button>
                        )}
                      </div>
                    ))}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-7 w-fit px-2 text-xs"
                      disabled={negativeLimitReached}
                      onClick={addNegative}
                    >
                      <Plus size={13} />{t.matrixAddNegativePrompt}
                    </Button>
                    {negativeLimitReached && (
                      <span className="text-xs text-muted-foreground">
                        {t.matrixNegativeLimit.replace('{n}', String(MATRIX_MAX_PROMPT_ROWS))}
                      </span>
                    )}
                  </div>
                </div>
              )}
            </div>
          </Panel>

          <Panel className="min-w-0 shrink-0 p-2.5">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <PanelTitle className="text-xs">{t.matrixGridTitle}</PanelTitle>
          <span className="text-xs text-muted-foreground">{t.matrixPreviewHint}</span>
          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-2 text-xs"
              disabled={Boolean(exportPlan.blocker)}
              title={exportBlockedText || t.matrixExport}
              onClick={() => setExportOpen(true)}
            >
              <Download size={13} />
              {t.matrixExport}
            </Button>
            <Button
              variant={selecting ? 'ghost' : 'outline'}
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={toggleSelecting}
            >
              {selecting ? <X size={13} /> : <SquareCheck size={13} />}
              {selecting ? t.matrixExitSelection : t.matrixSelectionActions}
            </Button>
          </div>
        </div>
        <Dialog open={templateOpen} onOpenChange={open => !open && setTemplateOpen(false)}>
          <DialogContent className="w-[min(380px,100%)] gap-4 p-5 sm:max-w-[380px]">
            <DialogHeader>
              <DialogTitle className="text-base">{t.matrixSaveTemplate}</DialogTitle>
            </DialogHeader>
            <Input
              autoFocus
              value={templateName}
              placeholder={t.templateNameLabel}
              onChange={event => setTemplateName(event.target.value)}
              onKeyDown={event => { if (event.key === 'Enter') void saveTemplate() }}
            />
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => setTemplateOpen(false)}>{t.dialogCancel}</Button>
              <Button size="sm" disabled={!templateName.trim() || templateSaving} onClick={() => void saveTemplate()}>
                {t.dialogConfirm}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
        <MatrixExportDialog
          open={exportOpen}
          plan={exportPlan}
          t={t}
          onClose={() => setExportOpen(false)}
        />
        {activeGroup && (
          <div className="mb-2 flex flex-wrap items-center gap-1.5 rounded-lg border bg-secondary/60 px-2.5 py-2 text-xs">
            <span className="mr-auto text-muted-foreground">{runSummaryText}</span>
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-2 text-xs"
              disabled={runBusy || runAnalysis.targets.resume.length === 0}
              onClick={() => setConfirmRunAction('resume')}
            >
              {t.matrixResume}{runAnalysis.targets.resume.length > 0 ? ` (${runAnalysis.targets.resume.length})` : ''}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-2 text-xs"
              disabled={runBusy || runAnalysis.targets['retry-failed'].length === 0}
              onClick={() => setConfirmRunAction('retry-failed')}
            >
              {t.matrixRetryFailed}{runAnalysis.targets['retry-failed'].length > 0 ? ` (${runAnalysis.targets['retry-failed'].length})` : ''}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-2 text-xs text-destructive"
              disabled={!cancelQueuedEnabled}
              onClick={() => setConfirmRunAction('cancel-queued')}
            >
              {cancelling ? <Spinner className="size-3.5" /> : null}
              {t.matrixCancelQueued}{runAnalysis.targets['cancel-queued'].length > 0 ? ` (${runAnalysis.targets['cancel-queued'].length})` : ''}
            </Button>
            {busy && progress && (
              <span className="w-full text-right text-xs text-muted-foreground">
                {t.matrixActionProgress.replace('{done}', String(progress.done)).replace('{total}', String(progress.total))}
              </span>
            )}
          </div>
        )}
        <Dialog open={confirmRunAction !== null} onOpenChange={open => { if (!open) setConfirmRunAction(null) }}>
          <DialogContent className="w-[min(420px,100%)] gap-4 p-5 sm:max-w-[420px]">
            <DialogHeader>
              <DialogTitle className="text-base">{runActionDialogContent?.title}</DialogTitle>
            </DialogHeader>
            <p className="text-xs leading-relaxed text-muted-foreground">{runActionDialogContent?.body}</p>
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => setConfirmRunAction(null)}>{t.dialogCancel}</Button>
              <Button
                size="sm"
                disabled={!confirmRunAction || (confirmRunAction === 'cancel-queued' ? cancelling : busy)}
                onClick={() => { if (confirmRunAction) void executeRunAction(confirmRunAction) }}
              >
                {runActionDialogContent?.confirmLabel}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
        {selecting && (
          <div className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border bg-secondary px-2.5 py-2 text-xs">
            <SquareCheck size={14} />
            <span className="font-medium">{t.compareSelected.replace('{n}', String(selectedCount))}</span>
            {selectedCount < 2 && <span className="text-muted-foreground">{t.comparePickMore}</span>}
            {selectedCount > 1 && <span className="text-muted-foreground">{t.matrixTemplateSingleOnly}</span>}
            {selectedCount >= MAX_COMPARE_TARGETS && <span className="text-muted-foreground">{t.compareMaxTargets}</span>}
            <div className="ml-auto flex flex-wrap items-center gap-1.5">
              {selectedCount > 0 && (
                <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => setSelected([])}>
                  {t.compareClear}
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
                className="h-7 px-2 text-xs"
                disabled={selectedCount !== 1}
                onClick={openTemplateDialog}
              >
                <Bookmark size={13} />{t.matrixSaveTemplate}
              </Button>
              <Button size="sm" className="h-7 px-2 text-xs" disabled={selectedCount < 2} onClick={compareSelected}>
                <GitCompareArrows size={13} />
                {selectedCount >= 2
                  ? t.compareStartSelected.replace('{n}', String(selectedCount))
                  : t.compareStart}
              </Button>
            </div>
          </div>
        )}
        {overLimit ? (
          <p className="text-xs text-destructive">{t.matrixLimit.replace('{n}', String(count)).replace('{max}', String(MATRIX_MAX_COMBOS))}</p>
        ) : combos.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t.matrixEmpty}</p>
        ) : (
          <div className="grid gap-2 [grid-template-columns:repeat(auto-fill,minmax(150px,1fr))]">
            {combos.map((combo, index) => {
              const jobId = groupMatches ? activeGroup!.jobIds[index] : undefined
              const job = jobId ? jobsById.get(jobId) : undefined
              const submitFailed = groupMatches && jobId === '' && activeGroup?.attempted?.[index] !== false
              const unsubmitted = groupMatches && jobId === '' && activeGroup?.attempted?.[index] === false
              const cancelled = isJobCancelled(job)
              const readyJob = job?.status === 'succeeded' ? job : undefined
              const output = matrixImageOutput(job)
              const [modelKey, modelVariant = ''] = combo.modelRef.split('::')
              const resolvedSeed = resolveCellSeed(combo.seed, job, output)
              const seedLabel = resolvedSeed != null ? String(resolvedSeed) : t.matrixRandomSeed
              const cfgLabel = cfgUnsupportedRefs.has(combo.modelRef)
                ? (readyJob ? String(readyJob.cfg_scale) : t.matrixCfgDefault)
                : String(readyJob?.cfg_scale ?? combo.cfg)
              const selectable = !!(job && output)
              const picked = selectable && isSelected(job.job_id, output)
              const templatePayload: Partial<GeneratePayload> | null = job && output
                ? matrixTemplatePayload(payload, job, {
                  prompt: combo.prompt || promptPairs[0]?.prompt || '',
                  negativePrompt: combo.negativePrompt,
                  resolvedSeed: combo.seed < 0 && resolvedSeed != null ? resolvedSeed : null,
                })
                : null
              return (
                <div
                  key={`${combo.modelRef}:${combo.sampler}:${combo.steps}:${combo.cfg}:${combo.seed}:${index}`}
                  className={cn(
                    'flex flex-col gap-1.5 rounded-lg border bg-card p-1.5',
                    selecting && picked && 'border-primary bg-primary/5',
                  )}
                >
                  <div className="relative flex aspect-square items-center justify-center overflow-hidden rounded-md border bg-secondary">
                    {output && job ? (
                      <img className="size-full object-contain" src={api.outputUrl(job.job_id, output)} alt="" />
                    ) : submitFailed ? (
                      <span className="rounded-full border border-destructive px-2 py-0.5 text-xs text-destructive">{t.matrixSubmitFailed}</span>
                    ) : job ? (
                      <div className="flex flex-col items-center gap-1 text-xs text-muted-foreground">
                        <StatusBadge status={cancelled ? 'cancelled' : job.status}>{cancelled ? t.matrixStateCancelled : job.status}</StatusBadge>
                        {job.status === 'failed' && !cancelled && <span className="line-clamp-2 px-1 text-center text-destructive">{job.error || t.generationFailed}</span>}
                        {(job.status === 'queued' || job.status === 'running') && <span>{job.status === 'running' && job.progress <= 0.1 ? t.jobPreparingModel : `${Math.round(job.progress * 100)}%`}</span>}
                      </div>
                    ) : (
                      <div className="flex flex-col items-center gap-1 text-xs text-muted-foreground">
                        <span className="rounded-full border border-dashed px-2 py-0.5">
                          {unsubmitted ? t.matrixStateUnsubmitted : (groupMatches && jobId && jobsLoaded ? t.matrixMissingJob : t.matrixPendingCell)}
                        </span>
                        <span>#{index + 1}</span>
                      </div>
                    )}
                    {selecting && selectable && (
                      <label
                        className="absolute left-1 top-1 grid size-5 cursor-pointer place-items-center rounded bg-white/90 shadow-sm dark:bg-slate-900/80"
                        title={t.matrixSelectImage}
                      >
                        <Checkbox
                          className="size-3.5"
                          checked={picked}
                          disabled={!picked && selectedCount >= MAX_COMPARE_TARGETS}
                          onCheckedChange={() => templatePayload && toggleSelected({
                            target: { jobId: job.job_id, filename: output },
                            template: templatePayload,
                          })}
                          aria-label={`${t.matrixSelectImage} ${index + 1}`}
                        />
                      </label>
                    )}
                  </div>
                  <div className="grid gap-0.5 text-[10px] leading-tight text-muted-foreground">
                    {hasMultiplePrompts && (
                      <span className="line-clamp-2 break-words text-foreground" title={combo.prompt}>{combo.prompt}</span>
                    )}
                    {hasMultipleNegatives && (
                      <span className="line-clamp-2 break-words" title={combo.negativePrompt || undefined}>
                        {combo.negativePrompt ? `− ${combo.negativePrompt}` : t.matrixNegativeNone}
                      </span>
                    )}
                    <span className="break-all font-medium text-foreground">{modelLabel(allModels, modelKey, modelVariant)}</span>
                    <span>{combo.sampler} · {combo.steps} steps · cfg {cfgLabel} · seed {seedLabel}</span>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </Panel>
        </div>

        {/* 右栏：参数设置 */}
        <div className="flex min-w-0 flex-col gap-2.5 lg:min-h-0 lg:w-[340px] lg:shrink-0 lg:overflow-x-hidden lg:overflow-y-auto">
      <Panel className="min-w-0 shrink-0 p-2.5">
        <div className="grid min-w-0 gap-3">
          <div className="grid min-w-0 gap-2">
            <div className="grid min-w-0 gap-1.5">
              <label className="text-xs font-medium text-muted-foreground">{t.matrixSeed}</label>
              <NumberChips
                values={seeds}
                onChange={setSeeds}
                placeholder="42 / -1"
                validate={isSeedValue}
                t={t}
              />
            </div>
            <div className="grid min-w-0 gap-1.5">
              <label className="text-xs font-medium text-muted-foreground">{t.matrixSteps}</label>
              <NumberChips
                values={steps}
                onChange={setSteps}
                presets={STEP_PRESETS}
                placeholder={t.matrixValuePlaceholder}
                validate={isStepsValue}
                t={t}
              />
            </div>
            <div className="grid min-w-0 gap-1.5">
              <label className="text-xs font-medium text-muted-foreground">{t.matrixCfgs}</label>
              <NumberChips
                values={cfgs}
                onChange={setCfgs}
                presets={CFG_PRESETS}
                placeholder={t.matrixValuePlaceholder}
                validate={isCfgValue}
                t={t}
              />
            </div>
          </div>
          <div className="grid min-w-0 grid-cols-2 gap-2">
            <div className="grid min-w-0 gap-1.5">
              <label className="text-xs font-medium text-muted-foreground">{t.width}</label>
              <Input
                type="number"
                min={MIN_SIZE}
                max={MAX_SIZE}
                step={64}
                className="h-8 text-xs"
                value={width}
                onChange={e => setWidth(Number(e.target.value))}
              />
            </div>
            <div className="grid min-w-0 gap-1.5">
              <label className="text-xs font-medium text-muted-foreground">{t.height}</label>
              <Input
                type="number"
                min={MIN_SIZE}
                max={MAX_SIZE}
                step={64}
                className="h-8 text-xs"
                value={height}
                onChange={e => setHeight(Number(e.target.value))}
              />
            </div>
          </div>
          <div className="grid min-w-0 gap-2">
            <div className="grid min-w-0 gap-1.5">
              <label className="text-xs font-medium text-muted-foreground">{t.matrixModels}</label>
              <ToggleList
                options={models.map(model => ({ value: model.ref, label: model.label }))}
                selected={selectedModels}
                onChange={setSelectedModels}
                placeholder={t.matrixSelectModels}
                t={t}
              />
            </div>
            <div className="grid min-w-0 gap-1.5">
              <label className="text-xs font-medium text-muted-foreground">{t.matrixSamplers}</label>
              <ToggleList
                options={samplerOptions.map(sampler => ({ value: sampler, label: sampler }))}
                selected={selectedSamplers}
                onChange={setSelectedSamplers}
                placeholder={t.matrixSelectSamplers}
                t={t}
              />
            </div>
          </div>
          {cfgUnsupportedNames.length > 0 && (
            <p className="break-words text-xs text-amber-700 dark:text-amber-400">
              {t.matrixCfgUnsupported.replace('{models}', cfgUnsupportedNames.join('、'))}
            </p>
          )}
          <p className="break-words text-xs text-muted-foreground">{t.matrixHint} {t.matrixBatchForced}</p>
          {(validation || error) && <p className="text-xs text-destructive">{validation || error}</p>}
        </div>
      </Panel>
        </div>
      </div>
    </div>
  )
}
