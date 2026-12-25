import { describe, expect, it } from 'vitest'
import { filterModelEntries, paginateEntries, sortReadyFirst } from './modelCards'

const item = (name: string, ready: boolean) => ({ name, ready })

describe('model card helpers', () => {
  it('filters by trimmed case-insensitive query', () => {
    const entries = [item('Qwen Image', true), item('SD Turbo', false)]
    const text = (entry: { name: string }) => entry.name
    expect(filterModelEntries(entries, '  qwen ', text)).toEqual([entries[0]])
    expect(filterModelEntries(entries, 'MISSING', text)).toEqual([])
    expect(filterModelEntries(entries, '   ', text)).toBe(entries)
  })

  it('sorts ready first and keeps order within groups', () => {
    const entries = [item('a', false), item('b', true), item('c', false), item('d', true)]
    expect(sortReadyFirst(entries, entry => entry.ready).map(entry => entry.name)).toEqual(['b', 'd', 'a', 'c'])
  })

  it('paginates, clamps page and handles empty input', () => {
    const entries = Array.from({ length: 5 }, (_, i) => i)
    expect(paginateEntries(entries, 1, 2)).toEqual({ page: 1, totalPages: 3, items: [0, 1] })
    expect(paginateEntries(entries, 3, 2)).toEqual({ page: 3, totalPages: 3, items: [4] })
    expect(paginateEntries(entries, 9, 2)).toEqual({ page: 3, totalPages: 3, items: [4] })
    expect(paginateEntries(entries, 0, 2)).toEqual({ page: 1, totalPages: 3, items: [0, 1] })
    expect(paginateEntries([], 2, 2)).toEqual({ page: 1, totalPages: 1, items: [] })
  })
})
