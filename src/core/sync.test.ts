/**
 * Two-device sync tests.
 *
 * Each "device" is a freshly-imported copy of the app's modules with its own
 * IndexedDB database, talking to one shared in-memory server. That makes these
 * genuine round-trip tests of the property that matters most: after any
 * sequence of edits on either side, no content is lost.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryAdapter, MemoryServer } from '../adapters/memory'
import { rebaseBuffer } from './rebase'

type Device = {
  name: string
  vault: typeof import('./vault')
  sync: typeof import('./sync')
  db: typeof import('./db')
}

let seq = 0

async function makeDevice(server: MemoryServer, name: string): Promise<Device> {
  vi.resetModules()
  ;(globalThis as { __SLATE_DB__?: string }).__SLATE_DB__ = `slate-test-${name}-${seq}`
  const vault = await import('./vault')
  const syncMod = await import('./sync')
  const devices = await import('./devices')
  const db = await import('./db')
  // Real boot order: identity first, so the vault's device records land in the
  // right place.
  devices.setLocalDevice(`id-${name}`, name)
  await vault.initVault()
  syncMod.setAdapter(new MemoryAdapter(server))
  syncMod.setDeviceLabel(name)
  return { name, vault, sync: syncMod, db }
}

/** Re-enter a device's modules (each device keeps its own module instances). */
async function run(d: Device) {
  await d.sync.sync()
}

/** Reload a device's in-memory state from its own database, as a restart would. */
async function reload(d: Device) {
  await d.vault.initVault()
}

/**
 * Stands in for a note open in the editor: a buffer seeded from the vault that
 * folds in whatever arrives underneath it and saves what gets typed. This is
 * the piece that made two machines overwrite each other — an editor that keeps
 * its own copy of the text writes that copy back on the next keystroke.
 */
function openEditor(d: Device, path: string) {
  let base = d.vault.getText(path) ?? ''
  let buffer = base
  return {
    get text() {
      return buffer
    },
    /** The vault changed beneath the editor (a sync pull, say). */
    async refresh() {
      const incoming = d.vault.getText(path) ?? ''
      if (incoming === base) return
      const r = rebaseBuffer(base, buffer, incoming)
      base = r.changed ? r.text : incoming
      if (!r.changed) return
      buffer = r.text
      if (r.text !== incoming) await d.vault.saveNote(path, r.text)
    },
    /** Type, and let autosave settle. */
    async type(next: string) {
      buffer = next
      base = next
      await d.vault.saveNote(path, next)
    },
  }
}

beforeEach(() => {
  seq++
})

