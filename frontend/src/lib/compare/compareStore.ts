import { useSyncExternalStore } from 'react'
import type { GeneratePayload } from '../../api/client'
import type { CompareMode, CompareTarget } from './types'

export const MAX_COMPARE_TARGETS = 6

export interface PendingReuse {
  patch: Partial<GeneratePayload>
  modelKey: string
  modelVariant: string
  sourceJobId: string
  /** 单调递增：GeneratePage 用它判断"有新 patch"，避免 payload 变化时重复应用。 */
  nonce: number
}

export interface CompareState {
  targets: CompareTarget[]
  /** 基准图在 targets 中的下标 */
  baseline: number
  /** 舞台上与基准对比的图在 targets 中的下标 */
  active: number
  open: boolean
  mode: CompareMode
  pendingReuse: PendingReuse | null
}

const HASH_PREFIX = '#compare'

let nonce = 0
let state: CompareState = {
  targets: [], baseline: 0, active: 0, open: false, mode: 'wipe', pendingReuse: null,
}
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

// ── 选择与基准的纯函数（供测试） ──────────────────────────────────────────

export function sameTarget(a: CompareTarget | undefined, b: CompareTarget): boolean {
  return !!a && a.jobId === b.jobId && a.filename === b.filename
}

/** 把基准/对比对象下标收进合法范围；只有一张时两者相同。 */
export function normalizeSelection(count: number, baseline: number, active: number): { baseline: number; active: number } {
  if (count <= 0) return { baseline: 0, active: 0 }
  const clamp = (value: number, fallback: number) => {
    if (!Number.isFinite(value)) return fallback
    return Math.min(Math.max(0, Math.trunc(value)), count - 1)
  }
  const base = clamp(baseline, 0)
  if (count === 1) return { baseline: base, active: base }
  let next = clamp(active, base === 0 ? 1 : 0)
  if (next === base) next = base === 0 ? 1 : 0
  return { baseline: base, active: next }
}

export function addCompareTarget(targets: CompareTarget[], target: CompareTarget): CompareTarget[] {
  if (targets.some(item => sameTarget(item, target))) return targets
  if (targets.length >= MAX_COMPARE_TARGETS) return targets
  return [...targets, target]
}

// ── hash 同步（#compare?item=<jobId>/<filename>&…&base=0&active=1&mode=wipe）──

