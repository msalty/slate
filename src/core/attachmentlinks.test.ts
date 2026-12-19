/**
 * Where a plain `[[link]]` to a file goes.
 *
 * A wikilink to an attachment used to be read as a link to a note: by full path
 * it opened the file as if it were a note, an empty editor, and by bare
 * filename it was "broken" and offered to create a note of that name. These run
 * against a real vault and check that it resolves to the file the same way the
 * same file embedded does.
 */

import { describe, expect, it, vi } from 'vitest'

type Vault = typeof import('./vault')

let seq = 0

async function fresh(): Promise<Vault> {
  vi.resetModules()
  ;(globalThis as { __SLATE_DB__?: string }).__SLATE_DB__ = `slate-attlinks-${++seq}`
  const vault = await import('./vault')
  await vault.initVault()
  return vault
}

async function file(v: Vault, path: string): Promise<string> {
  return v.addAttachment(new Blob(['x'], { type: 'application/pdf' }), path)
}

const PDF = 'attachments/2025-10-28 - Inspection.pdf'

describe('wikilinks to attachments', () => {
  it('resolves a full path to the file', async () => {
    const v = await fresh()
    const path = await file(v, PDF)
    expect(v.resolveLinkFrom(PDF, 'Car.md')).toBe(path)
    expect(v.isAttachment(path)).toBe(true)
  })

  it('resolves a bare filename to the file, wherever it is', async () => {
    const v = await fresh()
    const path = await file(v, PDF)
    expect(v.resolveLinkFrom('2025-10-28 - Inspection.pdf', 'Car.md')).toBe(path)
    expect(v.resolveLinkFrom('2025-10-28 - inspection.PDF', 'Car.md')).toBe(path)
  })

  it('resolves relative to the note the link is written in', async () => {
    const v = await fresh()
    const path = await file(v, 'Cars/scans/invoice.pdf')
    expect(v.resolveLinkFrom('scans/invoice.pdf', 'Cars/Honda.md')).toBe(path)
  })

  it('prefers the file to a note that happens to share its name', async () => {
    const v = await fresh()
    const path = await file(v, PDF)
    await v.createNote('', '2025-10-28 - Inspection.pdf', '# 2025-10-28 - Inspection.pdf\n')
    expect(v.resolveLinkFrom('2025-10-28 - Inspection.pdf', 'Car.md')).toBe(path)
  })

  it('leaves links to notes alone', async () => {
    const v = await fresh()
    await file(v, PDF)
    const note = await v.createNote('', 'Car', '# Car\n')
    expect(v.resolveLinkFrom('Car', 'Other.md')).toBe(note)
    expect(v.isAttachment(note)).toBe(false)
    expect(v.resolveLinkFrom('Nowhere', 'Other.md')).toBeUndefined()
  })

  it('does not resolve a file that has been deleted', async () => {
    const v = await fresh()
    const path = await file(v, PDF)
    await v.deleteFile(path)
    expect(v.resolveLinkFrom(PDF, 'Car.md')).toBeUndefined()
  })
})
