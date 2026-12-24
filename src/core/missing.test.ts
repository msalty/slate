/**
 * A listing that has lost files nobody deleted.
 *
 * The engine takes a file's absence from a listing as a deletion made
 * elsewhere. A server that leaves a folder out of an otherwise good listing
 * used to empty that folder on every device, under the word "Synced". Too many
 * at once are now asked about first (core/engine.ts, `unexplained`) — and the
 * other half of these is every way files go in numbers on purpose, which must
 * go on without a word.
 */

import { describe, expect, it, vi } from 'vitest'
import { MemoryAdapter, MemoryServer } from '../adapters/memory'
import { fakeRoot } from '../test/fakefs'

let seq = 0

async function makeDevice(server: MemoryServer, name: string) {
  vi.resetModules()
  ;(globalThis as { __SLATE_DB__?: string }).__SLATE_DB__ = `slate-missing-${name}-${seq++}`
  const vault = await import('./vault')
  const sync = await import('./sync')
  const devices = await import('./devices')
  devices.setLocalDevice(`id-${name}`, name)
  await vault.initVault()
  sync.setAdapter(new MemoryAdapter(server))
  sync.setDeviceLabel(name)
  return { vault, sync }
}
type Device = Awaited<ReturnType<typeof makeDevice>>

/** Files in Work/, some more elsewhere, all on the server. */
async function filled(d: Device, work = 30) {
  for (let i = 0; i < work; i++) await d.vault.createNote('Work', `N${i}`, `body ${i}`)
  await d.vault.addAttachment(new Blob(['picture']), 'Work/pic.png')
  await d.vault.createNote('Home', 'Kept', 'kept')
  await d.sync.sync()
}
const inWork = (d: Device) =>
  d.vault.listAll().filter((f) => !f.deleted && f.path.startsWith('Work/')).length

/** The same server, listing everything but Work/. */
function halfBlind(server: MemoryServer) {
  const a = new MemoryAdapter(server)
  const list = a.list.bind(a)
  a.list = async () => (await list()).filter((e) => !e.path.startsWith('Work/'))
  return a
}

describe('a folder left out of a listing', () => {
  it('is asked about, and nothing in it goes', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    await filled(a)
    server.writeText('Home/New.md', 'from the phone')

    a.sync.setAdapter(halfBlind(server))
    await a.sync.sync()
    expect(inWork(a)).toBe(31)
    expect(a.sync.missing.value).toHaveLength(31)
    expect(a.sync.status.value.phase).toBe('error')
    expect(a.sync.status.value.lastError).toContain('31 files are missing')
    // The rest of the vault still syncs.
    expect(a.vault.getText('Home/New.md')).toBe('from the phone')

    // Listed again: over, with nobody asked.
    a.sync.setAdapter(new MemoryAdapter(server))
    await a.sync.sync()
    expect(a.sync.missing.value).toEqual([])
    expect(a.sync.status.value.phase).toBe('idle')
    expect(inWork(a)).toBe(31)
  })

  it('still sends an edit made to one of the files', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    await filled(a)
    for (const p of [...server.files.keys()]) if (p.startsWith('Work/')) server.remove(p)
    await a.sync.sync()
    await a.vault.saveNote('Work/N3.md', 'edited')
    await a.sync.sync()
    expect(await server.readText('Work/N3.md')).toBe('edited')
    expect(a.sync.missing.value).toHaveLength(30)
  })

  it('goes back to a server that lost it, on "keep"', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    await filled(a)
    for (const p of [...server.files.keys()]) if (p.startsWith('Work/')) server.remove(p)
    await a.sync.sync()
    expect(inWork(a)).toBe(31)

    await a.sync.answerMissing('keep')
    expect(await server.readText('Work/N7.md')).toBe('body 7')
    expect(server.files.has('Work/pic.png')).toBe(true)
    expect(a.sync.status.value.phase).toBe('idle')
    expect(a.sync.pendingCount()).toBe(0)
  })

  it('goes to Deleted on "delete", attachments too, and other devices are not asked again', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    await filled(a)
    const b = await makeDevice(server, 'phone')
    await b.sync.sync()
    expect(inWork(b)).toBe(31)
    for (const p of [...server.files.keys()]) if (p.startsWith('Work/')) server.remove(p)

    await a.sync.sync()
    await a.sync.answerMissing('delete')
    expect(inWork(a)).toBe(0)
    expect(a.vault.trashItems()).toHaveLength(31)
    const pic = a.vault.trashItems().find((f) => f.path.endsWith('pic.png'))
    expect(await pic!.blob!.text()).toBe('picture')
    expect(a.sync.status.value.phase).toBe('idle')

    await b.sync.sync()
    expect(b.sync.missing.value).toEqual([])
    expect(inWork(b)).toBe(0)
    expect(b.vault.trashItems()).toHaveLength(31)
  })
})

