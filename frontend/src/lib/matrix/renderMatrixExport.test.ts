import { describe, expect, it } from 'vitest'
import { wrapText } from './renderMatrixExport'

const ctx = {
  measureText: (value: string) => ({ width: Array.from(value).length * 10 }) as TextMetrics,
} as unknown as CanvasRenderingContext2D

describe('wrapText', () => {
  it('keeps short text on one line', () => {
    expect(wrapText(ctx, 'SD 1.5', 100, 2)).toEqual(['SD 1.5'])
  })

  it('limits lines and adds an ellipsis', () => {
    expect(wrapText(ctx, 'abcdefghij', 35, 2)).toEqual(['abc', 'de…'])
  })

  it('clips a single line with an ellipsis', () => {
    expect(wrapText(ctx, 'abcdefghij', 35, 1)).toEqual(['ab…'])
  })
})
