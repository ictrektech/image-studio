import { useEffect, useMemo, useState } from 'react'
import { Bookmark, ChevronDown, Download, GitCompareArrows, SquareCheck, X } from 'lucide-react'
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
  expandMatrixPayloads, isCfgUnsupportedModel, isCfgValue, isSeedValue, isStepsValue, MATRIX_MAX_COMBOS, MatrixError,
  matrixCombos, matrixComboCount, matrixImageOutput, matrixModelLabel as modelLabel, matrixTemplatePayload,
  parseValueTokens, resolveCellSeed, sameAxes, type MatrixAxes, type MatrixGroup,
} from '../lib/matrix/matrix'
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
        <div className="grid max-h-64 gap-1.5 overflow-y-auto">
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

export default function MatrixPage({ models, samplerOptions, payload, t, busy, groups, activeGroupId, onSelectGroup, onSubmit, onBack, jobs, allModels }: {
  models: MatrixModelOption[]
  samplerOptions: string[]
  payload: GeneratePayload
  t: Dict
  busy: boolean
  groups: MatrixGroup[]
  activeGroupId: string
  onSelectGroup: (id: string) => void
  onSubmit: (payloads: GeneratePayload[], axes: MatrixAxes) => Promise<void>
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
  const [promptText, setPromptText] = useState('')
  const [negativeText, setNegativeText] = useState('')
  const [error, setError] = useState('')
  const [selecting, setSelecting] = useState(false)
  const [selected, setSelected] = useState<{ target: CompareTarget; template: Partial<GeneratePayload> }[]>([])
  const [templateOpen, setTemplateOpen] = useState(false)
  const [templateName, setTemplateName] = useState('')
  const [templateSaving, setTemplateSaving] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)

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

  // 进入页面或切换分组时，用该分组的参数回填；没有分组时用生成页当前参数。
  useEffect(() => {
    if (activeGroup) {
      setSeeds(activeGroup.axes.seeds)
      setSelectedModels(activeGroup.axes.models)
      setSelectedSamplers(activeGroup.axes.samplers)
      setSteps(activeGroup.axes.steps)
      setCfgs(activeGroup.axes.cfgs)
      setWidth(activeGroup.width || DEFAULT_SIZE)
      setHeight(activeGroup.height || DEFAULT_SIZE)
      setPromptText(activeGroup.prompt || payload.prompt)
      setNegativeText(activeGroup.prompt ? activeGroup.negative_prompt : payload.negative_prompt)
    } else {
      setSeeds([payload.seed])
      setSelectedModels([`${payload.model_key}::${payload.model_variant}`])
      setSelectedSamplers([payload.sampler])
      setSteps([payload.steps])
      setCfgs([payload.cfg_scale])
      setWidth(DEFAULT_SIZE)
      setHeight(DEFAULT_SIZE)
      setPromptText(payload.prompt)
      setNegativeText(payload.negative_prompt)
    }
    setError('')
    setSelecting(false)
    setSelected([])
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeGroup?.id])

  const axes = useMemo<MatrixAxes>(() => ({
    models: selectedModels,
    samplers: selectedSamplers,
    steps,
    cfgs,
    seeds,
  }), [selectedModels, selectedSamplers, steps, cfgs, seeds])

  const count = matrixComboCount(axes)
  const overLimit = count > MATRIX_MAX_COMBOS
  const combos = useMemo(() => (count > 0 && !overLimit ? matrixCombos(axes) : []), [axes, count, overLimit])
  const sizeValid = Number.isInteger(width) && Number.isInteger(height)
    && width >= MIN_SIZE && width <= MAX_SIZE && height >= MIN_SIZE && height <= MAX_SIZE
  const validation = seeds.length === 0
    ? t.matrixSeedInvalid
    : !promptText.trim()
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
    && (!activeGroup!.prompt || (promptText === activeGroup!.prompt && negativeText === activeGroup!.negative_prompt))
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
    },
  }), [activeGroup, groupMatches, jobsById, allModels, t])
  const exportBlockedText = exportPlan.blocker === 'stale'
    ? t.matrixExportBlockedStale
    : exportPlan.blocker === 'running'
      ? t.matrixExportBlockedRunning
      : exportPlan.blocker === 'empty'
        ? t.matrixExportBlockedEmpty
        : ''

  const submit = async () => {
    if (validation) return
    let payloads: GeneratePayload[]
    try {
      payloads = expandMatrixPayloads({ ...payload, prompt: promptText, negative_prompt: negativeText, width, height }, axes)
    } catch (e) {
      setError(e instanceof MatrixError ? t.matrixEmpty : t.submitFailed)
      return
    }
    setError('')
    await onSubmit(payloads, axes)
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
              <PanelTitle className="text-xs">{t.positivePrompt}</PanelTitle>
              <span className="text-xs text-muted-foreground">{t.matrixPromptEditable}</span>
              <span className="ml-auto text-xs text-muted-foreground">{shownWidth}×{shownHeight}</span>
            </div>
            <Textarea
              value={promptText}
              onChange={e => setPromptText(e.target.value)}
              className="max-h-28 min-h-[52px] resize-none text-xs"
              rows={2}
              placeholder={t.positivePrompt}
            />
            <div className="mt-1.5 grid gap-1">
              <label className="text-xs font-medium text-muted-foreground">{t.negativePrompt}</label>
              <Textarea
                value={negativeText}
                onChange={e => setNegativeText(e.target.value)}
                className="max-h-20 min-h-[40px] resize-none text-xs"
                rows={2}
                placeholder={t.negativePrompt}
              />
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
              const submitFailed = groupMatches && jobId === ''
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
                  prompt: promptText,
                  negativePrompt: negativeText,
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
                        <StatusBadge status={job.status}>{job.status}</StatusBadge>
                        {job.status === 'failed' && <span className="line-clamp-2 px-1 text-center text-destructive">{job.error || t.generationFailed}</span>}
                        {(job.status === 'queued' || job.status === 'running') && <span>{Math.round(job.progress * 100)}%</span>}
                      </div>
                    ) : (
                      <div className="flex flex-col items-center gap-1 text-xs text-muted-foreground">
                        <span className="rounded-full border border-dashed px-2 py-0.5">{groupMatches && jobId ? t.matrixMissingJob : t.matrixPendingCell}</span>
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
