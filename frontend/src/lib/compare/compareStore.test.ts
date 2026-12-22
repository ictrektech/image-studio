import { beforeEach, describe, expect, it } from 'vitest'
import {
  addCompareTarget, clearComparePair, compareSelectedCount, isPicked, MAX_COMPARE_TARGETS,
  normalizeSelection, openCompareWithTargets, setCompareActive, setCompareBaseline, toggleCompareTarget,
} from './compareStore'
import type { CompareTarget } from './types'

const target = (n: number): CompareTarget => ({ jobId: `job_${n}`, filename: 'output.png' })

describe('compareStore selection', () => {
  beforeEach(() => clearComparePair())

  it('addCompareTarget dedupes and caps at the limit', () => {
    let list: CompareTarget[] = []
    for (let i = 0; i < MAX_COMPARE_TARGETS + 2; i += 1) list = addCompareTarget(list, target(i))
    expect(list).toHaveLength(MAX_COMPARE_TARGETS)
    expect(addCompareTarget(list, target(0))).toBe(list)
  })

  it('normalizeSelection clamps indices and keeps active different from baseline', () => {
    expect(normalizeSelection(0, 3, 4)).toEqual({ baseline: 0, active: 0 })
    expect(normalizeSelection(1, 5, 2)).toEqual({ baseline: 0, active: 0 })
    expect(normalizeSelection(3, 0, 0)).toEqual({ baseline: 0, active: 1 })
    expect(normalizeSelection(3, 1, 1)).toEqual({ baseline: 1, active: 0 })
    expect(normalizeSelection(3, 9, 1)).toEqual({ baseline: 2, active: 1 })
  })

  it('ignores NaN and fractional indices in normalizeSelection', () => {
    expect(normalizeSelection(3, Number.NaN, Number.NaN)).toEqual({ baseline: 0, active: 1 })
    expect(normalizeSelection(3, 1.9, 2.9)).toEqual({ baseline: 1, active: 2 })
  })

  it('toggles targets and keeps the baseline valid when removing', () => {
    toggleCompareTarget(target(0))
    toggleCompareTarget(target(1))
    toggleCompareTarget(target(2))
    expect(compareSelectedCount()).toBe(3)
    expect(isPicked('job_1', 'output.png')).toBe(true)

    // 移除基准前面的图：基准与对比对象一起前移
    toggleCompareTarget(target(0))
    expect(compareSelectedCount()).toBe(2)
    expect(isPicked('job_0', 'output.png')).toBe(false)
    expect(isPicked('job_2', 'output.png')).toBe(true)
  })

  it('switches baseline and moves active off the new baseline', () => {
    for (const n of [0, 1, 2]) toggleCompareTarget(target(n))
    setCompareActive(2)
    setCompareBaseline(2)
    expect(isPicked('job_2', 'output.png')).toBe(true)
    setCompareBaseline(0)
    // 基准切换后，再点当前基准不能设为对比对象
    setCompareActive(0)
    expect(compareSelectedCount()).toBe(3)
  })

  it('opens compare with selected targets, deduplicated and capped', () => {
    openCompareWithTargets([target(0), target(1), target(1)])
    expect(compareSelectedCount()).toBe(2)
    expect(isPicked('job_0', 'output.png')).toBe(true)
    expect(isPicked('job_1', 'output.png')).toBe(true)

    openCompareWithTargets(Array.from({ length: MAX_COMPARE_TARGETS + 2 }, (_, i) => target(i)))
    expect(compareSelectedCount()).toBe(MAX_COMPARE_TARGETS)
  })
})
