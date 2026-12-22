import { useMemo, useState } from 'react'
import { cn } from 'cn'
import { Checkbox } from '@/components/ui/checkbox'
import { api } from '../../api/client'
import { messages } from '../../i18n'
import { diffParamsMulti, isDiffRow, type MultiDiffRow } from '../../lib/compare/diffParams'
import { PARAM_GROUP_ORDER } from '../../lib/compare/paramSchema'
import type { DiffStatus, ParamGroup, ParamSnapshot } from '../../lib/compare/types'

type Dict = typeof messages['zh-CN']
/** 只取文案类键（排除 status 这类对象值）。 */
type TextKey = { [K in keyof Dict]: Dict[K] extends string ? K : never }[keyof Dict]

const GROUP_LABEL: Record<ParamGroup, TextKey> = {
  content: 'compareGroupContent',
  canvas: 'compareGroupCanvas',
  sampling: 'compareGroupSampling',
  advanced: 'compareGroupAdvanced',
  hires: 'compareGroupHires',
  video: 'compareGroupVideo',
  memory: 'compareGroupMemory',
  backend: 'compareGroupBackend',
}

const STATUS_LABEL: Record<DiffStatus, TextKey> = {
  same: 'compareSame',
  changed: 'compareChanged',
  'unset-value': 'compareUnsetValue',
  missing: 'compareMissing',
  'not-applicable': 'compareNotApplicable',
  invalid: 'compareInvalid',
}

/** 状态排序：有差异的组内排前面（设计文档 4.3）。 */
const STATUS_RANK: Record<DiffStatus, number> = {
  changed: 0,
  invalid: 1,
  'unset-value': 2,
  missing: 3,
  same: 4,
  'not-applicable': 5,
}

function cellText(row: MultiDiffRow, index: number, t: Dict): string {
  const value = row.values[index]
  if (value) return value
  if (row.status === 'unset-value') return t.compareDefaultValue
  if (row.status === 'missing' || row.status === 'not-applicable') return '—'
  // negative_prompt: '' 是真实值「无负向」，不是「未记录」
  return t.compareNone
}

/**
 * 多图参数并排表：每张选中图一列，同时显示全部列的值；基准列有标记，与基准不同的单元格高亮。
 * 按组折叠、「只看差异」、not-applicable 默认折叠、未记录显示「—」、空字符串显示「无」。
 * 颜色不是唯一信号：每行带状态徽标与 sr-only 文本。
 */
