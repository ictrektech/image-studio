import { normalizeValue } from './normalize'
import { VISIBLE_PARAM_SCHEMA } from './paramSchema'
import type { DiffRow, DiffStatus, DiffSummary, ParamSnapshot, ParamSpec } from './types'

export interface DiffResult {
  rows: DiffRow[]
  summary: DiffSummary
}

const EMPTY_SUMMARY: DiffSummary = { changed: 0, unsetValue: 0, notApplicable: 0, missing: 0, invalid: 0, same: 0 }

function has(list: string[] | undefined, key: string): boolean {
  return Array.isArray(list) && list.includes(key)
}

function sizeRow(left: ParamSnapshot, right: ParamSnapshot, spec: ParamSpec): DiffRow {
  const fmt = (snap: ParamSnapshot) => `${snap.size.width}×${snap.size.height}`
  const leftMissing = has(left.unknown, 'width') || has(left.unknown, 'height')
  const rightMissing = has(right.unknown, 'width') || has(right.unknown, 'height')
  const leftText = leftMissing ? '' : fmt(left)
  const rightText = rightMissing ? '' : fmt(right)
  const base: DiffRow = {
    key: 'size',
    group: spec.group,
    labelKey: spec.labelKey,
    left: leftText,
    right: rightText,
    status: leftMissing || rightMissing ? 'missing' : (leftText === rightText ? 'same' : 'changed'),
  }
  if (base.status === 'missing') {
    base.detailKey = 'compareSideMissing'
    base.detailSide = leftMissing ? 'left' : 'right'
  }
  return base
}

function resolveStatus(spec: ParamSpec, left: ParamSnapshot, right: ParamSnapshot): DiffStatus | null {
  const leftValue = normalizeValue(spec, (left.params as Record<string, unknown>)[spec.key])
  const rightValue = normalizeValue(spec, (right.params as Record<string, unknown>)[spec.key])

  if (leftValue.invalid || rightValue.invalid) return 'invalid'

  // 模型能力表判定为不支持：即使数值不同也不应算作差异
  if (has(left.notApplicable, spec.key) || has(right.notApplicable, spec.key)) return 'not-applicable'

  // 未记录（v-router / 老 JSON）：missing ≠ changed，任一侧没记录就整行标 missing
  if (has(left.unknown, spec.key) || has(right.unknown, spec.key)) return 'missing'

  if (leftValue.unset && rightValue.unset) return 'same'
  if (leftValue.unset !== rightValue.unset) return 'unset-value'
  return leftValue.compare === rightValue.compare ? 'same' : 'changed'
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
    if (spec.kind === 'size') {
      const row = sizeRow(left, right, spec)
      rows.push(row)
      summary[row.status === 'changed' ? 'changed' : 'same'] += 1
      continue
    }

    const leftValue = normalizeValue(spec, (left.params as Record<string, unknown>)[spec.key])
    const rightValue = normalizeValue(spec, (right.params as Record<string, unknown>)[spec.key])

    let status = resolveStatus(spec, left, right)
    if (!status) status = 'same'
    if (!applicable(spec, left, right)) status = 'not-applicable'

    const row: DiffRow = {
      key: String(spec.key),
      group: spec.group,
      labelKey: spec.labelKey,
      left: leftValue.unset ? '' : leftValue.display,
      right: rightValue.unset ? '' : rightValue.display,
      status,
    }

    if (status === 'invalid') {
      row.detailKey = 'compareInvalidValue'
      row.detailSide = leftValue.invalid ? 'left' : 'right'
    }
    if (status === 'missing') {
      // 没记录的一侧显示「—」，不能拿 Pydantic 默认值冒充真实值
      if (has(left.unknown, String(spec.key))) row.left = ''
      if (has(right.unknown, String(spec.key))) row.right = ''
      row.detailKey = 'compareSideMissing'
      row.detailSide = has(left.unknown, String(spec.key)) ? 'left' : 'right'
    }
    if (status === 'not-applicable') {
      row.detailKey = 'compareSideNotApplicable'
      row.detailSide = has(left.notApplicable, String(spec.key)) ? 'left' : 'right'
    }
    if (spec.kind === 'seed' && status === 'same' && leftValue.unset && rightValue.unset) {
      row.detailKey = 'compareSeedRandom'
    }

    switch (status) {
      case 'changed': summary.changed += 1; break
      case 'unset-value': summary.unsetValue += 1; break
      case 'not-applicable': summary.notApplicable += 1; break
      case 'missing': summary.missing += 1; break
      case 'invalid': summary.invalid += 1; break
      default: summary.same += 1
    }

    rows.push(row)
  }

  return { rows, summary }
}

/** 只保留"有差异"的行（changed / unset-value / invalid），用于「只看差异」。 */
export function isDiffRow(row: DiffRow): boolean {
  return row.status === 'changed' || row.status === 'unset-value' || row.status === 'invalid'
}
