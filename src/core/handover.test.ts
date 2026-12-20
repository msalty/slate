/**
 * Two windows of one vault, one on screen and one in the background.
 *
 * On a phone that is the installed app and a browser tab at the same address.
 * They take turns through a Web Lock, and the turn used to go to whichever
 * asked first — often the one in the background, which Android wakes about
 * once a minute. It downloaded five files a wake while the window being looked
 * at said "Another window of this vault is syncing…", and a vault an iPhone
 * pulled in seconds took hours. Windows on screen now go first.
 *
 * Each window here is its own copy of the modules over one database, as two
 * browser windows are, with a stand-in for the browser's lock manager (Node has
 * none) shared between them as the real one is.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { MemoryAdapter, MemoryServer } from '../adapters/memory'
import type { RemoteEntry } from './types'

type Held = { name: string; mode: string }

/** Just enough of the Web Locks API: exclusive and shared modes, ifAvailable, query. */
function fakeLocks() {
  const held: Held[] = []
  return {
    held,
    async request(
      name: string,
      opts: { mode?: string; ifAvailable?: boolean },
      cb: (lock: Held | null) => unknown,
    ) {
      const mode = opts.mode ?? 'exclusive'
      const busy = held.some((h) => h.name === name && (mode === 'exclusive' || h.mode === 'exclusive'))
      if (busy) {
        if (opts.ifAvailable) return cb(null)
        throw new Error('the stand-in lock manager does not queue')
      }
      const lock = { name, mode }
      held.push(lock)
      try {
        return await cb(lock)
      } finally {
        held.splice(held.indexOf(lock), 1)
      }
    },
    async query() {
      return { held: held.map((h) => ({ ...h })), pending: [] }
    },
  }
}

const locks = fakeLocks()
beforeAll(() => {
  Object.defineProperty(navigator, 'locks', { value: locks, configurable: true })
})
afterAll(() => {
  delete (navigator as { locks?: unknown }).locks
})

let seq = 0

/** A window of the vault in database `db`, on screen or not as `hidden` says. */
async function openWindow(db: string, server: MemoryServer, hidden: { value: boolean }) {
  vi.resetModules()
  ;(globalThis as { __SLATE_DB__?: string }).__SLATE_DB__ = db
  // Each test its own vault, as each real one has: lock names carry the vault's id.
  ;(await import('./vaults')).activeVaultId.value = db
  const engine = await import('./engine')
  engine.setVisibilityProbe(() => hidden.value)
  const vault = await import('./vault')
  const sync = await import('./sync')
  const devices = await import('./devices')
  devices.setLocalDevice('id-phone', 'phone')
  await vault.initVault()
  const adapter = new MemoryAdapter(server)
  sync.setAdapter(adapter)
  return { engine, vault, sync, adapter }
}

function vaultOf(n: number): MemoryServer {
  const server = new MemoryServer()
  for (let i = 0; i < n; i++) server.writeText(`Notes/Note ${i}.md`, `# Note ${i}\n`)
  return server
}