describe('sync round trips', () => {
  it('propagates a new note from one device to another', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const p = await a.vault.createNote('', 'Trip', '# Trip\n\nFlights booked.\n')
    await run(a)

    expect(await server.readText(p)).toContain('Flights booked.')

    const b = await makeDevice(server, 'phone')
    await run(b)
    expect(b.vault.getText(p)).toContain('Flights booked.')
    expect(b.vault.getRaw(p)?.dirty).toBe(false)
  })

  it('merges edits that touch different parts of the same note', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const p = await a.vault.createNote('', 'Trip', 'one\ntwo\nthree\nfour\nfive\n')
    await run(a)

    // The phone pulls the same note, then both sides edit independently.
    const b = await makeDevice(server, 'phone')
    await run(b)

    await a.vault.saveNote(p, 'ONE\ntwo\nthree\nfour\nfive\n')
    await b.vault.saveNote(p, 'one\ntwo\nthree\nfour\nFIVE\n')

    await run(a) // mac pushes first
    await run(b) // phone merges on top

    const merged = b.vault.getText(p)!
    expect(merged).toContain('ONE')
    expect(merged).toContain('FIVE')

    // And the mac converges on the same text once it syncs again.
    await run(a)
    expect(a.vault.getText(p)).toBe(merged)
    expect(await server.readText(p)).toBe(merged)
  })

  it('keeps both versions when the same line is edited on both devices', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const p = await a.vault.createNote('', 'Hotel', 'Hotel: pending\n')
    await run(a)

    const b = await makeDevice(server, 'phone')
    await run(b)

    await a.vault.saveNote(p, 'Hotel: Alfama guesthouse\n')
    await b.vault.saveNote(p, 'Hotel: Chiado apartment\n')

    await run(a)
    await run(b)

    // The phone keeps its own text at the canonical path...
    expect(b.vault.getText(p)).toContain('Chiado')
    // ...and the mac's version survives as a conflict copy.
    const copies = b.vault.listAll().filter((f) => f.path.includes('conflict'))
    expect(copies).toHaveLength(1)
    expect(copies[0].text).toContain('Alfama')

    // Nothing was lost on the server either.
    await run(b)
    const remote = [...server.files.keys()]
    expect(remote.some((k) => k.includes('conflict'))).toBe(true)
  })

  it('replicates a delete to the other device', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const p = await a.vault.createNote('', 'Scratch', 'temp\n')
    await run(a)

    const b = await makeDevice(server, 'phone')
    await run(b)
    expect(b.vault.exists(p)).toBe(true)

    await a.vault.deleteNote(p)
    await run(a)
    expect(server.files.has(p)).toBe(false)

    await run(b)
    expect(b.vault.exists(p)).toBe(false)
    // The trashed copy synced across, so the delete is still recoverable.
    expect(b.vault.trashItems().length).toBe(1)
  })

  it('does not delete a note that was written to after this run listed it', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const p = await a.vault.createNote('', 'Important', 'first draft\n')
    await run(a)
    await a.vault.deleteNote(p)

    // The listing said the note was untouched, and the delete is planned from
    // it. Another device writes in the window between the two — which on a real
    // backend is a whole run's worth of files wide.
    const adapter = new MemoryAdapter(server)
    const remove = adapter.remove.bind(adapter)
    let raced = false
    adapter.remove = async (entry, rev) => {
      if (entry.path === p && !raced) {
        raced = true
        server.writeText(p, 'first draft\nsomething they just added\n')
      }
      return remove(entry, rev)
    }
    a.sync.setAdapter(adapter)

    await run(a)

    // The write survives on the server, and the edit beats the delete here too.
    expect(await server.readText(p)).toContain('something they just added')
    expect(a.vault.exists(p)).toBe(true)
    expect(a.vault.getText(p)).toContain('something they just added')
  })

  it('resurrects a note that was edited elsewhere after being deleted here', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const p = await a.vault.createNote('', 'Important', 'first draft\n')
    await run(a)

    // The mac deletes it while offline...
    await a.vault.deleteNote(p)
    // ...but meanwhile another device wrote something new to it.
    server.writeText(p, 'first draft\nsecond paragraph someone else added\n')

    await run(a)

    // An edit beats a delete: the note comes back rather than the edit vanishing.
    expect(a.vault.exists(p)).toBe(true)
    expect(a.vault.getText(p)).toContain('second paragraph someone else added')
  })

  it('re-uploads a locally edited note that was deleted on the server', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const p = await a.vault.createNote('', 'Recipe', 'salt\n')
    await run(a)

    await a.vault.saveNote(p, 'salt\npepper\n')
    server.remove(p) // another device deleted it

    await run(a)
    expect(await server.readText(p)).toContain('pepper')
  })

  it('accepts a server-side delete when there is nothing newer locally', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const p = await a.vault.createNote('', 'Old', 'stale\n')
    await run(a)
    expect(a.vault.getRaw(p)?.dirty).toBe(false)

    server.remove(p)
    await run(a)
    expect(a.vault.exists(p)).toBe(false)
  })

  it('does not clobber a remote change made between listing and writing', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const p = await a.vault.createNote('', 'Race', 'base\n')
    await run(a)

    // Local edit, and a remote edit arriving from elsewhere at the same time.
    await a.vault.saveNote(p, 'base\nlocal addition\n')
    server.writeText(p, 'base\nremote addition\n')

    await run(a)

    const finalText = await server.readText(p)
    expect(finalText).toContain('local addition')
    expect(finalText).toContain('remote addition')
  })

  it('keeps both conflict copies when one note conflicts twice in a row', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const p = await a.vault.createNote('', 'Hotel', 'Hotel: pending\n')
    await run(a)
    const b = await makeDevice(server, 'phone')
    await run(b)

    // Two conflicts on the same note, seconds apart — a note open on two
    // machines does this by itself. A conflict copy written over the previous
    // one is the loss the copy exists to prevent.
    for (const [mac, phone] of [
      ['Hotel: Alfama\n', 'Hotel: Chiado\n'],
      ['Hotel: Graça\n', 'Hotel: Belém\n'],
    ]) {
      await a.vault.saveNote(p, mac)
      await b.vault.saveNote(p, phone)
      await run(a)
      await run(b)
      await run(a)
      await run(b)
    }

    const copies = b.vault.listAll().filter((f) => f.path.includes('conflict') && !f.deleted)
    expect(copies).toHaveLength(2)
    expect(copies.map((f) => f.text).join('\n')).toContain('Alfama')
    expect(copies.map((f) => f.text).join('\n')).toContain('Graça')
  })

  it('reports a file it could not sync rather than calling the run a success', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const ok = await a.vault.createNote('', 'Fine', 'this one works\n')
    const bad = await a.vault.createNote('', 'Doomed', 'this one does not\n')

    const adapter = new MemoryAdapter(server)
    const put = adapter.put.bind(adapter)
    adapter.put = async (path, body, mime, ifMatchRev) => {
      if (path === bad) throw new Error('the server is out of space')
      return put(path, body, mime, ifMatchRev)
    }
    a.sync.setAdapter(adapter)

    await run(a)

    // The other files still went, which is why the error is swallowed per file…
    expect(await server.readText(ok)).toContain('this one works')
    // …and this is the other half of that bargain.
    expect(a.sync.status.value.phase).toBe('error')
    expect(a.sync.status.value.lastSyncAt).toBeUndefined()
    expect(a.sync.recentFailures.value.map((f) => f.path)).toEqual([bad])
    expect(a.sync.recentFailures.value[0].error).toContain('out of space')
    // Still dirty, so the next run tries again.
    expect(a.vault.getRaw(bad)?.dirty).toBe(true)
  })

  /*
   * Excel writes `~$Name.xlsx` beside a workbook while it is open. One that
   * reached the vault was pushed on every run, refused by the server every
   * time, and reported as a failure every time — and counted as pending for
   * good. Neither side's copy is anybody's content.
   */
  it('leaves Office lock files alone on both sides', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const bytes = () => new Blob([new Uint8Array([1, 2, 3])], { type: 'application/octet-stream' })
    const real = await a.vault.addAttachment(bytes(), 'attachments/2026/09/Price list v2.xlsx')
    const lock = await a.vault.addAttachment(bytes(), 'attachments/2026/09/~$Price list v2.xlsx')
    server.writeText('attachments/2026/09/~$Other.xlsx', 'owner')

    const adapter = new MemoryAdapter(server)
    const put = adapter.put.bind(adapter)
    adapter.put = async (path, body, mime, ifMatchRev) => {
      if (path.split('/').pop()!.startsWith('~$')) throw new Error('403 Forbidden')
      return put(path, body, mime, ifMatchRev)
    }
    a.sync.setAdapter(adapter)
    await run(a)

    expect(a.sync.status.value.phase).toBe('idle')
    expect(a.sync.recentFailures.value).toEqual([])
    expect(a.sync.status.value.pendingCount).toBe(0)
    expect(server.files.has(real)).toBe(true)
    expect(server.files.has(lock)).toBe(false)
    // Never pulled, so never offered back as a file some device deleted.
    expect(a.vault.getRaw('attachments/2026/09/~$Other.xlsx')).toBeUndefined()
    expect(server.files.has('attachments/2026/09/~$Other.xlsx')).toBe(true)
    // And the vault's own copy is left where it was, not deleted.
    expect(a.vault.getRaw(lock)?.deleted).toBeFalsy()

    // The count is kept as a running total; a reload rebuilds it from scratch.
    await reload(a)
    expect(a.sync.pendingCount()).toBe(0)
  })

  /*
   * A row can hold content the server has never seen and still say it is
   * clean: written by an older build, or by a window that had not yet heard
   * about an edit made in another. The flag alone was the whole answer, so
   * every part of the app agreed there was nothing to send — the status bar
   * at zero, every run passing it over — while other devices kept the old text.
   */
  it('sends content the server has never confirmed, whatever its flag says', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const p = await a.vault.createNote('', 'Plan', 'v1\n')
    await run(a)
    expect(a.sync.pendingCount()).toBe(0)

    const { hashText } = await import('./util')
    const clean = a.vault.getRaw(p)!
    await a.db.putFile({ ...clean, text: 'v2 from disk\n', hash: await hashText('v2 from disk\n'), dirty: false })
    await reload(a)

    expect(a.sync.pendingCount()).toBe(1)
    await run(a)
    expect(await server.readText(p)).toBe('v2 from disk\n')
    expect(a.sync.pendingCount()).toBe(0)

    const b = await makeDevice(server, 'phone')
    await run(b)
    expect(b.vault.getText(p)).toBe('v2 from disk\n')
  })

  /*
   * A server that would not take the write — a dropped connection, or one set
   * to keep both files rather than replace — once meant a fresh conflict copy
   * on every run until it did, because nothing recorded that the server's
   * version had already been kept.
   */
  it('makes one conflict copy, not one per run, while the push keeps failing', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const p = await a.vault.createNote('', 'Plan', 'line\n')
    await run(a)
    server.writeText(p, 'theirs\n')
    await a.vault.saveNote(p, 'mine\n')

    const adapter = new MemoryAdapter(server)
    const put = adapter.put.bind(adapter)
    let refusing = true
    adapter.put = async (path, body, mime, ifMatchRev) => {
      if (refusing && path === p) throw new Error('did not store it under that name')
      return put(path, body, mime, ifMatchRev)
    }
    a.sync.setAdapter(adapter)
    await run(a)
    await run(a)
    await run(a)

    const copies = () => a.vault.listAll().filter((f) => f.path.startsWith('Plan (conflict'))
    expect(copies()).toHaveLength(1)
    expect(a.sync.pendingCount()).toBeGreaterThan(0)

    refusing = false
    await run(a)
    expect(await server.readText(p)).toBe('mine\n')
    expect(copies()).toHaveLength(1)
    expect(a.sync.pendingCount()).toBe(0)
  })

  it('survives a restart with unsynced edits', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const p = await a.vault.createNote('', 'Offline', 'written while offline\n')

    // Simulate closing and reopening the app before any sync happened.
    await reload(a)
    expect(a.vault.getText(p)).toContain('written while offline')
    expect(a.vault.getRaw(p)?.dirty).toBe(true)

    await run(a)
    expect(await server.readText(p)).toContain('written while offline')
  })

  it('carries attachments across devices', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const blob = new Blob([new Uint8Array([1, 2, 3, 4, 5])], { type: 'image/webp' })
    const p = await a.vault.addAttachment(blob, 'attachments/2026/08/shot.webp')
    await run(a)

    const b = await makeDevice(server, 'phone')
    await run(b)
    const got = b.vault.getRaw(p)
    expect(got?.kind).toBe('attachment')
    expect(got?.blob?.size).toBe(5)
  })

  it('hides backstage from the note list but still syncs it', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    await a.vault.writeBackstage('config.json', { theme: 'dark' })
    await a.vault.createNote('', 'Visible', 'hello\n')
    await run(a)

    expect(a.vault.notes.value.map((n) => n.title)).toEqual(['Visible'])
    expect(server.files.has('.backstage/config.json')).toBe(true)

    const b = await makeDevice(server, 'phone')
    await run(b)
    expect(b.vault.notes.value.map((n) => n.title)).toEqual(['Visible'])
    expect(await b.vault.readBackstage<{ theme: string }>('config.json')).toEqual({ theme: 'dark' })
  })

  it('rewrites wikilinks when a note is renamed', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const target = await a.vault.createNote('', 'Old Name', 'target\n')
    const source = await a.vault.createNote('', 'Source', 'See [[Old Name]] and [[Old Name|alias]].\n')
    expect(a.vault.resolveLink('Old Name')).toBe(target)

    await a.vault.renameNote(target, 'New Name')

    const text = a.vault.getText(source)!
    expect(text).toContain('[[New Name]]')
    expect(text).toContain('[[New Name|alias]]')
    expect(a.vault.resolveLink('New Name')).toBeDefined()
  })

  /*
   * A name can be reused while the tombstone its last owner left is still
   * there — a note moved out and straight back, renamed away and back, or made
   * again after one of the name was deleted. Counting the tombstone as a taken
   * name gave all three a phantom ` 2`; reusing the path writes a live file
   * over it. These pin down that the second device then sees exactly one note
   * with the right text: no ` 2`, no stray copy where it passed through, and no
   * conflict copy from a path the server had seen before.
   */
  const conflicts = (d: Device) => d.vault.notes.value.filter((n) => /conflict/i.test(n.path))

  it('keeps a note moved out and straight back under its own name, on both devices', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const folders = await import('./folders')
    const p = await a.vault.createNote('', 'Retro', 'what went well\n')
    await run(a)
    const b = await makeDevice(server, 'phone')
    await run(b)

    const out = await folders.moveNoteToFolder(p, 'Work')
    const back = await folders.moveNoteToFolder(out, '')
    expect(back).toBe(p)
    await run(a)
    await run(b)

    expect(b.vault.getText(p)).toBe('what went well\n')
    expect(b.vault.exists('Work/Retro.md')).toBe(false)
    expect(b.vault.exists('Retro 2.md')).toBe(false)
    expect(conflicts(a)).toEqual([])
    expect(conflicts(b)).toEqual([])
  })

  it('keeps a note renamed away and back under its own name, on both devices', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const p = await a.vault.createNote('', 'Retro', 'what went well\n')
    await run(a)
    const b = await makeDevice(server, 'phone')
    await run(b)

    const away = await a.vault.renameNote(p, 'Other')
    const back = await a.vault.renameNote(away, 'Retro')
    expect(back).toBe(p)
    await run(a)
    await run(b)

    expect(b.vault.getText(p)).toBe('what went well\n')
    expect(b.vault.exists('Other.md')).toBe(false)
    expect(conflicts(a)).toEqual([])
    expect(conflicts(b)).toEqual([])
  })

  it('lets a deleted note’s name be used again, on both devices', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const p = await a.vault.createNote('', 'Retro', 'the old one\n')
    await run(a)
    const b = await makeDevice(server, 'phone')
    await run(b)

    await a.vault.deleteNote(p)
    const again = await a.vault.createNote('', 'Retro', 'the new one\n')
    expect(again).toBe(p)
    await run(a)
    await run(b)

    // The new one, under the name, everywhere — and the old one still in the
    // trash, since a delete is only ever recoverable.
    expect(b.vault.getText(p)).toBe('the new one\n')
    expect(b.vault.exists('Retro 2.md')).toBe(false)
    expect(b.vault.trashItems().length).toBe(1)
    expect(conflicts(a)).toEqual([])
    expect(conflicts(b)).toEqual([])
  })

  it('keeps it a plain edit when a note is moved out, changed, and moved back', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const folders = await import('./folders')
    const p = await a.vault.createNote('', 'Retro', 'what went well\n')
    await run(a)
    const b = await makeDevice(server, 'phone')
    await run(b)

    // Unchanged, the round trip above could pass on matching hashes alone.
    // Changed, only the record carried across the path makes it an edit.
    const out = await folders.moveNoteToFolder(p, 'Work')
    await a.vault.saveNote(out, 'what went well\nwhat to change\n')
    await folders.moveNoteToFolder(out, '')
    await run(a)
    await run(b)

    expect(b.vault.getText(p)).toBe('what went well\nwhat to change\n')
    expect(conflicts(a)).toEqual([])
    expect(conflicts(b)).toEqual([])
  })

  it('still keeps both when the name is reused while another device was editing it', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const p = await a.vault.createNote('', 'Retro', 'the old one\n')
    await run(a)
    const b = await makeDevice(server, 'phone')
    await run(b)

    // The phone edits the note the laptop is about to delete and replace.
    await b.vault.saveNote(p, 'the old one, edited on the phone\n')
    await run(b)
    await a.vault.deleteNote(p)
    await a.vault.createNote('', 'Retro', 'the new one\n')
    // Until both have settled: the conflict copy is pushed by the run that
    // finds the conflict, so the phone sees it one run later.
    await run(a)
    await run(b)
    await run(a)
    await run(b)

    /*
     * Carrying the record across must not hide a real disagreement: the base
     * is the old text, both sides moved away from it, and neither may be lost.
     * The phone's edit survives as a conflict copy, which is the right answer
     * — nobody decided between them.
     */
    const everywhere = (d: Device) =>
      d.vault.notes.value.map((n) => d.vault.getText(n.path) ?? '').join('\n')
    for (const d of [a, b]) {
      expect(everywhere(d)).toContain('the new one')
      expect(everywhere(d)).toContain('edited on the phone')
      expect(conflicts(d).length).toBe(1)
    }
  })

  it('converges after a burst of interleaved edits', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const p = await a.vault.createNote('', 'Log', 'start\n')
    await run(a)
    const b = await makeDevice(server, 'phone')
    await run(b)

    for (let i = 0; i < 5; i++) {
      await a.vault.saveNote(p, `${a.vault.getText(p)}mac ${i}\n`)
      await run(a)
      await run(b)
      await b.vault.saveNote(p, `${b.vault.getText(p)}phone ${i}\n`)
      await run(b)
      await run(a)
    }

    // Both devices agree, and every line that was ever written is present.
    expect(a.vault.getText(p)).toBe(b.vault.getText(p))
    const text = a.vault.getText(p)!
    for (let i = 0; i < 5; i++) {
      expect(text).toContain(`mac ${i}`)
      expect(text).toContain(`phone ${i}`)
    }
  })

  it('does not write a stale editor buffer back over a change from another device', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const p = await a.vault.createNote('', 'Shared', 'first line\n')
    await run(a)
    const b = await makeDevice(server, 'phone')
    await run(b)

    // The same note is open on both machines.
    const onMac = openEditor(a, p)
    const onPhone = openEditor(b, p)

    // The phone adds a line and sends it up.
    await onPhone.type('first line\nfrom the phone\n')
    await run(b)

    // The mac pulls it with its editor sitting open, then the user types there.
    await run(a)
    await onMac.refresh()
    await onMac.type(`${onMac.text}from the mac\n`)
    await run(a)

    const remote = (await server.readText(p))!
    expect(remote).toContain('from the phone')
    expect(remote).toContain('from the mac')

    // And the phone ends up on exactly the same text rather than pushing back.
    await run(b)
    await onPhone.refresh()
    await run(b)
    expect(onPhone.text).toBe(onMac.text)
    expect(await server.readText(p)).toBe(onMac.text)
  })

  it('does not clobber an edit made while the pull was in flight', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const p = await a.vault.createNote('', 'Race', 'base\n')
    await run(a)

    // Another device writes the note, and the user types here while that
    // download is still on the wire.
    server.writeText(p, 'base\nremote addition\n')
    const adapter = new MemoryAdapter(server)
    const getText = adapter.getText.bind(adapter)
    let typed = false
    adapter.getText = async (entry) => {
      const res = await getText(entry)
      if (entry.path === p && !typed) {
        typed = true
        await a.vault.saveNote(p, 'base\nlocal addition\n')
      }
      return res
    }
    a.sync.setAdapter(adapter)

    await run(a)
    const text = a.vault.getText(p)!
    expect(text).toContain('remote addition')
    expect(text).toContain('local addition')

    const remote = (await server.readText(p))!
    expect(remote).toContain('remote addition')
    expect(remote).toContain('local addition')
  })
})

