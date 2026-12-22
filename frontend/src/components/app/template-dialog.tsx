import { useEffect, useState } from 'react'
import { ArrowLeft, Check, Pencil, Plus, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import type { GeneratePayload, TemplateInfo } from '../../api/client'
import { messages } from '../../i18n'
import { TEMPLATE_EDITABLE_KEYS as EDITABLE_KEYS, cleanCreatePayload, extractOtherParams, mergeOtherParams } from '../../lib/templates'

type Dict = typeof messages['zh-CN']

export interface TemplateUpdate {
  name?: string
  description?: string
  payload?: Partial<GeneratePayload>
}

const EMPTY_SAMPLER = '__empty__'

function summarize(tpl: TemplateInfo): string {
  const p = tpl.payload
  const parts: string[] = []
  if (p.model_key) parts.push(p.model_variant ? `${p.model_key}@${p.model_variant}` : p.model_key)
  if (p.width && p.height) parts.push(`${p.width}×${p.height}`)
  if (p.steps !== undefined) parts.push(`${p.steps} steps`)
  if (p.cfg_scale !== undefined) parts.push(`cfg ${p.cfg_scale}`)
  if (p.sampler) parts.push(p.sampler)
  return parts.join(' · ')
}

function NumberField({ label, value, onChange }: {
  label: string
  value: unknown
  onChange: (next: number | undefined) => void
}) {
  return (
    <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
      <span className="shrink-0">{label}</span>
      <Input
        type="number"
        className="h-7 w-20 px-1.5 text-xs"
        value={typeof value === 'number' ? value : ''}
        onChange={e => onChange(e.target.value === '' ? undefined : Number(e.target.value))}
      />
    </label>
  )
}

/**
 * 模板管理 / 详情弹框：
 * - 列表模式：查看全部模板，可应用、进入详情、删除、用当前参数新建。
 * - 详情模式：展示并编辑模板名称、说明与主要参数，保存后写回后端。
 */
export default function TemplateDialog({
  open, templates, initialId, createPayload = null, modelOptions, samplers, t, onClose, onApply, onUpdate, onCreate, onDelete, onSaveCurrent,
}: {
  open: boolean
  templates: TemplateInfo[]
  initialId: string | null
  /** 非空时进入「存为模板」模式：用当前参数作为草稿，隐藏应用/删除按钮。 */
  createPayload?: Partial<GeneratePayload> | null
  modelOptions: { value: string; label: string }[]
  samplers: string[]
  t: Dict
  onClose: () => void
  onApply: (tpl: TemplateInfo) => boolean
  onUpdate: (id: string, patch: TemplateUpdate) => Promise<TemplateInfo>
  onCreate?: (name: string, description: string, payload: Partial<GeneratePayload>) => Promise<TemplateInfo>
  onDelete: (tpl: TemplateInfo) => Promise<boolean>
  onSaveCurrent: () => void
}) {
  const [selectedId, setSelectedId] = useState<string | null>(initialId)
  const [draft, setDraft] = useState<{ name: string; description: string; payload: Record<string, unknown> } | null>(null)
  const [saving, setSaving] = useState(false)
  const [editingOther, setEditingOther] = useState(false)
  const [otherText, setOtherText] = useState('')
  const [otherError, setOtherError] = useState('')
  const creating = Boolean(createPayload)

  const selected = selectedId ? templates.find(tpl => tpl.id === selectedId) ?? null : null

  useEffect(() => {
    if (!open) return
    if (createPayload) {
      setSelectedId(null)
      return
    }
    setSelectedId(initialId)
  }, [open, initialId, createPayload])

  useEffect(() => {
    setEditingOther(false)
    setOtherError('')
  }, [open, createPayload, selectedId])

  useEffect(() => {
    if (!open) {
      setDraft(null)
      return
    }
    if (createPayload) {
      setDraft({ name: '', description: '', payload: cleanCreatePayload(createPayload) })
      return
    }
    if (!selected) {
      setDraft(null)
      return
    }
    setDraft({ name: selected.name, description: selected.description || '', payload: { ...selected.payload } })
    // 列表刷新不应重置正在编辑的草稿；保存后由 save 显式同步
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, createPayload, selectedId])

  const setField = (key: string, value: unknown) => {
    setDraft(current => {
      if (!current) return current
      const payload = { ...current.payload }
      if (value === undefined) delete payload[key]
      else payload[key] = value
      return { ...current, payload }
    })
  }

  const startEditOther = () => {
    if (!draft) return
    // 其余参数本身就是 JSON 结构，直接以 JSON 文本编辑
    setOtherText(JSON.stringify(extractOtherParams(draft.payload), null, 2))
    setOtherError('')
    setEditingOther(true)
  }

  const applyOtherEdit = () => {
    if (!draft) return
    let parsed: unknown
    try {
      parsed = JSON.parse(otherText)
    } catch {
      setOtherError(t.templateJsonInvalid)
      return
    }
    const payload = mergeOtherParams(draft.payload, parsed)
    if (!payload) {
      setOtherError(t.templateJsonInvalid)
      return
    }
    setDraft({ ...draft, payload })
    setEditingOther(false)
    setOtherError('')
  }

  const handleDelete = async (tpl: TemplateInfo) => {
    if (await onDelete(tpl)) setSelectedId(null)
  }

  const save = async (): Promise<TemplateInfo | undefined> => {
    if (!draft || !draft.name.trim()) return undefined
    setSaving(true)
    try {
      if (creating) {
        if (!onCreate) return undefined
        const entry = await onCreate(draft.name.trim(), draft.description, draft.payload as Partial<GeneratePayload>)
        onClose()
        return entry
      }
      if (!selected) return undefined
      const updated = await onUpdate(selected.id, {
        name: draft.name.trim(),
        description: draft.description,
        payload: draft.payload as Partial<GeneratePayload>,
      })
      setDraft({ name: updated.name, description: updated.description || '', payload: { ...updated.payload } })
      return updated
    } catch {
      // 错误提示由父组件负责，这里只结束保存状态
      return undefined
    } finally {
      setSaving(false)
    }
  }

  const saveAndApply = async () => {
    const updated = await save()
    if (updated && onApply(updated)) onClose()
  }

  const detail = draft && (creating || selected) ? (() => {
    const payload = draft.payload
    const modelValue = `${String(payload.model_key ?? '')}::${String(payload.model_variant ?? '')}`
    const modelKnown = modelOptions.some(option => option.value === modelValue)
    const samplerValue = String(payload.sampler ?? '')
    const otherKeys = Object.keys(payload).filter(key => !EDITABLE_KEYS.has(key))
    return (
      <div className="flex max-h-[68vh] flex-col gap-3 overflow-y-auto pr-0.5">
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
            <span>{t.templateNameLabel}</span>
            <Input
              className="h-8 text-xs"
              value={draft.name}
              onChange={e => setDraft({ ...draft, name: e.target.value })}
            />
          </label>
          <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
            <span>{t.templateDescriptionLabel}</span>
            <Input
              className="h-8 text-xs"
              value={draft.description}
              onChange={e => setDraft({ ...draft, description: e.target.value })}
            />
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <span className="shrink-0">{t.model}</span>
            <Select
              value={modelValue}
              onValueChange={value => {
                const [key, variant = ''] = value.split('::')
                setField('model_key', key)
                setField('model_variant', variant)
              }}
            >
              <SelectTrigger size="sm" className="h-7 w-[210px] px-2 text-xs"><SelectValue /></SelectTrigger>
              <SelectContent position="popper" className="max-h-72">
                {!modelKnown && (
                  <SelectItem value={modelValue}>
                    {payload.model_key ? `${String(payload.model_key)}${payload.model_variant ? `@${String(payload.model_variant)}` : ''}` : t.templateNotSet}
                  </SelectItem>
                )}
                {modelOptions.map(option => (
                  <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
          <NumberField label={t.width} value={payload.width} onChange={value => setField('width', value)} />
          <NumberField label={t.height} value={payload.height} onChange={value => setField('height', value)} />
          <NumberField label={t.steps} value={payload.steps} onChange={value => setField('steps', value)} />
          <NumberField label={t.cfgScale} value={payload.cfg_scale} onChange={value => setField('cfg_scale', value)} />
          <NumberField label={t.seed} value={payload.seed} onChange={value => setField('seed', value)} />
          <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <span className="shrink-0">{t.sampler}</span>
            <Select
              value={samplerValue || EMPTY_SAMPLER}
              onValueChange={value => setField('sampler', value === EMPTY_SAMPLER ? undefined : value)}
            >
              <SelectTrigger size="sm" className="h-7 w-[120px] px-2 text-xs"><SelectValue /></SelectTrigger>
              <SelectContent position="popper" className="max-h-72">
                <SelectItem value={EMPTY_SAMPLER}>{t.templateNotSet}</SelectItem>
                {samplerValue && !samplers.includes(samplerValue) && (
                  <SelectItem value={samplerValue}>{samplerValue}</SelectItem>
                )}
                {samplers.map(option => <SelectItem key={option} value={option}>{option}</SelectItem>)}
              </SelectContent>
            </Select>
          </label>
          <label className="flex items-center gap-1.5 text-xs">
            <Checkbox
              checked={Boolean(payload.vae_tiling)}
              onCheckedChange={next => setField('vae_tiling', next === true)}
            />
            <span>{t.vaeTiling}</span>
          </label>
        </div>

        <div className="grid gap-2 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
            <span>{t.positivePrompt}</span>
            <Textarea
              rows={2}
              className="min-h-[52px] text-xs"
              value={String(payload.prompt ?? '')}
              onChange={e => setField('prompt', e.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
            <span>{t.negativePrompt}</span>
            <Textarea
              rows={2}
              className="min-h-[52px] text-xs"
              value={String(payload.negative_prompt ?? '')}
              onChange={e => setField('negative_prompt', e.target.value)}
            />
          </label>
        </div>

        {(
          <div className="rounded-md border p-2 text-[11px]">
            <div className="mb-1 flex items-center gap-2">
              <p className="font-semibold text-muted-foreground">{t.templateOtherParams}</p>
              {!editingOther && (
                <Button
                  size="xs"
                  variant="ghost"
                  className="ml-auto h-6 gap-1 px-1.5 text-[10px]"
                  onClick={startEditOther}
                >
                  <Pencil size={11} />{t.edit}
                </Button>
              )}
            </div>
            {editingOther ? (
              <div className="flex flex-col gap-1.5">
                <Textarea
                  rows={10}
                  className="min-h-[180px] font-mono text-[11px]"
                  value={otherText}
                  onChange={e => { setOtherText(e.target.value); setOtherError('') }}
                />
                {otherError && <p className="text-[10px] text-destructive">{otherError}</p>}
                <div className="flex justify-end gap-1.5">
                  <Button
                    size="xs"
                    variant="outline"
                    className="h-6 px-2 text-[10px]"
                    onClick={() => { setEditingOther(false); setOtherError('') }}
                  >
                    {t.dialogCancel}
                  </Button>
                  <Button size="xs" className="h-6 px-2 text-[10px]" onClick={applyOtherEdit}>
                    {t.dialogConfirm}
                  </Button>
                </div>
              </div>
            ) : otherKeys.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {otherKeys.map(key => (
                  <span key={key} className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px]">
                    {key}: {JSON.stringify(payload[key])}
                  </span>
                ))}
              </div>
            ) : (
              <span className="text-[10px] text-muted-foreground">—</span>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2 border-t pt-3">
          {creating ? (
            <div className="ml-auto flex gap-2">
              <Button size="sm" variant="outline" className="h-7 text-xs" onClick={onClose}>{t.dialogCancel}</Button>
              <Button size="sm" className="h-7 text-xs" disabled={!draft.name.trim() || saving} onClick={save}>
                {t.templateSave}
              </Button>
            </div>
          ) : (
            <>
              {selected && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 gap-1 text-xs text-destructive"
                  onClick={() => { void handleDelete(selected) }}
                >
                  <Trash2 size={13} />{t.templateDeleteTitle}
                </Button>
              )}
              <div className="ml-auto flex gap-2">
                <Button size="sm" variant="outline" className="h-7 text-xs" disabled={saving} onClick={saveAndApply}>
                  {t.templateApply}
                </Button>
                <Button size="sm" className="h-7 text-xs" disabled={!draft.name.trim() || saving} onClick={save}>
                  {t.templateSaveChanges}
                </Button>
              </div>
            </>
          )}
        </div>
      </div>
    )
  })() : null

  return (
    <Dialog open={open} onOpenChange={next => { if (!next) onClose() }}>
      <DialogContent className="w-[min(660px,calc(100%-1.5rem))] gap-3 p-4 sm:max-w-[660px]">
        <DialogHeader className="flex-row items-center gap-2 pr-8">
          {selected && !creating && (
            <Button size="icon" variant="ghost" className="size-7" onClick={() => setSelectedId(null)} title={t.templateBack}>
              <ArrowLeft size={15} />
            </Button>
          )}
          <DialogTitle className="text-base">
            {creating ? t.templateSave : selected ? t.templateDetail : t.templateManage}
          </DialogTitle>
          {!selected && !creating && (
            <Button size="sm" variant="outline" className="ml-auto h-7 gap-1 text-xs" onClick={onSaveCurrent}>
              <Plus size={13} />{t.templateSaveCurrent}
            </Button>
          )}
        </DialogHeader>

        {detail ?? (
          <div className="-m-1 max-h-[60vh] space-y-1.5 overflow-y-auto p-1">
            {templates.length === 0 && (
              <p className="py-6 text-center text-xs text-muted-foreground">{t.templateEmpty}</p>
            )}
            {templates.map(tpl => (
              <div
                key={tpl.id}
                className="group relative flex items-center gap-2 rounded-md border bg-card px-2.5 py-2 transition-[transform,box-shadow,border-color,background-color] duration-150 hover:-translate-y-0.5 hover:border-indigo-300 hover:bg-secondary/50 hover:shadow-[0_6px_18px_rgba(15,23,42,0.10)] focus-within:border-indigo-300 focus-within:shadow-[0_0_0_3px_rgba(99,102,241,0.15)]"
              >
                {/* 整行可点击进入详情；上方浮层按钮拦截点击，内部操作按钮盖在上层 */}
                <button
                  type="button"
                  className="absolute inset-0 cursor-pointer rounded-md focus-visible:outline-none"
                  onClick={() => setSelectedId(tpl.id)}
                  aria-label={tpl.name}
                />
                <div className="pointer-events-none min-w-0 flex-1">
                  <p className="truncate text-xs font-semibold">{tpl.name}</p>
                  <p className="truncate text-[11px] text-muted-foreground">
                    {summarize(tpl) || tpl.description || t.templateNotSet}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  className="relative z-10 h-7 gap-1 px-2 text-xs group-hover:border-slate-400 group-hover:bg-background"
                  onClick={() => { if (onApply(tpl)) onClose() }}
                >
                  <Check size={12} />{t.templateApply}
                </Button>
                <Button
                  size="icon"
                  variant="ghost"
                  className="relative z-10 size-7 text-destructive"
                  onClick={() => { void handleDelete(tpl) }}
                  title={t.templateDeleteTitle}
                >
                  <Trash2 size={13} />
                </Button>
              </div>
            ))}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