describe('files that went on purpose', () => {
  async function pair() {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    await filled(a)
    const b = await makeDevice(server, 'phone')
    await b.sync.sync()
    return { server, a, b }
  }
  const quiet = (d: Device) => {
    expect(d.sync.missing.value).toEqual([])
    expect(d.sync.status.value.phase).toBe('idle')
  }

  it('a folder deleted in Slate, and Deleted emptied after', async () => {
    const { a, b } = await pair()
    for (const f of a.vault.listAll().filter((f) => f.path.startsWith('Work/')))
      await a.vault.deleteFile(f.path)
    await a.sync.sync()
    await b.sync.sync()
    quiet(b)
    expect(inWork(b)).toBe(0)

    await a.vault.emptyTrash()
    await a.sync.sync()
    await b.sync.sync()
    quiet(b)
    expect(b.vault.trashItems()).toEqual([])
  })

  it('a folder moved, its files arriving in an earlier run than they leave', async () => {
    const { server, a, b } = await pair()
    const olds = [...server.files.keys()].filter((p) => p.startsWith('Work/'))
    const texts = new Map(await Promise.all(olds.map(async (p) => [p, (await server.readText(p))!] as const)))
    for (const [p, t] of texts) server.writeText(p.replace('Work/', 'Jobs/'), t)
    await b.sync.sync()
    for (const p of olds) server.remove(p)
    await b.sync.sync()
    quiet(b)
    expect(inWork(b)).toBe(0)
    // And all of it in one run.
    await a.sync.sync()
    quiet(a)
    expect(a.vault.getText('Jobs/N1.md')).toBe('body 1')
  })

  it('a few files deleted by something else', async () => {
    const { server, b } = await pair()
    for (let i = 0; i < 4; i++) server.remove(`Work/N${i}.md`)
    await b.sync.sync()
    quiet(b)
    expect(inWork(b)).toBe(27)
  })

  it('an importer clearing out its own notes', async () => {
    const server = new MemoryServer()
    for (let i = 0; i < 30; i++)
      server.writeText(`Calendar/E${i}.md`, `---\nsource: Work\nuid: ${i}\nstart: 2026-09-01T10:00\n---\n`)
    const a = await makeDevice(server, 'mac')
    await a.sync.sync()
    for (const p of [...server.files.keys()]) if (p.startsWith('Calendar/')) server.remove(p)
    await a.sync.sync()
    quiet(a)
    expect(a.vault.getEntry('Calendar/E1.md')).toBeUndefined()
  })

  it('a shared folder the server says was left', async () => {
    const server = new MemoryServer()
    const record = (folders: unknown[]) =>
      server.writeText(
        '.backstage/shared-folders.json',
        JSON.stringify({ version: 1, user: 'me', root: 'r', folders }),
      )
    record([{ id: '1', name: 'Work', path: 'Work', owner: 'bob', members: ['me', 'bob'], leave: '/l', rename: '/r' }])
    const a = await makeDevice(server, 'mac')
    await a.sync.sync()
    await filled(a)
    for (const p of [...server.files.keys()]) if (p.startsWith('Work/')) server.remove(p)

    // Not while the record still says we are in it.
    await a.sync.sync()
    expect(a.sync.missing.value).toHaveLength(31)
    record([])
    await a.sync.sync()
    quiet(a)
    expect(inWork(a)).toBe(0)
  })
})

describe('a connected folder', () => {
  it('that loses a directory asks before the cloud copy goes too', async () => {
    const server = new MemoryServer()
    const a = await makeDevice(server, 'mac')
    const { SyncEngine } = await import('./engine')
    const { FOLDER_ENGINE } = await import('./foldersync')
    const { FolderAdapter } = await import('../adapters/folder')
    const folder = new SyncEngine(FOLDER_ENGINE)
    const root = fakeRoot()
    const disk = new FolderAdapter(root)
    folder.setAdapter(disk)
    await filled(a)
    await folder.run()

    const list = disk.list.bind(disk)
    disk.list = async () => (await list()).filter((e) => !e.path.startsWith('Work'))
    await folder.run()
    await a.sync.sync()
    expect(folder.missing.value).toHaveLength(31)
    expect(inWork(a)).toBe(31)
    expect(server.files.has('Work/N1.md')).toBe(true)

    disk.list = list
    await folder.answerMissing('keep')
    expect(folder.status.value.phase).toBe('idle')
    expect(root.readText('Work/N1.md')).toBe('body 1')
  })
})
