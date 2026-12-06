/**
 * New notes nobody wrote in: they go when they are left, they stay the moment
 * anything is in them, and they never reach the server while they are empty.
 */

import { describe, expect, it, vi } from 'vitest'
import { MemoryAdapter, MemoryServer } from '../adapters/memory'

let seq = 0

async function fresh() {
  vi.resetModules()
  ;(globalThis as { __SLATE_DB__?: string }).__SLATE_DB__ = `slate-provisional-${++seq}`
  const vault = await import('./vault')
  const provisional = await import('./provisional')
  await vault.initVault()
  return { vault, provisional }
}

/** The same database, opened again — what a restart does. */
async function restart() {
  vi.resetModules()
  const vault = await import('./vault')
  const provisional = await import('./provisional')
  await vault.initVault()
  return { vault, provisional }
}

describe('a new note nobody wrote in', () => {
  it('goes when it is left untouched — and not to Deleted', async () => {
    const { vault, provisional } = await fresh()
    const p = await vault.createNote('', vault.UNTITLED, '')
    provisional.holdProvisional(p)

    expect(await provisional.settleProvisional(p)).toBe(true)
    expect(vault.exists(p)).toBe(false)
    expect(vault.notes.value.map((n) => n.path)).not.toContain(p)
    expect(vault.trashFiles.value).toEqual([])
    // Its name is free again, so the next new note is Untitled, not Untitled 2.
    expect(await vault.createNote('', vault.UNTITLED, '')).toBe(p)
  })

  it('counts a template as untouched — it is what the note was made with', async () => {
    const { vault, provisional } = await fresh()
    const p = await vault.createNote('Meetings', vault.UNTITLED, '# Meeting\n\n## Attendees\n\n')
    provisional.holdProvisional(p)

    expect(await provisional.settleProvisional(p)).toBe(true)
    expect(vault.exists(p)).toBe(false)
  })

  it('stays once anything is written in it', async () => {
    const { vault, provisional } = await fresh()
    const p = await vault.createNote('', vault.UNTITLED, '')
    provisional.holdProvisional(p)
    await vault.saveNote(p, 'Milk\n')

    expect(await provisional.settleProvisional(p)).toBe(false)
    expect(vault.getText(p)).toBe('Milk\n')
  })

  it('goes if what was written is taken out again before it is left', async () => {
    const { vault, provisional } = await fresh()
    const p = await vault.createNote('', vault.UNTITLED, '')
    provisional.holdProvisional(p)
    await vault.saveNote(p, 'x')
    await vault.saveNote(p, '')

    expect(await provisional.settleProvisional(p)).toBe(true)
    expect(vault.exists(p)).toBe(false)
  })

  it('stays once it has been given a name', async () => {
    const { vault, provisional } = await fresh()
    const p = await vault.createNote('', vault.UNTITLED, '')
    provisional.holdProvisional(p)
    const named = await vault.renameNote(p, 'Groceries')

    expect(await provisional.settleProvisional(named)).toBe(false)
    expect(await provisional.settleProvisional(p)).toBe(false)
    expect(vault.exists(named)).toBe(true)
  })

  it('leaves an empty note alone that was never held', async () => {
    const { vault, provisional } = await fresh()
    const p = await vault.createNote('', 'Placeholder', '')

    expect(await provisional.settleProvisional(p)).toBe(false)
    expect(vault.exists(p)).toBe(true)
  })

  it('goes at the next start when the app was closed on it', async () => {
    const first = await fresh()
    const empty = await first.vault.createNote('', first.vault.UNTITLED, '')
    first.provisional.holdProvisional(empty)
    const written = await first.vault.createNote('', 'Second', '')
    first.provisional.holdProvisional(written)
    await first.vault.saveNote(written, 'Something\n')
    // Let the record of what was held reach the database.
    await new Promise((r) => setTimeout(r, 20))

    const { vault, provisional } = await restart()
    expect(vault.exists(empty)).toBe(true)

    expect(await provisional.sweepProvisional()).toBe(1)
    expect(vault.exists(empty)).toBe(false)
    expect(vault.getText(written)).toBe('Something\n')
    // And only once: the list is cleared behind it.
    expect(await provisional.sweepProvisional()).toBe(0)
  })
})

describe('sync and a new note nobody wrote in', () => {
  it('does not send it up until something is written in it', async () => {
    const { vault, provisional } = await fresh()
    const sync = await import('./sync')
    const server = new MemoryServer()
    sync.setAdapter(new MemoryAdapter(server))

    const p = await vault.createNote('', vault.UNTITLED, '')
    provisional.holdProvisional(p)
    await sync.sync()
    expect(server.files.has(p)).toBe(false)

    await vault.saveNote(p, 'Now it is a note\n')
    await sync.sync()
    expect(await server.readText(p)).toBe('Now it is a note\n')
  })

  it('leaves nothing behind, here or there, when it goes before a sync', async () => {
    const { vault, provisional } = await fresh()
    const sync = await import('./sync')
    const server = new MemoryServer()
    sync.setAdapter(new MemoryAdapter(server))

    const p = await vault.createNote('', vault.UNTITLED, '')
    provisional.holdProvisional(p)
    await sync.sync()
    await provisional.settleProvisional(p)
    await sync.sync()

    expect(server.files.has(p)).toBe(false)
    expect(vault.getRaw(p)).toBeUndefined()
  })
})
