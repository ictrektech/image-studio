import type { ParamSpec } from './types'

/** 归一化结果：`compare` 为 null 表示"未设置"（参与折叠，不参与差异计数）。 */
export interface NormalizedValue {
  /** 展示串（已格式化，不含 i18n；unset 时为空串，由调用方渲染"—"）。 */
  display: string
  /** 比较用规范串；null = unset。 */
  compare: string | null
  unset: boolean
  invalid: boolean
}

const UNSET: NormalizedValue = { display: '', compare: null, unset: true, invalid: false }

const MAX_TEXT_DISPLAY = 160

/** 折空白：trim + 连续空白压成单空格（保留换行语义时单独处理，见 normalizeMultiline）。 */
function collapseSpaces(value: string): string {
  return value.trim().replace(/\s+/g, ' ')
}

/** prompt / negative_prompt：保留换行，去行尾空白，连续空行压成一个。 */
function normalizeMultiline(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** `a=1, b=2` 与 `b=2,a=1` 语义等价：拆成排序后的键值串比较。 */
function canonicalKvSet(value: string): string {
  const entries = value
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)
    .map(item => {
      const at = item.indexOf('=')
      const key = (at < 0 ? item : item.slice(0, at)).trim().toLowerCase()
      const val = at < 0 ? '' : item.slice(at + 1).trim().toLowerCase()
      return `${key}=${val}`
    })
  return entries.sort().join('\n')
}

function isUnsetRaw(spec: ParamSpec, raw: unknown): boolean {
  if (!spec.unsetValues) return false
  return spec.unsetValues.some(candidate => Object.is(candidate, raw))
}

function formatNumber(value: number, precision: number): string {
  if (precision <= 0) return String(Math.trunc(value))
  // toFixed 后再去掉无意义的尾随 0：7.00 → 7，7.50 → 7.5
  const fixed = value.toFixed(precision)
  return fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed
}

/**
 * 归一化单个参数值。顺序固定（见设计文档 4.2）：
 * 缺失 → 数值精度 → unset 折叠 → 布尔 → 枚举 → 文本 → 键值集合。
 */
export function normalizeValue(spec: ParamSpec, raw: unknown): NormalizedValue {
  // 1. 缺失：undefined/null 一律 unset，绝不折成 0
  if (raw === undefined || raw === null) return UNSET

  switch (spec.kind) {
    case 'int': {
      const num = Number(raw)
      if (!Number.isFinite(num)) return { display: String(raw), compare: null, unset: false, invalid: true }
      const value = Math.trunc(num)
      if (isUnsetRaw(spec, value)) return UNSET
      return { display: String(value), compare: String(value), unset: false, invalid: false }
    }
    case 'float': {
      const num = Number(raw)
      if (!Number.isFinite(num)) return { display: String(raw), compare: null, unset: false, invalid: true }
      const precision = spec.precision ?? 2
      if (isUnsetRaw(spec, num)) return UNSET
      const display = formatNumber(num, precision)
      return { display, compare: display, unset: false, invalid: false }
    }
    case 'bool': {
      if (typeof raw !== 'boolean') {
        if (raw === 'true' || raw === 1) raw = true
        else if (raw === 'false' || raw === 0) raw = false
        else return { display: String(raw), compare: null, unset: false, invalid: true }
      }
      if (isUnsetRaw(spec, raw)) return UNSET
      return { display: raw ? 'true' : 'false', compare: raw ? 'true' : 'false', unset: false, invalid: false }
    }
    case 'enum': {
      const value = String(raw).trim().toLowerCase()
      if (isUnsetRaw(spec, String(raw).trim()) || value === '') return UNSET
      return { display: value, compare: value, unset: false, invalid: false }
    }
    case 'kvset': {
      const value = String(raw).trim()
      if (!value) return UNSET
      return { display: value, compare: canonicalKvSet(value), unset: false, invalid: false }
    }
    case 'text': {
      const isMultiline = spec.key === 'prompt' || spec.key === 'negative_prompt'
      const value = isMultiline ? normalizeMultiline(String(raw)) : collapseSpaces(String(raw))
      // negative_prompt: '' 是真实值「无负向」，不能折叠成未设置（设计 §4.2 第 3 条）。
      if (value === '' && spec.key !== 'negative_prompt') return UNSET
      const display = value.length > MAX_TEXT_DISPLAY ? `${value.slice(0, MAX_TEXT_DISPLAY)}…` : value
      return { display, compare: value, unset: false, invalid: false }
    }
    case 'seed': {
      const num = Number(raw)
      if (!Number.isFinite(num)) return { display: String(raw), compare: null, unset: false, invalid: true }
      const value = Math.trunc(num)
      if (isUnsetRaw(spec, value) || value < 0) return UNSET
      return { display: String(value), compare: String(value), unset: false, invalid: false }
    }
    case 'size':
      // size 由 buildSizeRow 单独合成，不走这里
      return UNSET
    default:
      return { display: String(raw), compare: collapseSpaces(String(raw)), unset: false, invalid: false }
  }
}
