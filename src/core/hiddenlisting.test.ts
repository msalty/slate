/**
 * A server whose listing leaves out `.backstage/`.
 *
 * copyparty, by default, stores what is uploaded into a dot-folder and then
 * omits the folder from every WebDAV listing. Taken at its word, that listing
 * says the whole folder was deleted elsewhere, and the engine passed that
 * deletion on to every target: settings, folders, templates, the keyring.
 * The engine now refuses such a listing (core/engine.ts, hiddenFolderMissing).
 */

import { describe, expect, it, vi } from 'vitest'
import { MemoryAdapter, MemoryServer } from '../adapters/memory'
import type { RemoteEntry } from './types'

let seq = 0

async function makeDevice(server: MemoryServer, name: string) {
  vi.resetModules()
  ;(globalThis as { __SLATE_DB__?: string }).__SLATE_DB__ = `slate-hidden-${name}-${seq++}`
  const vault = await import('./vault')
  const sync = await import('./sync')
  const devices = await import('./devices')
  devices.setLocalDevice(`id-${name}`, name)
  await vault.initVault()
  sync.setAdapter(new MemoryAdapter(server))
  sync.setDeviceLabel(name)
  return { vault, sync }
}

/** An adapter for `server` whose listing leaves out every dot-name, as copyparty's does. */
function dotBlind(server: MemoryServer): MemoryAdapter {
  const adapter = new MemoryAdapter(server)
  const list = adapter.list.bind(adapter)
  adapter.list = async (): Promise<RemoteEntry[]> =>
    (await list()).filter((e) => !e.path.split('/').some((s) => s.startsWith('.')))
  return adapter
}

describe('a listing that hides .backstage/', () => {
  it('stops the run instead of deleting the folder everywhere', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    await a.vault.writeBackstage('config.json', { theme: 'dark' })
    await a.vault.writeBackstage('templates.json', [{ name: 'Meeting' }])
    const note = await a.vault.createNote('', 'Kept', 'hello\n')
    await a.sync.sync()
    expect(server.files.has('.backstage/config.json')).toBe(true)

    // The same server, now listed by something that hides dot-names.
    a.sync.setAdapter(dotBlind(server))
    await a.sync.sync()

    expect(a.sync.status.value.phase).toBe('error')
    expect(a.sync.status.value.lastError).toContain('lists no .backstage/ folder')
    expect(a.sync.status.value.lastError).toContain('Nothing was changed')
    // Nothing deleted on either side.
    expect(await a.vault.readBackstage('config.json')).toEqual({ theme: 'dark' })
    expect(await a.vault.readBackstage('templates.json')).toEqual([{ name: 'Meeting' }])
    expect(a.vault.getRaw('.backstage/config.json')?.deleted).toBeFalsy()
    expect(server.files.has('.backstage/config.json')).toBe(true)
    expect(server.files.has('.backstage/templates.json')).toBe(true)
    expect(server.files.has(note)).toBe(true)

    // Once the server lists the folder again, sync carries on as before.
    a.sync.setAdapter(new MemoryAdapter(server))
    await a.sync.sync()
    expect(a.sync.status.value.phase).not.toBe('error')
    expect(await a.vault.readBackstage('config.json')).toEqual({ theme: 'dark' })
  })

  it('lets a first sync with a new, empty server through', async () => {
    const first = new MemoryServer()
    const a = await makeDevice(first, 'mac')
    await a.vault.writeBackstage('config.json', { theme: 'dark' })
    await a.sync.sync()

    // A different server, with nothing on it yet: records are cleared, so
    // nothing in .backstage/ counts as agreed with it, and it gets uploaded.
    const second = new MemoryServer()
    a.sync.setAdapter(new MemoryAdapter(second))
    await a.sync.sync()
    expect(a.sync.status.value.phase).not.toBe('error')
    expect(second.files.has('.backstage/config.json')).toBe(true)
  })

  it('catches a dot-blind server on the run after the first upload', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    await a.vault.writeBackstage('config.json', { theme: 'dark' })
    a.sync.setAdapter(dotBlind(server))

    await a.sync.sync() // uploads; nothing agreed yet, so nothing to refuse
    expect(server.files.has('.backstage/config.json')).toBe(true)

    await a.sync.sync() // the upload vanished from the listing
    expect(a.sync.status.value.phase).toBe('error')
    expect(a.vault.getRaw('.backstage/config.json')?.deleted).toBeFalsy()
    expect(server.files.has('.backstage/config.json')).toBe(true)
  })

  it('lets a restored backup with the old backstage/ folder through', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    await a.vault.writeBackstage('config.json', { theme: 'dark' })
    await a.sync.sync()

    // The server's vault replaced by a backup from before the rename.
    server.files.clear()
    server.writeText('backstage/config.json', JSON.stringify({ theme: 'light' }))
    await a.sync.sync()
    expect(a.sync.status.value.phase).not.toBe('error')
  })
})
