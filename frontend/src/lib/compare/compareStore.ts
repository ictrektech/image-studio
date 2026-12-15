import { useSyncExternalStore } from 'react'
import type { GeneratePayload } from '../../api/client'
import type { CompareMode, ComparePair, CompareTarget } from './types'

export interface PendingReuse {
  patch: Partial<GeneratePayload>
  modelKey: string
  modelVariant: string
  sourceJobId: string
  /** 单调递增：GeneratePage 用它判断"有新 patch"，避免 payload 变化时重复应用。 */
  nonce: number
}

interface CompareState {
  pair: ComparePair
  open: boolean
  mode: CompareMode
  pendingReuse: PendingReuse | null
}

const HASH_PREFIX = '#compare'

let nonce = 0
let state: CompareState = { pair: {}, open: false, mode: 'wipe', pendingReuse: null }
const listeners = new Set<() => void>()

function emit() {
  for (const listener of listeners) listener()
}

function setState(patch: Partial<CompareState>) {
  state = { ...state, ...patch }
  syncHash()
  emit()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useCompareState(): CompareState {
  return useSyncExternalStore(subscribe, () => state, () => state)
}

// ── hash 同步（#compare?left=<jobId>/<filename>&right=…&mode=wipe）────────────

function encodeTarget(target?: CompareTarget): string {
  if (!target) return ''
  return [target.jobId, target.filename].map(part => encodeURIComponent(part)).join('/')
}

function decodeTarget(raw: string): CompareTarget | undefined {
  const slash = raw.indexOf('/')
  if (slash <= 0) return undefined
  const jobId = decodeURIComponent(raw.slice(0, slash))
  const filename = decodeURIComponent(raw.slice(slash + 1))
  if (!jobId || !filename) return undefined
  return { jobId, filename }
}

function syncHash() {
  if (typeof window === 'undefined') return
  if (!state.open) {
    if (window.location.hash.startsWith(HASH_PREFIX)) {
      window.history.replaceState(null, '', window.location.pathname + window.location.search)
    }
    return
  }
  const params = new URLSearchParams()
  const left = encodeTarget(state.pair.left)
  const right = encodeTarget(state.pair.right)
  if (left) params.set('left', left)
  if (right) params.set('right', right)
  params.set('mode', state.mode)
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${HASH_PREFIX}?${params.toString()}`)
}

function readHash(): { pair: ComparePair; mode: CompareMode; hasPair: boolean } {
  const empty = { pair: {}, mode: 'wipe' as CompareMode, hasPair: false }
  if (typeof window === 'undefined' || !window.location.hash.startsWith(HASH_PREFIX)) return empty
  const raw = window.location.hash.slice(HASH_PREFIX.length)
  const params = new URLSearchParams(raw.startsWith('?') ? raw.slice(1) : raw)
  const left = decodeTarget(params.get('left') || '')
  const right = decodeTarget(params.get('right') || '')
  const mode = (params.get('mode') as CompareMode) || 'wipe'
  return { pair: { left, right }, mode, hasPair: !!(left || right) }
}

/** 页面加载时若 URL 带对比参数，直接打开对比视图。 */
export function initCompareFromHash() {
  const { pair, mode, hasPair } = readHash()
  if (!hasPair) return
  state = { ...state, pair, mode, open: true }
  emit()
}

// ── 操作 ──────────────────────────────────────────────────────────────────

export function setCompareSide(side: 'left' | 'right', target: CompareTarget | undefined) {
  setState({ pair: { ...state.pair, [side]: target } })
}

/** 追加一侧：左侧空位优先，两侧都满时覆盖右侧（配合"最多选 2 张"的交互）。 */
export function pushCompareTarget(target: CompareTarget) {
  const { left, right } = state.pair
  if (!left) return setCompareSide('left', target)
  if (left.jobId === target.jobId && left.filename === target.filename) return
  if (!right) return setCompareSide('right', target)
  setCompareSide('right', target)
}

const sameTarget = (a: CompareTarget | undefined, b: CompareTarget) =>
  !!a && a.jobId === b.jobId && a.filename === b.filename

/** 勾选/取消勾选：再点已选项即取消，取消左侧时右侧顶上来（保持"最多 2 张"）。 */
export function toggleCompareTarget(target: CompareTarget) {
  const { left, right } = state.pair
  if (sameTarget(left, target)) {
    setState({ pair: { left: right, right: undefined } })
    return
  }
  if (sameTarget(right, target)) {
    setState({ pair: { left, right: undefined } })
    return
  }
  if (!left) return setState({ pair: { left: target, right } })
  setState({ pair: { left, right: target } })
}

/** 当前已选数量（0–2）；模块级读取，供 push 之后立即判断是否已满。 */
export function compareSelectedCount(): number {
  return (state.pair.left ? 1 : 0) + (state.pair.right ? 1 : 0)
}

export function swapCompareSides() {
  setState({ pair: { left: state.pair.right, right: state.pair.left } })
}

export function clearComparePair() {
  setState({ pair: {} })
}

export function setCompareMode(mode: CompareMode) {
  setState({ mode })
}

export function openCompare() {
  if (!state.pair.left || !state.pair.right) return
  setState({ open: true })
}

/** 关闭对比视图同时清空已选：再次打开对比或从生成页「加入对比」都从头开始，不残留上次的选中。 */
export function closeCompare() {
  setState({ open: false, pair: {} })
}

/** 从对比视图发起"用这组参数"：由 App 渲染的 GeneratePage 消费。 */
export function requestReuse(patch: Partial<GeneratePayload>, modelKey: string, modelVariant: string, sourceJobId: string) {
  nonce += 1
  setState({ pendingReuse: { patch, modelKey, modelVariant, sourceJobId, nonce }, open: false, pair: {} })
}

export function consumeReuse(reuseNonce: number) {
  if (state.pendingReuse?.nonce !== reuseNonce) return
  setState({ pendingReuse: null })
}