export default function ParamDiffTable({
  snapshots, baseline = 0, t,
}: {
  snapshots: ParamSnapshot[]
  baseline?: number
  t: Dict
}) {
  const [onlyDiff, setOnlyDiff] = useState(false)
  const [showNotApplicable, setShowNotApplicable] = useState(false)
  const { rows, summary } = useMemo(() => diffParamsMulti(snapshots, baseline), [snapshots, baseline])

  const groups = useMemo(() => {
    const visible = rows.filter(row => {
      if (row.status === 'not-applicable' && !showNotApplicable) return false
      if (onlyDiff && !isDiffRow(row)) return false
      return true
    })
    return PARAM_GROUP_ORDER
      .map(group => ({
        group,
        rows: visible
          .filter(row => row.group === group)
          .sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status]),
      }))
      .filter(entry => entry.rows.length > 0)
  }, [rows, onlyDiff, showNotApplicable])

  const colSpan = snapshots.length + 2

  return (
    <div className="flex flex-col gap-2 lg:min-h-0">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <p className="text-xs text-muted-foreground" aria-live="polite">
          {t.compareSummary
            .replace('{changed}', String(summary.changed))
            .replace('{unset}', String(summary.unsetValue))
            .replace('{na}', String(summary.notApplicable))}
        </p>
        <label className="ml-auto flex cursor-pointer items-center gap-1.5 text-xs">
          <Checkbox checked={onlyDiff} onCheckedChange={next => setOnlyDiff(next === true)} />
          <span>{t.compareOnlyDiff}</span>
        </label>
        <label className="flex cursor-pointer items-center gap-1.5 text-xs">
          <Checkbox checked={showNotApplicable} onCheckedChange={next => setShowNotApplicable(next === true)} />
          <span>{t.compareShowNotApplicable}</span>
        </label>
      </div>

      {summary.changed === 0 && summary.unsetValue === 0 && summary.invalid === 0 && summary.missing === 0 && (
        <p className="rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground">{t.compareNoDiff}</p>
      )}

      {/* 窄屏/多图：表格保留最小可读列宽，靠容器横向滚动，不把中文压成一字一行 */}
      <div className="overflow-x-auto rounded-lg border lg:min-h-0 lg:overflow-y-auto">
        <table className="w-full caption-bottom text-xs" style={{ minWidth: 160 + snapshots.length * 130 }}>
          <caption className="sr-only">{t.compareTitle}</caption>
          <thead className="sticky top-0 z-10 bg-secondary text-[11px] text-muted-foreground">
            <tr>
              <th scope="col" className="min-w-[120px] px-2.5 py-2 text-left font-medium">{t.compareEffective}</th>
              {snapshots.map((snapshot, index) => {
                const isBase = index === baseline
                return (
                  <th
                    key={`${snapshot.jobId}/${snapshot.filename}`}
                    scope="col"
                    className={cn('min-w-[130px] px-2.5 py-2 text-left font-medium', isBase && 'text-foreground')}
                  >
                    <div className="flex items-center gap-1.5">
                      <img
                        src={api.outputUrl(snapshot.jobId, snapshot.filename)}
                        alt=""
                        className={cn('size-8 shrink-0 rounded object-cover', isBase && 'ring-2 ring-primary')}
                      />
                      <div className="min-w-0">
                        <p className="truncate font-medium text-foreground" title={snapshot.modelLabel}>
                          #{index + 1} {snapshot.modelLabel}
                        </p>
                        {isBase && (
                          <span className="mt-0.5 inline-block rounded bg-primary px-1.5 py-px text-[10px] text-primary-foreground">
                            {t.compareBaseline}
                          </span>
                        )}
                      </div>
                    </div>
                  </th>
                )
              })}
              <th scope="col" className="px-2.5 py-2 text-left font-medium">{t.compareChanged}</th>
            </tr>
          </thead>
          {groups.map(({ group, rows: groupRows }) => (
            <tbody key={group}>
              <tr>
                <th scope="colgroup" colSpan={colSpan} className="bg-card px-2.5 py-1.5 text-left text-[11px] font-bold text-muted-foreground">
                  {t[GROUP_LABEL[group]]}
                </th>
              </tr>
              {groupRows.map(row => {
                const changed = row.status === 'changed'
                const muted = row.status === 'same' || row.status === 'not-applicable'
                return (
                  <tr
                    key={row.key}
                    data-status={row.status}
                    className={cn(
                      'border-t align-top',
                      changed && 'bg-amber-50/40 dark:bg-amber-500/5',
                      row.status === 'unset-value' && 'bg-sky-50/40 dark:bg-sky-500/10',
                      muted && 'text-muted-foreground',
                    )}
                  >
                    <th scope="row" className="px-2.5 py-1.5 text-left font-normal">
                      <span className={cn(changed && 'font-semibold text-foreground')}>{t[row.labelKey]}</span>
                      {row.detailKey && (
                        <span className="mt-0.5 block text-[10px] text-muted-foreground">{t[row.detailKey]}</span>
                      )}
                    </th>
                    {row.values.map((_, index) => {
                      const differs = row.differs[index]
                      const isBase = index === baseline
                      return (
                        <td
                          key={index}
                          className={cn(
                            'px-2.5 py-1.5',
                            isBase && 'bg-primary/5',
                            differs && 'bg-amber-100/70 font-medium text-foreground dark:bg-amber-500/20',
                          )}
                        >
                          <span className="break-all">{cellText(row, index, t)}</span>
                        </td>
                      )
                    })}
                    <td className="px-2.5 py-1.5">
                      <span
                        className={cn(
                          'inline-flex items-center gap-1 rounded px-1.5 py-px text-[10px]',
                          changed && 'bg-amber-200/70 text-amber-900 dark:bg-amber-500/25 dark:text-amber-100',
                          row.status === 'unset-value' && 'bg-sky-200/60 text-sky-900 dark:bg-sky-500/20 dark:text-sky-100',
                          muted && 'text-muted-foreground',
                        )}
                      >
                        {changed ? '≠' : row.status === 'unset-value' ? '≈' : ''}
                        {t[STATUS_LABEL[row.status]]}
                      </span>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          ))}
        </table>
      </div>
    </div>
  )
}
