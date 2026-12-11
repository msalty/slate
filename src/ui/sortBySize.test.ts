/**
 * Sorting by size: largest first, in the note list and in Files.
 *
 * A note's size is what it takes on disk, so it is counted in UTF-8 bytes,
 * not in characters, and an encrypted note's is its ciphertext's.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { utf8Length } from '../core/util'

type Vault = typeof import('../core/vault')
type State = typeof import('./state')
type Settings = typeof import('../core/settings')

let seq = 0

async function fresh(): Promise<{ v: Vault; st: State; s: Settings }> {
  vi.resetModules()
  ;(globalThis as { __SLATE_DB__?: string }).__SLATE_DB__ = `slate-sortsize-${++seq}`
  const v = await import('../core/vault')
  await v.initVault()
  const s = await import('../core/settings')
  const st = await import('./state')
  return { v, st, s }
}

const titles = (st: State) => st.visibleNotes.value.map((n) => n.title)

describe('sorting the note list by size', () => {
  beforeEach(() => {
    seq++
  })

  it('puts the largest note first, and reads straight down with no date groups', async () => {
    const { v, st, s } = await fresh()
    await v.createNote('', 'Small', 'tiny\n')
    await v.createNote('', 'Large', 'x'.repeat(5000))
    await v.createNote('', 'Medium', 'y'.repeat(500))
    s.update({ sortBy: 'size' })
    expect(titles(st)).toEqual(['Large', 'Medium', 'Small'])
    expect(st.sections.value.map((x) => x.title)).toEqual([''])
    const sizes = st.visibleNotes.value.map((n) => n.size)
    expect(sizes).toEqual([...sizes].sort((a, b) => b - a))
  })

  it('keeps pinned notes on top, sorted by size among themselves', async () => {
    const { v, st, s } = await fresh()
    await v.createNote('', 'Big', 'x'.repeat(4000))
    await v.createNote('', 'Pinned small', '---\npinned: true\n---\nhi\n')
    await v.createNote('', 'Pinned large', `---\npinned: true\n---\n${'z'.repeat(3000)}\n`)
    s.update({ sortBy: 'size' })
    expect(titles(st)).toEqual(['Pinned large', 'Pinned small', 'Big'])
    expect(st.sections.value.map((x) => [x.title, x.items.map((n) => n.title)])).toEqual([
      ['Pinned', ['Pinned large', 'Pinned small']],
      ['Notes', ['Big']],
    ])
  })

  it('counts bytes, so a note in another script is as big as it is on disk', async () => {
    const { v, st, s } = await fresh()
    // Same number of characters; the second takes three bytes for each.
    await v.createNote('', 'Latin', 'a'.repeat(100))
    await v.createNote('', 'Kana', 'あ'.repeat(100))
    s.update({ sortBy: 'size' })
    expect(titles(st)).toEqual(['Kana', 'Latin'])
    expect(st.visibleNotes.value[0].size).toBe(300)
  })

  it('goes back to date groups when sorted by date again', async () => {
    const { v, st, s } = await fresh()
    await v.createNote('', 'One', 'a')
    s.update({ sortBy: 'size' })
    s.update({ sortBy: 'mtime' })
    expect(st.sections.value.map((x) => x.title)).toEqual(['Today'])
  })
})

describe('sorting Files', () => {
  beforeEach(() => {
    seq++
  })

  it('by size, largest first', async () => {
    const { v, st, s } = await fresh()
    await v.addAttachment(new Blob(['x'.repeat(10)], { type: 'image/png' }), 'attachments/small.png')
    await v.addAttachment(new Blob(['x'.repeat(9000)], { type: 'image/png' }), 'attachments/big.png')
    await v.addAttachment(new Blob(['x'.repeat(800)], { type: 'image/png' }), 'attachments/mid.png')
    st.setScope({ kind: 'files' })
    s.update({ sortBy: 'size' })
    expect(st.fileList.value.map((f) => f.path)).toEqual([
      'attachments/big.png',
      'attachments/mid.png',
      'attachments/small.png',
    ])
  })

  it('by name, which is what Title means for a file', async () => {
    const { v, st, s } = await fresh()
    const png = new Blob(['x'], { type: 'image/png' })
    await v.addAttachment(png, 'receipts/b.png')
    await v.addAttachment(png, 'attachments/c.png')
    await v.addAttachment(png, 'attachments/a.png')
    st.setScope({ kind: 'files' })
    s.update({ sortBy: 'title' })
    expect(st.fileList.value.map((f) => f.path)).toEqual(['attachments/a.png', 'receipts/b.png', 'attachments/c.png'])
  })

  it('still narrows by what is typed, in the chosen order', async () => {
    const { v, st, s } = await fresh()
    await v.addAttachment(new Blob(['x'.repeat(10)], { type: 'image/png' }), 'attachments/chart-small.png')
    await v.addAttachment(new Blob(['x'.repeat(900)], { type: 'image/png' }), 'attachments/chart-big.png')
    await v.addAttachment(new Blob(['x'.repeat(5000)], { type: 'image/png' }), 'attachments/photo.png')
    st.setScope({ kind: 'files' })
    s.update({ sortBy: 'size' })
    st.query.value = 'chart'
    expect(st.fileList.value.map((f) => f.path)).toEqual(['attachments/chart-big.png', 'attachments/chart-small.png'])
  })
})

describe('utf8Length', () => {
  it('counts as UTF-8 does', () => {
    for (const t of ['', 'abc', 'café', 'あいう', 'a😀b', '👩‍👩‍👧', '\ud800 lone', 'x\udc00'])
      expect(utf8Length(t)).toBe(new TextEncoder().encode(t).length)
  })
})