function encodeTarget(target: CompareTarget): string {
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
  for (const target of state.targets) params.append('item', encodeTarget(target))
  params.set('base', String(state.baseline))
  params.set('active', String(state.active))
  params.set('mode', state.mode)
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${HASH_PREFIX}?${params.toString()}`)
}

function parseIndex(raw: string | null, fallback: number): number {
  if (raw === null || raw.trim() === '') return fallback
  const value = Number(raw)
  return Number.isInteger(value) ? value : fallback
}

function readHash(): { targets: CompareTarget[]; baseline: number; active: number; mode: CompareMode; hasSelection: boolean } {
  const empty = { targets: [], baseline: 0, active: 0, mode: 'wipe' as CompareMode, hasSelection: false }
  if (typeof window === 'undefined' || !window.location.hash.startsWith(HASH_PREFIX)) return empty
  const raw = window.location.hash.slice(HASH_PREFIX.length)
  const params = new URLSearchParams(raw.startsWith('?') ? raw.slice(1) : raw)
  const items = params.getAll('item').map(decodeTarget).filter((target): target is CompareTarget => !!target)
  // 兼容旧版 left/right 两个参数的链接
  const legacy = [decodeTarget(params.get('left') || ''), decodeTarget(params.get('right') || '')]
    .filter((target): target is CompareTarget => !!target)
  let targets: CompareTarget[] = []
  for (const target of (items.length ? items : legacy)) targets = addCompareTarget(targets, target)
  const mode = (params.get('mode') as CompareMode) || 'wipe'
  const selection = normalizeSelection(
    targets.length,
    parseIndex(params.get('base'), 0),
    parseIndex(params.get('active'), 1),
  )
  return { targets, ...selection, mode, hasSelection: targets.length >= 2 }
}

/** 页面加载时若 URL 带对比参数，直接打开对比视图。 */
export function initCompareFromHash() {
  const { targets, baseline, active, mode, hasSelection } = readHash()
  if (!hasSelection) return
  state = { ...state, targets, baseline, active, mode, open: true }
  emit()
}

// ── 操作 ──────────────────────────────────────────────────────────────────

function removeAt(index: number) {
  const next = state.targets.filter((_, i) => i !== index)
  let baseline = state.baseline
  let active = state.active
  if (index < baseline) baseline -= 1
  if (index < active) active -= 1
  setState({
    targets: next,
    ...normalizeSelection(next.length, baseline, active),
    ...(next.length < 2 ? { open: false } : {}),
  })
}

/** 勾选/取消勾选：再点已选项即移除；最多选 MAX_COMPARE_TARGETS 张，按选择顺序保存。 */
export function toggleCompareTarget(target: CompareTarget) {
  const index = state.targets.findIndex(item => sameTarget(item, target))
  if (index >= 0) {
    removeAt(index)
    return
  }
  const next = addCompareTarget(state.targets, target)
  if (next === state.targets) return
  setState({ targets: next, ...normalizeSelection(next.length, state.baseline, state.active) })
}

/** 追加一张图（来自生成页/矩阵网格「加入对比」）。 */
export function pushCompareTarget(target: CompareTarget) {
  const next = addCompareTarget(state.targets, target)
  if (next === state.targets) return
  setState({ targets: next, ...normalizeSelection(next.length, state.baseline, state.active) })
}

export function setCompareBaseline(index: number) {
  setState(normalizeSelection(state.targets.length, index, state.active))
}

export function setCompareActive(index: number) {
  if (index === state.baseline || index < 0 || index >= state.targets.length) return
  setState({ active: index })
}

/** 当前已选数量（0–6）；模块级读取，供 push 之后立即判断。 */
export function compareSelectedCount(): number {
  return state.targets.length
}

export function isPicked(jobId: string, filename: string): boolean {
  return state.targets.some(target => target.jobId === jobId && target.filename === filename)
}

export function swapCompareSides() {
  if (state.targets.length < 2) return
  setState({ baseline: state.active, active: state.baseline })
}

export function clearComparePair() {
  setState({ targets: [], baseline: 0, active: 0 })
}

export function setCompareMode(mode: CompareMode) {
  setState({ mode })
}

export function openCompare() {
  if (state.targets.length < 2) return
  setState({ open: true })
}

/** 用一组选中图片直接打开对比（矩阵网格多选后调用）。 */
export function openCompareWithTargets(targets: CompareTarget[]) {
  let next: CompareTarget[] = []
  for (const target of targets) next = addCompareTarget(next, target)
  if (next.length < 2) return
  setState({ targets: next, ...normalizeSelection(next.length, 0, 1), open: true })
}

/** 关闭对比视图同时清空已选：再次打开对比或从生成页「加入对比」都从头开始，不残留上次的选中。 */
export function closeCompare() {
  setState({ open: false, targets: [], baseline: 0, active: 0 })
}

/** 从对比视图发起"用这组参数"：由 App 渲染的 GeneratePage 消费。 */
export function requestReuse(patch: Partial<GeneratePayload>, modelKey: string, modelVariant: string, sourceJobId: string) {
  nonce += 1
  setState({ pendingReuse: { patch, modelKey, modelVariant, sourceJobId, nonce }, open: false, targets: [], baseline: 0, active: 0 })
}

export function consumeReuse(reuseNonce: number) {
  if (state.pendingReuse?.nonce !== reuseNonce) return
  setState({ pendingReuse: null })
}
