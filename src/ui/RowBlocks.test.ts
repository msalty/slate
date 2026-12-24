import { describe, expect, it } from 'vitest'
import { BLOCK_ROWS, blocksOf } from './RowBlocks'

describe('blocksOf', () => {
  it('keeps every row once, in order', () => {
    for (const n of [0, 1, BLOCK_ROWS, BLOCK_ROWS + 1, 1234]) {
      const items = Array.from({ length: n }, (_, i) => i)
      const blocks = blocksOf(items)
      expect(blocks.flat()).toEqual(items)
      expect(blocks.every((b) => b.length > 0 && b.length <= BLOCK_ROWS)).toBe(true)
    }
  })
})
