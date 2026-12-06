/**
 * Encrypted notes edited on two devices (docs/encryption.md §8.1): merged by
 * what they say while unlocked, line by line as stored while locked, and kept
 * encrypted either way, conflict copies included.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryAdapter, MemoryServer } from '../adapters/memory'

const FAST = { argon2: { m: 64, t: 1, p: 1 } }

type Device = {
  vault: typeof import('./vault')
  sync: typeof import('./sync')
  enc: typeof import('./encryption')
  sealed: typeof import('./sealed')
}

let seq = 0
const stops: Array<() => void> = []

afterEach(() => {
  for (const stop of stops.splice(0)) stop()
})

async function makeDevice(name: string, server: MemoryServer): Promise<Device> {
  vi.resetModules()
  ;(globalThis as { __SLATE_DB__?: string }).__SLATE_DB__ = `slate-encsync-${name}-${++seq}`
  const vault = await import('./vault')
  const sync = await import('./sync')
  const devices = await import('./devices')
  const vaults = await import('./vaults')
  const d: Device = { vault, sync, enc: await import('./encryption'), sealed: await import('./sealed') }
  vaults.activeVaultId.value = `${name}-${seq}`
  devices.setLocalDevice(`id-${name}`, name)
  await vault.initVault()
  sync.setAdapter(new MemoryAdapter(server))
  sync.setDeviceLabel(name)
  stops.push(await d.enc.startEncryption())
  return d
}

const NOTE = `---
tags: [finance]
---
# Taxes

First paragraph.

Middle paragraph.

Last paragraph.
`

/** Two devices with one encrypted note, both unlocked, both in sync. */
async function pair() {
  const server = new MemoryServer()
  const a = await makeDevice('a', server)
  const pending = await a.enc.prepareEncryption('pw', FAST)
  await pending.finish()
  const path = await a.vault.createNote('', 'Taxes', NOTE)
  await a.vault.setNoteEncrypted(path, true)
  await a.sync.sync()
  const b = await makeDevice('b', server)
  await b.sync.sync()
  await b.enc.unlockVault({ password: 'pw' })
  await b.sealed.whenOpened()
  expect(b.vault.getText(path)).toBe(NOTE)
  return { a, b, path }
}

const stored = (d: Device, path: string) => d.vault.getRaw(path)!.text!
const conflictCopies = (d: Device) =>
  d.vault.notes.value.map((n) => n.path).filter((p) => /conflict/i.test(p))

describe('merging an encrypted note edited on two devices', () => {
  it('while unlocked, merges what they say and stays encrypted', async () => {
    const { a, b, path } = await pair()
    await a.vault.editNote(path, (t) => t.replace('First paragraph.', 'First, edited on a.'))
    await b.vault.editNote(path, (t) => t.replace('Last paragraph.', 'Last, edited on b.'))
    await a.sync.sync()
    await b.sync.sync()
    await b.sealed.whenOpened()

    expect(conflictCopies(b)).toEqual([])
    expect(stored(b, path)).toMatch(/^---\ntags: \[finance\]\n---\n```slate-encrypted\n/)
    expect(stored(b, path)).not.toContain('edited')
    const text = b.vault.getText(path)!
    expect(text).toContain('First, edited on a.')
    expect(text).toContain('Last, edited on b.')

    await a.sync.sync()
    await a.sealed.whenOpened()
    expect(a.vault.getText(path)).toBe(text)
  })

  it('while locked, merges a property changed on one side with the body changed on the other', async () => {
    const { a, b, path } = await pair()
    await b.enc.lockVault()
    await b.vault.editNote(path, (t) => t.replace('tags: [finance]', 'tags: [finance, filed]'))
    await a.vault.editNote(path, (t) => t.replace('Middle paragraph.', 'Middle, edited on a.'))
    await a.sync.sync()
    await b.sync.sync()

    expect(conflictCopies(b)).toEqual([])
    expect(b.vault.getEntry(path)!.tags.sort()).toEqual(['filed', 'finance'])
    await b.enc.unlockVault({ password: 'pw' })
    await b.sealed.whenOpened()
    expect(b.vault.getText(path)).toContain('Middle, edited on a.')
    expect(b.vault.getText(path)).toContain('tags: [finance, filed]')
  })

  it('keeps an encrypted conflict copy for overlapping edits, readable once unlocked', async () => {
    const { a, b, path } = await pair()
    await a.vault.editNote(path, (t) => t.replace('Middle paragraph.', 'Middle according to a.'))
    await b.vault.editNote(path, (t) => t.replace('Middle paragraph.', 'Middle according to b.'))
    await a.sync.sync()
    await b.sync.sync()
    await b.sealed.whenOpened()

    const [copy] = conflictCopies(b)
    expect(copy).toBeTruthy()
    const raw = stored(b, copy)
    expect(raw).toMatch(/^---\nconflict-of: "Taxes\.md"\nconflict-at: [^\n]+\n---\n```slate-encrypted\n/)
    expect(raw).not.toContain('according')
    expect(b.vault.getText(copy)).toContain('Middle according to a.')
    expect(b.vault.getText(path)).toContain('Middle according to b.')
    expect(b.vault.getEntry(copy)!.encrypted).toBe('open')
  })

  it('while locked, keeps the conflict copy as it came, still encrypted', async () => {
    const { a, b, path } = await pair()
    await b.vault.editNote(path, (t) => t.replace('Middle paragraph.', 'Middle according to b.'))
    await b.enc.lockVault()
    await a.vault.editNote(path, (t) => t.replace('Middle paragraph.', 'Middle according to a.'))
    await a.sync.sync()
    await b.sync.sync()

    const [copy] = conflictCopies(b)
    expect(copy).toBeTruthy()
    expect(stored(b, copy)).not.toContain('according')
    await b.enc.unlockVault({ password: 'pw' })
    await b.sealed.whenOpened()
    expect(b.vault.getText(copy)).toContain('Middle according to a.')
  })

  it('stays encrypted when one side removed the encryption meanwhile', async () => {
    const { a, b, path } = await pair()
    await b.vault.setNoteEncrypted(path, false)
    await a.vault.editNote(path, (t) => t.replace('First paragraph.', 'First, edited on a.'))
    await b.vault.editNote(path, (t) => t.replace('Last paragraph.', 'Last, edited on b.'))
    await a.sync.sync()
    await b.sync.sync()
    await b.sealed.whenOpened()
    expect(conflictCopies(b)).toEqual([])
    expect(b.vault.isEncrypted(path)).toBe(true)
    expect(b.vault.getText(path)).toContain('First, edited on a.')
    expect(b.vault.getText(path)).toContain('Last, edited on b.')
  })
})