describe('a name taken on another device', () => {
  /*
   * `[[Name]]` meant `Work/Name` on both; `Archive/Name` made on one of them
   * took it on the other once pulled, since only the maker pinned its links.
   */
  it('leaves every link on both devices meaning what it did, without conflicts', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'a')
    await a.vault.createNote('Work', 'Name', 'work')
    await a.vault.createNote('', 'Ref', 'see [[Name]]')
    await run(a)
    const b = await makeDevice(server, 'b')
    await run(b)
    // Written on b before it has heard of the newcomer.
    await b.vault.createNote('', 'Mine', 'also [[Name]]')
    await a.vault.createNote('Archive', 'Name', 'archive')
    await run(a)
    await run(b)
    expect(b.vault.getText('Mine.md')).toBe('also [[Work/Name]]')
    // b's rewrite of its own note goes up with its next run.
    await run(b)
    await run(a)
    for (const d of [a, b]) {
      expect(d.vault.getText('Ref.md')).toBe('see [[Work/Name]]')
      expect(d.vault.getText('Mine.md')).toBe('also [[Work/Name]]')
      expect(d.vault.listAll().filter((f) => f.path.includes('conflict'))).toEqual([])
    }
  })
})

describe('device attribution', () => {
  it('credits a pulled change to the device that pushed it', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const p = await a.vault.createNote('', 'Trip', 'Flights booked.\n')
    // One run: the note and the record of who pushed it go up together.
    await run(a)
    expect(a.vault.getRaw('.backstage/devices/id-mac.json')?.dirty).toBe(false)

    const b = await makeDevice(server, 'phone')
    await run(b)

    const pulled = (await b.db.versionsFor(p)).find((v) => v.reason === 'sync-pull')
    expect(pulled?.device).toBe('mac')
  })

  it('names this device on a local edit', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const p = await a.vault.createNote('', 'Trip', 'one\n')
    await a.vault.saveNote(p, 'two\n')

    const edit = (await a.db.versionsFor(p)).find((v) => v.reason === 'edit')
    expect(edit?.device).toBe('mac')
  })

  it('keeps one registry file per device, so two devices never collide', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const b = await makeDevice(server, 'phone')
    await a.vault.createNote('', 'From the mac', 'a\n')
    await run(a)
    await b.vault.createNote('', 'From the phone', 'b\n')
    await run(b)

    const registries = [...server.files.keys()].filter((k) => k.startsWith('.backstage/devices/'))
    expect(registries.sort()).toEqual([
      '.backstage/devices/id-mac.json',
      '.backstage/devices/id-phone.json',
    ])

    // And neither device's file is ever marked dirty on the other one.
    await run(a)
    expect(a.vault.getRaw('.backstage/devices/id-phone.json')?.dirty).toBe(false)
  })

  it('says nothing rather than guessing when the writer is unknown', async () => {
    const server = new MemoryServer()
    const b = await makeDevice(server, 'phone')
    // Straight onto the server, by nobody in particular.
    server.writeText('Orphan.md', 'who wrote this\n')
    await run(b)

    const pulled = (await b.db.versionsFor('Orphan.md')).find((v) => v.reason === 'sync-pull')
    expect(pulled).toBeDefined()
    expect(pulled?.device).toBeUndefined()
  })
})

