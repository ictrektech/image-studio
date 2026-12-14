import { useMemo, useState } from 'react'
import { Wand2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { messages } from '../../i18n'
import { reusePatch } from '../../lib/compare/buildSnapshot'
import type { GeneratePayload } from '../../api/client'
import type { ParamSnapshot } from '../../lib/compare/types'

type Dict = typeof messages['zh-CN']

/**
 * 「用这组参数」：整体复用一侧的生效值。
 * 画布尺寸默认不覆盖（img2img 时改宽高会改变构图），需要时显式勾选。
 */
export default function ReuseParamsMenu({
  snapshot, t, onReuse,
}: {
  snapshot: ParamSnapshot
  t: Dict
  onReuse: (patch: Partial<GeneratePayload>, includeSize: boolean) => void
}) {
  const [includeSize, setIncludeSize] = useState(false)
  const patch = useMemo(() => reusePatch(snapshot, { includeSize }), [snapshot, includeSize])

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        size="sm"
        variant="outline"
        className="h-7 gap-1.5 px-2 text-xs"
        onClick={() => onReuse(patch, includeSize)}
        title={t.compareReuseHint}
      >
        <Wand2 size={14} />{t.compareReuse}
      </Button>
      <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground">
        <Checkbox checked={includeSize} onCheckedChange={next => setIncludeSize(next === true)} />
        <span>{t.compareReuseIncludeSize}</span>
      </label>
    </div>
  )
}
