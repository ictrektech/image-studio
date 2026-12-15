import { useMemo, useState } from 'react'
import { Bookmark, Wand2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { api } from '../../api/client'
import { messages } from '../../i18n'
import { reusePatch } from '../../lib/compare/buildSnapshot'
import type { GeneratePayload } from '../../api/client'
import type { ParamSnapshot } from '../../lib/compare/types'

type Dict = typeof messages['zh-CN']

/**
 * 「用这组参数」：整体复用一侧的生效值。
 * - 画布尺寸默认不覆盖（img2img 时改宽高会改变构图），需要时显式勾选。
 * - 随机 seed 已有解析值时默认复用真实 seed，可关掉改为继续随机。
 * - 「存为预设」把同一份 patch 存成模板（P1 后端已放开全字段白名单）。
 */
export default function ReuseParamsMenu({
  snapshot, t, onReuse,
}: {
  snapshot: ParamSnapshot
  t: Dict
  onReuse: (patch: Partial<GeneratePayload>) => void
}) {
  const [includeSize, setIncludeSize] = useState(false)
  const [useRealSeed, setUseRealSeed] = useState(true)
  const [presetOpen, setPresetOpen] = useState(false)
  const [presetName, setPresetName] = useState('')
  const [saving, setSaving] = useState(false)
  const patch = useMemo(
    () => reusePatch(snapshot, { includeSize, useRealSeed }),
    [snapshot, includeSize, useRealSeed],
  )
  const hasResolvedRandomSeed = snapshot.seedKind === 'random' && snapshot.resolvedSeed !== null

  const savePreset = async () => {
    const name = presetName.trim()
    if (!name || saving) return
    setSaving(true)
    try {
      await api.saveTemplate(name, patch)
      if (typeof window !== 'undefined') window.dispatchEvent(new Event('image-studio:templates-updated'))
      toast.success(t.comparePresetSaved)
      setPresetOpen(false)
      setPresetName('')
    } catch {
      toast.error(t.comparePresetSaveFailed)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
      <div className="flex items-center gap-1">
        <Button
          size="sm"
          variant="outline"
          className="h-7 gap-1.5 px-2 text-xs"
          onClick={() => onReuse(patch)}
          title={t.compareReuseHint}
        >
          <Wand2 size={14} />{t.compareReuse}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="h-7 gap-1.5 px-2 text-xs"
          onClick={() => { setPresetName(''); setPresetOpen(true) }}
          title={t.compareSavePreset}
        >
          <Bookmark size={14} />{t.compareSavePreset}
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-l border-border pl-2">
        <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground">
          <Checkbox checked={includeSize} onCheckedChange={next => setIncludeSize(next === true)} />
          <span>{t.compareReuseIncludeSize}</span>
        </label>
        {hasResolvedRandomSeed && (
          <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground">
            <Checkbox checked={useRealSeed} onCheckedChange={next => setUseRealSeed(next === true)} />
            <span>{t.compareReuseRealSeed}</span>
          </label>
        )}
      </div>
      <Dialog open={presetOpen} onOpenChange={setPresetOpen}>
        <DialogContent className="w-[min(380px,100%)] gap-4 rounded-xl p-5 sm:max-w-[380px]">
          <DialogHeader>
            <DialogTitle className="text-base">{t.compareSavePreset}</DialogTitle>
          </DialogHeader>
          <Input
            autoFocus
            value={presetName}
            placeholder={t.comparePresetName}
            onChange={event => setPresetName(event.target.value)}
            onKeyDown={event => { if (event.key === 'Enter') void savePreset() }}
          />
          <div className="flex justify-end gap-2">
            <Button variant="outline" size="sm" onClick={() => setPresetOpen(false)}>{t.dialogCancel}</Button>
            <Button size="sm" disabled={!presetName.trim() || saving} onClick={() => void savePreset()}>{t.dialogConfirm}</Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