/** Count downloads, and hold them back until `open()` — a window frozen mid-run. */
function frozen(adapter: MemoryAdapter) {
  let open!: () => void
  const gate = new Promise<void>((r) => (open = r))
  const getText = adapter.getText.bind(adapter)
  const seen = { count: 0, paths: [] as string[] }
  adapter.getText = async (e: RemoteEntry) => {
    seen.count++
    seen.paths.push(e.path)
    await gate
    return getText(e)
  }
  return { open, seen }
}

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe('two windows of one vault', () => {
  it('a window in the background hands a run over to one on screen', async () => {
    const db = `slate-handover-${++seq}`
    const server = vaultOf(30)

    // The tab: it started syncing, then went to the background and froze with
    // five downloads in flight.
    const tabHidden = { value: false }
    const tab = await openWindow(db, server, tabHidden)
    const tabDownloads = frozen(tab.adapter)
    const tabRun = tab.sync.sync()
    await until(() => tabDownloads.seen.count === 5)
    tabHidden.value = true
    tab.engine.visibilityChanged()

    // The app comes on screen and asks for the run.
    const app = await openWindow(db, server, { value: false })
    const getText = app.adapter.getText.bind(app.adapter)
    let appDownloads = 0
    app.adapter.getText = (e) => (appDownloads++, getText(e))
    await app.sync.sync()
    expect(app.sync.status.value.detail).toBe('Another window of this vault is syncing…')

    // The tab wakes: it finishes the files in hand and stops there.
    tabDownloads.open()
    await tabRun
    expect(tabDownloads.seen.count).toBe(5)
    expect(tab.sync.status.value.detail).toBe('Handed over to a window on screen')
    expect(tab.sync.status.value.lastSyncAt).toBeUndefined()

    // And the app takes over at once, without waiting for its timer.
    await until(() => app.sync.status.value.lastSyncAt !== undefined)
    expect(app.sync.status.value.phase).toBe('idle')
    expect(app.vault.notes.value).toHaveLength(30)
    expect(appDownloads).toBeGreaterThanOrEqual(25)
  })

  it('a window in the background starts no run while one is on screen', async () => {
    const db = `slate-handover-${++seq}`
    const server = vaultOf(10)

    const app = await openWindow(db, server, { value: false })
    await app.sync.sync() // on screen, and holding the claim that says so
    expect(app.vault.notes.value).toHaveLength(10)

    const tab = await openWindow(db, server, { value: true })
    const downloads = frozen(tab.adapter)
    downloads.open()
    await tab.sync.sync()
    expect(tab.sync.status.value.detail).toBe('A window on screen is syncing this vault')
    expect(downloads.seen.count).toBe(0)
  })

  it('a window alone in the background still syncs', async () => {
    // A desktop with Slate behind other windows: nobody on screen to give way to.
    const db = `slate-handover-${++seq}`
    const server = vaultOf(10)
    const hidden = { value: true }
    const solo = await openWindow(db, server, hidden)
    await solo.sync.sync()
    expect(solo.vault.notes.value).toHaveLength(10)
    expect(solo.sync.status.value.lastSyncAt).toBeDefined()
  })

  it('a window on screen does not hand over to another on screen', async () => {
    // Two windows side by side on a desktop: the one running keeps going.
    const db = `slate-handover-${++seq}`
    const server = vaultOf(12)
    const left = await openWindow(db, server, { value: false })
    const leftDownloads = frozen(left.adapter)
    const leftRun = left.sync.sync()
    await until(() => leftDownloads.seen.count === 5)

    const right = await openWindow(db, server, { value: false })
    await right.sync.sync()
    expect(right.sync.status.value.detail).toBe('Another window of this vault is syncing…')

    leftDownloads.open()
    await leftRun
    expect(leftDownloads.seen.count).toBe(12)
    expect(left.sync.status.value.lastSyncAt).toBeDefined()
  })

  it('a request heard just before going to the background still counts', async () => {
    const db = `slate-handover-${++seq}`
    const server = vaultOf(20)
    const tabHidden = { value: false }
    const tab = await openWindow(db, server, tabHidden)
    const tabDownloads = frozen(tab.adapter)
    const tabRun = tab.sync.sync()
    await until(() => tabDownloads.seen.count === 5)

    // The app asks while the tab is still on screen…
    const app = await openWindow(db, server, { value: false })
    await app.sync.sync()
    await new Promise((r) => setTimeout(r, 20))
    // …and only then does the tab leave it.
    tabHidden.value = true
    tab.engine.visibilityChanged()

    tabDownloads.open()
    await tabRun
    expect(tabDownloads.seen.count).toBe(5)
    await until(() => app.sync.status.value.lastSyncAt !== undefined)
    expect(app.vault.notes.value).toHaveLength(20)
  })

  it('a window in the background catches up on another window’s writes before it syncs', async () => {
    // It only notes them while in the background (reading them there is what
    // kept the shared database busy), so its own run must read them first, or
    // it would reconcile from a copy older than the database.
    const db = `slate-handover-${++seq}`
    const server = vaultOf(3)
    const appHidden = { value: false }
    const app = await openWindow(db, server, appHidden)
    await app.sync.sync()
    const tab = await openWindow(db, server, { value: true })
    const path = app.vault.notes.value[0].path
    await app.vault.saveNote(path, '# Edited on screen\n')
    tab.vault.deferAdoption([path])
    expect(tab.vault.getText(path)).not.toContain('Edited on screen')

    await app.sync.sync() // up to the server from the window on screen
    appHidden.value = true // and that window goes to the background too
    app.engine.visibilityChanged()
    const downloads = frozen(tab.adapter)
    downloads.open()
    await tab.sync.sync()
    expect(tab.vault.getText(path)).toContain('Edited on screen')
    // Read from the database it shares, not downloaded again.
    expect(downloads.seen.paths).not.toContain(path)
  })
})