/*
 * Moving a vault to a new server by copying the old one's files across, then
 * pointing each device at the new address. Every file's sync record was about
 * the old server, and read against the new one they deleted notes it lacked
 * and replaced edits with whatever older copy it held.
 */
describe('switching to a new server', () => {
  /** The old server's files, copied as they are at this moment. */
  function copyOf(from: MemoryServer): MemoryServer {
    const to = new MemoryServer()
    for (const [path, row] of from.files) to.files.set(path, { ...row })
    return to
  }

  it('deletes nothing when the new server is empty', async () => {
    const old = new MemoryServer()
    const a = await makeDevice(old, 'mac')
    const p = await a.vault.createNote('', 'Plan', 'v1\n')
    await run(a)

    const fresh = new MemoryServer()
    a.sync.setAdapter(new MemoryAdapter(fresh))
    await run(a)

    expect(a.vault.getText(p)).toBe('v1\n')
    expect(await fresh.readText(p)).toBe('v1\n')
  })

  it('settles a faithful copy without a single conflict', async () => {
    const old = new MemoryServer()
    const a = await makeDevice(old, 'mac')
    const p = await a.vault.createNote('', 'Plan', 'v1\n')
    await run(a)

    a.sync.setAdapter(new MemoryAdapter(copyOf(old)))
    await run(a)

    expect(a.sync.recentConflicts.value).toEqual([])
    expect(a.vault.getText(p)).toBe('v1\n')
    expect(a.sync.pendingCount()).toBe(0)
  })

  /*
   * The case that was reported: the copy was taken before the last edit, and
   * the devices that had the newer text were moved onto it.
   *
   * Nothing can say which of two different texts is the newer — an untouched
   * old copy on one device and a newer edit on another look exactly alike to a
   * store that has confirmed neither — so whichever device compares second
   * keeps its own at the note's name and the other beside it. The guarantee is
   * that neither text is lost, every device ends up agreeing, and nothing is
   * left pending: never that a guess picked the right one silently.
   */
  it('loses neither text when the copy is older than the last edit', async () => {
    const old = new MemoryServer()
    const a = await makeDevice(old, 'mac')
    const p = await a.vault.createNote('', 'Plan', 'v1\n')
    await run(a)
    const b = await makeDevice(old, 'phone')
    await run(b)

    const copy = copyOf(old)
    await a.vault.saveNote(p, 'v2\n')
    await run(a) // reached the old server only

    a.sync.setAdapter(new MemoryAdapter(copy))
    await run(a)
    b.sync.setAdapter(new MemoryAdapter(copy))
    await run(b)
    await run(a)
    await run(b)
    await run(a) // collects the copy the phone kept aside on its last run

    for (const d of [a, b]) {
      const texts = d.vault
        .listAll()
        .filter((f) => !f.deleted && (f.path === p || f.path.startsWith('Plan (conflict')))
        .map((f) => f.text ?? '')
        .join('|')
      expect(texts).toContain('v1\n')
      expect(texts).toContain('v2\n')
      expect(d.sync.pendingCount()).toBe(0)
    }
    expect(a.vault.getText(p)).toBe(b.vault.getText(p))
    expect(await copy.readText(p)).toBe(a.vault.getText(p))
  })

  /*
   * Every device runs this code for the first time with no server recorded.
   * One that was never moved must carry on as if nothing happened: edits from
   * other devices pulled and merged, its own unsent edits pushed, no conflict
   * copies, and nothing downloaded just to be compared.
   */
  it('changes nothing for a device that was never moved', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const mine = await a.vault.createNote('', 'Mine', 'one\n')
    const theirs = await a.vault.createNote('', 'Theirs', 'first\n')
    const quiet = await a.vault.createNote('', 'Quiet', 'still\n')
    await run(a)
    const b = await makeDevice(server, 'phone')
    await run(b)

    await b.vault.saveNote(theirs, 'first\nadded on the phone\n')
    await run(b)
    await a.vault.saveNote(mine, 'one\ntwo\n')
    // As a device updating from a build that did not record its server.
    await a.db.setMeta('cloud.target', undefined)

    const adapter = new MemoryAdapter(server)
    const getText = vi.spyOn(adapter, 'getText')
    a.sync.setAdapter(adapter)
    await run(a)

    expect(a.sync.recentConflicts.value).toEqual([])
    expect(a.vault.getText(theirs)).toBe('first\nadded on the phone\n')
    expect(await server.readText(mine)).toBe('one\ntwo\n')
    // Only what changed comes down: the phone's edit (and its device record,
    // which changed when it synced).
    expect(getText.mock.calls.map(([e]) => e.path).filter((p) => !p.startsWith('.backstage/'))).toEqual([theirs])
    expect(a.vault.getRaw(quiet)?.sync.remoteRev).toBeDefined()
  })

  it('settles a faithful copy without downloading anything', async () => {
    const old = new MemoryServer()
    const a = await makeDevice(old, 'mac')
    await a.vault.createNote('', 'Plan', 'v1\n')
    await a.vault.createNote('', 'Other', 'v1\n')
    await run(a)

    const adapter = new MemoryAdapter(copyOf(old))
    const getText = vi.spyOn(adapter, 'getText')
    a.sync.setAdapter(adapter)
    await run(a)
    expect(getText).not.toHaveBeenCalled()
    expect(a.sync.pendingCount()).toBe(0)
  })

  it('compares once, then trusts its records again', async () => {
    const old = new MemoryServer()
    const a = await makeDevice(old, 'mac')
    await a.vault.createNote('', 'Plan', 'v1\n')
    await run(a)
    const copy = copyOf(old)
    const adapter = new MemoryAdapter(copy)
    a.sync.setAdapter(adapter)
    await run(a)

    const getText = vi.spyOn(adapter, 'getText')
    await run(a)
    expect(getText).not.toHaveBeenCalled()
  })
})
