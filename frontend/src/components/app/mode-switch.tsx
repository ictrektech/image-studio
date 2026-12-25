import { LayoutGrid, MessageSquare } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { messages } from '@/i18n'

// 工作模式切换：对话生成 / 矩阵生成，两个工作台之间显式切换。
export function ModeSwitch({ mode, onChange, t }: {
  mode: 'chat' | 'matrix'
  onChange: (mode: 'chat' | 'matrix') => void
  t: typeof messages['zh-CN']
}) {
  return (
    <div role="group" aria-label={t.modeSwitchLabel} className="inline-flex shrink-0 items-center gap-0.5 rounded-lg border bg-card p-0.5">
      <Button
        type="button"
        aria-pressed={mode === 'chat'}
        variant={mode === 'chat' ? 'default' : 'ghost'}
        size="sm"
        className="h-7 gap-1 rounded-md px-2.5 text-xs"
        onClick={() => onChange('chat')}
      >
        <MessageSquare size={13} />{t.modeChat}
      </Button>
      <Button
        type="button"
        aria-pressed={mode === 'matrix'}
        variant={mode === 'matrix' ? 'default' : 'ghost'}
        size="sm"
        className="h-7 gap-1 rounded-md px-2.5 text-xs"
        onClick={() => onChange('matrix')}
      >
        <LayoutGrid size={13} />{t.modeMatrix}
      </Button>
    </div>
  )
}
