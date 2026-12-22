import { normalizeValue } from './normalize'
import { VISIBLE_PARAM_SCHEMA } from './paramSchema'
import type { DiffRow, DiffStatus, DiffSummary, ParamGroup, ParamSnapshot, ParamSpec } from './types'

export interface DiffResult {
  rows: DiffRow[]
  summary: DiffSummary
}

/** 多图并排对比的一行：每列一个值，differs 标记该列与基准列是否不同。 */
export interface MultiDiffRow {
  key: string
  group: ParamGroup
  labelKey: DiffRow['labelKey']
  values: string[]
  differs: boolean[]
  status: DiffStatus
  detailKey?: DiffRow['detailKey']
}

export interface MultiDiffResult {
  rows: MultiDiffRow[]
  summary: DiffSummary
}

interface ColumnValue {
  display: string
  compare: string | null
  unset: boolean
  invalid: boolean
  missing: boolean
  notApplicable: boolean
}

const EMPTY_SUMMARY: DiffSummary = { changed: 0, unsetValue: 0, notApplicable: 0, missing: 0, invalid: 0, same: 0 }

function has(list: string[] | undefined, key: string): boolean {
  return Array.isArray(list) && list.includes(key)
}

function sizeColumn(snap: ParamSnapshot): ColumnValue {
  const missing = has(snap.unknown, 'width') || has(snap.unknown, 'height')
  const display = missing ? '' : `${snap.size.width}×${snap.size.height}`
  return { display, compare: display, unset: false, invalid: false, missing, notApplicable: false }
}

function valueColumn(spec: ParamSpec, snap: ParamSnapshot): ColumnValue {
  const value = normalizeValue(spec, (snap.params as Record<string, unknown>)[spec.key])
  const missing = has(snap.unknown, String(spec.key))
  return {
    display: missing || value.unset ? '' : value.display,
    compare: value.compare,
    unset: value.unset,
    invalid: value.invalid,
    missing,
    notApplicable: has(snap.notApplicable, String(spec.key)),
  }
}

function diffSpec(spec: ParamSpec, snapshots: ParamSnapshot[]): { cols: ColumnValue[]; status: DiffStatus; anySet: boolean } {
  const cols = snapshots.map(snap => (spec.kind === 'size' ? sizeColumn(snap) : valueColumn(spec, snap)))
  const anyInvalid = cols.some(col => col.invalid)
  const anyMissing = cols.some(col => col.missing)
  const anyUnset = cols.some(col => col.unset)
  const anySet = cols.some(col => !col.unset && !col.missing && !col.invalid && !col.notApplicable)
  let status: DiffStatus
  if (anyInvalid) status = 'invalid'
  else if (!applicable(spec, ...snapshots) || cols.some(col => col.notApplicable)) status = 'not-applicable'
  else if (anyMissing) status = 'missing'
  else if (!anySet) status = 'same'
  else if (anyUnset) status = 'unset-value'
  else status = cols.every(col => col.compare === cols[0].compare) ? 'same' : 'changed'
  return { cols, status, anySet }
}

function addSummary(summary: DiffSummary, status: DiffStatus): void {
  switch (status) {
    case 'changed': summary.changed += 1; break
    case 'unset-value': summary.unsetValue += 1; break
    case 'not-applicable': summary.notApplicable += 1; break
    case 'missing': summary.missing += 1; break
    case 'invalid': summary.invalid += 1; break
    default: summary.same += 1
  }
}

/**
 * 纯函数：一侧的参数是否满足 `dependsOn`。
 * 依赖不满足时整行折叠为 not-applicable（两侧都不满足才折叠；查不到模型时不判定）。
 */
function applicable(spec: ParamSpec, ...snapshots: ParamSnapshot[]): boolean {
  if (!spec.dependsOn) return true
  return snapshots.some(snap => spec.dependsOn!(snap.params))
}

/**
 * 对比两侧参数快照，输出表格行 + 统计。
 *
 * 三条防误报硬规则（设计文档 4.4）：
 * 1. 没存过的字段标 missing，不算 changed；
 * 2. 先折默认值（0 / -1 / '' / false）再比，unset vs 具体值只算"默认值差异"；
 * 3. 数值按精度比、集合按语义比（normalize 已处理），不做裸 !==。
 */
export function diffParams(left: ParamSnapshot, right: ParamSnapshot): DiffResult {
  const rows: DiffRow[] = []
  const summary: DiffSummary = { ...EMPTY_SUMMARY }

  for (const spec of VISIBLE_PARAM_SCHEMA) {
    const { cols, status, anySet } = diffSpec(spec, [left, right])
    const row: DiffRow = {
      key: String(spec.key),
      group: spec.group,
      labelKey: spec.labelKey,
      left: cols[0].display,
      right: cols[1].display,
      status,
    }
    if (status === 'invalid') {
      row.detailKey = 'compareInvalidValue'
      row.detailSide = cols[0].invalid ? 'left' : 'right'
    } else if (status === 'missing') {
      row.detailKey = 'compareSideMissing'
      row.detailSide = cols[0].missing ? 'left' : 'right'
    } else if (status === 'not-applicable') {
      row.detailKey = 'compareSideNotApplicable'
      row.detailSide = cols[0].notApplicable ? 'left' : 'right'
    } else if (spec.kind === 'seed' && status === 'same' && !anySet) {
      row.detailKey = 'compareSeedRandom'
    }
    addSummary(summary, status)
    rows.push(row)
  }

  return { rows, summary }
}

/** 只保留"有差异"的行（changed / unset-value / invalid），用于「只看差异」。 */
export function isDiffRow(row: { status: DiffStatus }): boolean {
  return row.status === 'changed' || row.status === 'unset-value' || row.status === 'invalid'
}

/**
 * 多图并排对比：每张图一列，同时显示全部列的值。
 * 行状态表示「所有列是否一致」；differs 表示每列相对基准列（baseline）是否不同，用于单元格高亮。
 * 沿用 diffParams 的防误报规则（missing / 默认值折叠 / not-applicable / 数值精度）。
 */
export function diffParamsMulti(snapshots: ParamSnapshot[], baseline = 0): MultiDiffResult {
  const rows: MultiDiffRow[] = []
  const summary: DiffSummary = { ...EMPTY_SUMMARY }
  if (snapshots.length === 0) return { rows, summary }
  const candidate = Number.isFinite(baseline) ? Math.trunc(baseline) : 0
  const baseIndex = Math.min(Math.max(0, candidate), snapshots.length - 1)

  for (const spec of VISIBLE_PARAM_SCHEMA) {
    const { cols, status, anySet } = diffSpec(spec, snapshots)
    const base = cols[baseIndex]
    const differs = cols.map((col, index) => {
      if (index === baseIndex) return false
      if (col.missing || col.notApplicable || col.invalid) return false
      if (base.missing || base.notApplicable || base.invalid) return false
      if (col.unset !== base.unset) return true
      if (col.unset && base.unset) return false
      return col.compare !== base.compare
    })
    const row: MultiDiffRow = {
      key: String(spec.key),
      group: spec.group,
      labelKey: spec.labelKey,
      values: cols.map(col => col.display),
      differs,
      status,
    }
    if (status === 'invalid') row.detailKey = 'compareInvalidValue'
    else if (status === 'missing') row.detailKey = 'compareSideMissing'
    else if (status === 'not-applicable') row.detailKey = 'compareSideNotApplicable'
    else if (spec.kind === 'seed' && status === 'same' && !anySet) row.detailKey = 'compareSeedRandom'
    addSummary(summary, status)
    rows.push(row)
  }

  return { rows, summary }
}
