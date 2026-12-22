/**
 * Shared folders: leaving and moving one is a single request to the server,
 * and never a delete or a move of a note.
 *
 * The server here keeps one shared folder, `family`, and shows it at a path of
 * alice's own, the way the container does. Every request a device makes is
 * logged, which is what most of these are about.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryAdapter, MemoryServer } from '../adapters/memory'
import type { RemoteEntry } from './types'

const RECORD = '.backstage/shared-folders.json'

class SharingServer extends MemoryServer {
  /** Where alice has each shared folder. */
  paths = new Map<string, string>()
  /** What the other members still have, by folder id. */
  kept = new Map<string, Map<string, string>>()
  refuse = new Map<string, string>()
  invites: Array<{ id: string; name: string; owner: string }> = []
  /** Off for a server from before Slate could do more than leave and move. */
  actions = true

  share(id: string, path: string) {
    this.paths.set(id, path)
    this.record()
  }

  record() {
    const folders = [...this.paths].map(([id, path]) => ({
      id,
      name: id[0].toUpperCase() + id.slice(1),
      path,
      owner: 'bob',
      members: ['alice', 'bob'],
      leave: '/account/api/leave',
      rename: '/account/api/move',
    }))
    this.writeText(RECORD, JSON.stringify({
      version: 1,
      user: 'alice',
      root: '',
      folders,
      ...(this.actions ? { actions: '/account/api/', invites: this.invites } : {}),
    }))
  }

  under(path: string) {
    return [...this.files.keys()].filter((p) => p.startsWith(`${path}/`))
  }
}

class SharingAdapter extends MemoryAdapter {
  /** Set to make something happen while the server is deciding. */
  during: (() => Promise<void>) | undefined

  constructor(
    private on: SharingServer,
    readonly log: string[],
  ) {
    super(on)
  }

  async put(path: string, body: Blob | string, mime: string, rev: string | undefined) {
    this.log.push(`PUT ${path}`)
    return super.put(path, body, mime, rev)
  }

  async remove(entry: RemoteEntry, rev?: string) {
    this.log.push(`DELETE ${entry.path}`)
    return super.remove(entry, rev)
  }

  async act(at: string, body: Record<string, unknown>) {
    const id = body.id as string
    this.log.push(`POST ${at} ${id}${body.path ? ` ${body.path as string}` : ''}`)
    await this.during?.()
    const no = this.on.refuse.get(id)
    if (no) throw new Error(no)
    if (at.endsWith('/people')) return { ok: true, listed: true, users: ['bob', 'carol'] }
    if (/\/(create|accept)$/.test(at)) {
      const name = (body.name as string) ?? this.on.invites.find((i) => i.id === id)!.name
      const avoid = body.avoid as string[]
      let last = name
      for (let n = 2; avoid.includes(last) || this.on.under(`Shared/${last}`).length; n++) last = `${name} ${n}`
      this.on.invites = this.on.invites.filter((i) => i.id !== id)
      this.on.share(id ?? name.toLowerCase(), `Shared/${last}`)
      return { ok: true, path: `Shared/${last}` }
    }
    if (at.endsWith('/decline')) {
      this.on.invites = this.on.invites.filter((i) => i.id !== id)
      this.on.record()
      return { ok: true }
    }
    const from = this.on.paths.get(id)!
    const rows = this.on.under(from).map((p) => [p, this.on.files.get(p)!] as const)
    for (const [p] of rows) this.on.files.delete(p)
    if (at.endsWith('/leave')) {
      this.on.kept.set(id, new Map(await Promise.all(rows.map(async ([p, r]) => [p, await r.body.text()] as const))))
      this.on.paths.delete(id)
    } else {
      const to = body.path as string
      for (const [p, r] of rows) this.on.files.set(to + p.slice(from.length), r)
      this.on.paths.set(id, to)
    }
    this.on.record()
    return { ok: true }
  }
}

let seq = 0

async function makeDevice(server: SharingServer, name: string) {
  vi.resetModules()
  ;(globalThis as { __SLATE_DB__?: string }).__SLATE_DB__ = `slate-shared-${name}-${seq}`
  const vault = await import('./vault')
  const sync = await import('./sync')
  const folders = await import('./folders')
  const shared = await import('./shared')
  const db = await import('./db')
  const devices = await import('./devices')
  devices.setLocalDevice(`id-${name}`, name)
  await vault.initVault()
  const log: string[] = []
  const adapter = new SharingAdapter(server, log)
  sync.setAdapter(adapter)
  return { vault, sync, folders, shared, db, log, adapter }
}

const newNote = (a: Awaited<ReturnType<typeof makeDevice>>, path: string, text: string) => {
  const cut = path.lastIndexOf('/')
  return a.vault.createNote(path.slice(0, Math.max(cut, 0)), path.slice(cut + 1, -'.md'.length), text)
}

/** The requests that say anything about notes, not Slate's own files. */
const notesIn = (log: string[]) => log.filter((l) => !l.includes('.backstage/'))

/** Two notes and an attachment in Family, and one note of alice's own. */
async function family() {
  const server = new SharingServer()
  server.writeText('Shared/Family/Trip.md', '# Trip\n\nSee [[Shared/Family/Food]].\n')
  server.writeText('Shared/Family/Food.md', '# Food\n')
  server.writeText('Shared/Family/list.txt', 'x')
  server.writeText('Shared/Mine.md', 'mine, see [[Shared/Family/Trip]]\n')
  server.share('family', 'Shared/Family')
  const a = await makeDevice(server, 'mac')
  await a.sync.sync()
  a.log.length = 0
  return { server, a }
}

const online = (on: boolean) => Object.defineProperty(navigator, 'onLine', { value: on, configurable: true })

beforeEach(() => {
  seq++
  online(true)
})
afterEach(() => online(true))

describe('the record', () => {
  it('says which folders are shared, and with whom', async () => {
    const { a } = await family()
    const f = a.shared.sharedAt('Shared/Family')!
    expect(f.others).toEqual(['bob'])
    expect(a.shared.sharedWith(f)).toBe('with bob')
    expect(a.shared.sharedHolding('Shared/Family/Trip.md')).toBe(f)
    expect(a.shared.sharedHolding('Shared/Family 2/Trip.md')).toBeUndefined()
    expect(a.shared.sharedAt('Shared')).toBeUndefined()
    expect(a.shared.sharedUnder('Shared')).toEqual([f])
  })

  it('shows a shared folder with nothing in it yet', async () => {
    const server = new SharingServer()
    server.share('trips', 'Shared/Trips')
    const a = await makeDevice(server, 'mac')
    await a.sync.sync()
    expect(a.folders.folderExists('Shared/Trips')).toBe(true)
  })

  it('is never sent, whatever happens to it here', async () => {
    const { server, a } = await family()
    const before = await server.readText(RECORD)
    await a.vault.writeBackstage('shared-folders.json', { version: 1, folders: [] })
    await a.sync.sync()
    expect(await server.readText(RECORD)).toBe(before)
    await a.vault.tombstone(RECORD)
    await a.sync.sync()
    expect(await server.readText(RECORD)).toBe(before)
    expect(a.log.filter((l) => l.includes('shared-folders'))).toEqual([])
    expect(a.shared.sharedAt('Shared/Family')).toBeDefined()
    expect(a.sync.pendingCount()).toBe(0)
  })

  it('does not follow the vault to another server', async () => {
    const { a } = await family()
    const other = new SharingServer()
    const log: string[] = []
    a.sync.setAdapter(new SharingAdapter(other, log))
    await a.sync.sync()
    expect(await other.readText('Shared/Family/Trip.md')).toContain('Trip')
    expect(await other.readText(RECORD)).toBeUndefined()
    expect(a.shared.sharedFolders.value).toEqual([])
    expect(a.sync.pendingCount()).toBe(0)
  })

  it('is ignored if it is not one Slate can read', async () => {
    const { server, a } = await family()
    for (const bad of [
      'not json',
      'null',
      '{"version":2,"folders":[{"id":"x","path":"Shared/Family","leave":"/a","rename":"/b"}]}',
      '{"version":1,"folders":[null,{"id":"x","path":"Shared/Family","leave":"https://evil.example/","rename":"/b"}]}',
      '{"version":1,"folders":[{"id":"x","path":"Shared/Family","leave":"//evil.example/","rename":"/b"}]}',
      '{"version":1,"folders":[{"id":"x","path":"","leave":"/a","rename":"/b"}]}',
    ]) {
      server.writeText(RECORD, bad)
      await a.sync.sync()
      expect(a.shared.sharedFolders.value, bad).toEqual([])
    }
  })
})

describe('leaving', () => {
  it('is one request, and deletes nothing for anyone', async () => {
    const { server, a } = await family()
    expect(await a.folders.deleteFolder('Shared/Family')).toBe(0)

    expect(notesIn(a.log)).toEqual(['POST /account/api/leave family'])
    expect(a.log.filter((l) => l.startsWith('DELETE'))).toEqual([])
    expect([...server.kept.get('family')!.keys()].sort()).toEqual([
      'Shared/Family/Food.md',
      'Shared/Family/Trip.md',
      'Shared/Family/list.txt',
    ])
  })

  it('takes the notes out of this vault, as files deleted elsewhere, and sends nothing back', async () => {
    const { server, a } = await family()
    const b = await makeDevice(server, 'phone')
    await b.sync.sync()
    b.log.length = 0
    await a.folders.deleteFolder('Shared/Family')
    await b.sync.sync()

    for (const d of [a, b]) {
      await d.sync.sync()
      expect(d.vault.getRaw('Shared/Family/Trip.md')).toBeUndefined()
      expect(d.vault.getRaw('Shared/Family/list.txt')).toBeUndefined()
      expect(d.vault.getText('Shared/Mine.md')).toContain('mine')
      expect(d.shared.sharedFolders.value).toEqual([])
      expect(d.folders.folderExists('Shared/Family')).toBe(false)
      // What the engine keeps of any note deleted elsewhere: its last version.
      const kept = await d.db.versionsFor('Shared/Family/Trip.md')
      expect(kept.some((v) => v.text?.includes('# Trip'))).toBe(true)
      expect(d.vault.trashItems()).toEqual([])
      expect(notesIn(d.log).filter((l) => !l.startsWith('POST'))).toEqual([])
      expect(d.sync.pendingCount()).toBe(0)
    }
    expect(server.under('Shared/Family')).toEqual([])
  })

  it('first sends an edit that was still waiting', async () => {
    const { server, a } = await family()
    await a.vault.saveNote('Shared/Family/Food.md', '# Food\n\nBread\n')
    await a.folders.deleteFolder('Shared/Family')
    expect(notesIn(a.log)).toEqual(['PUT Shared/Family/Food.md', 'POST /account/api/leave family'])
    expect(server.kept.get('family')!.get('Shared/Family/Food.md')).toContain('Bread')
  })

  it('does nothing offline', async () => {
    const { a } = await family()
    online(false)
    await expect(a.folders.deleteFolder('Shared/Family')).rejects.toThrow(/offline/i)
    expect(a.log).toEqual([])
    expect(a.vault.getText('Shared/Family/Trip.md')).toContain('Trip')
    expect(a.sync.pendingCount()).toBe(0)
  })

  it('does nothing when the server says no, and says why', async () => {
    const { server, a } = await family()
    server.refuse.set('family', 'Not today.')
    await expect(a.folders.deleteFolder('Shared')).rejects.toThrow('Not today.')
    expect(a.vault.getText('Shared/Family/Trip.md')).toContain('Trip')
    expect(a.vault.getText('Shared/Mine.md')).toContain('mine')
    await a.sync.sync()
    expect(notesIn(a.log)).toEqual(['POST /account/api/leave family'])
  })

  it('does nothing when the server cannot be reached', async () => {
    const { a } = await family()
    a.adapter.list = () => Promise.reject(new Error('No route.'))
    await expect(a.folders.deleteFolder('Shared/Family')).rejects.toThrow('No route.')
    expect(a.log).toEqual([])
    expect(a.vault.getText('Shared/Family/Trip.md')).toContain('Trip')
  })

  it('is refused while a delete in the folder waits to be sent', async () => {
    const { server, a } = await family()
    await a.vault.deleteNote('Shared/Family/Food.md')
    await expect(a.folders.deleteFolder('Shared/Family')).rejects.toThrow(/waiting to sync/)
    expect(a.log).toEqual([])
    expect(await server.readText('Shared/Family/Food.md')).toBeDefined()
  })

  it('lets no delete be queued, and no other sync start, while it goes on', async () => {
    const { a } = await family()
    let refused: unknown
    let ran = false
    a.adapter.during = async () => {
      refused = await a.vault.deleteNote('Shared/Family/Trip.md').catch((e: Error) => e.message)
      await a.vault.deleteNote('Shared/Mine.md')
      void a.sync.sync().then(() => (ran = true))
      await new Promise((r) => setTimeout(r, 20))
      expect(ran).toBe(false)
    }
    await a.folders.deleteFolder('Shared/Family')
    expect(refused).toMatch(/Family/)
    await a.sync.sync()
    expect(a.log.filter((l) => l.startsWith('DELETE'))).toEqual(['DELETE Shared/Mine.md'])
    // And it can be done again once that is over.
    expect(a.vault.frozenReason('Shared/Family/Trip.md')).toBeUndefined()
  })

  it('of a folder around it leaves the shared one and deletes the rest', async () => {
    const { server, a } = await family()
    expect(await a.folders.deleteFolder('Shared')).toBe(1)
    await a.sync.sync()
    expect(notesIn(a.log)).toEqual(['POST /account/api/leave family', 'DELETE Shared/Mine.md'])
    expect(server.kept.get('family')!.size).toBe(3)
    expect(a.vault.trashItems().map((f) => a.vault.trashTitle(f.path))).toEqual(['Mine'])
  })

  it('leaves deleting a folder inside a shared one as it was', async () => {
    const { server, a } = await family()
    server.writeText('Shared/Family/Old/Note.md', 'old')
    await a.sync.sync()
    a.log.length = 0
    expect(await a.folders.deleteFolder('Shared/Family/Old')).toBe(1)
    await a.sync.sync()
    expect(notesIn(a.log)).toEqual(['DELETE Shared/Family/Old/Note.md'])
  })
})

describe('renaming', () => {
  it('is one request, and moves no note', async () => {
    const { server, a } = await family()
    const versions = (await a.db.versionsFor('Shared/Family/Trip.md')).length
    expect(await a.folders.renameFolder('Shared/Family', 'Home')).toBe('Shared/Home')

    expect(server.under('Shared/Home').length).toBe(3)
    expect(a.vault.getText('Shared/Home/Trip.md')).toContain('Trip')
    expect(a.vault.getRaw('Shared/Family/Trip.md')).toBeUndefined()
    expect(a.shared.sharedAt('Shared/Home')).toBeDefined()
    // Its history came along, and so did the user's own link to it.
    expect((await a.db.versionsFor('Shared/Home/Trip.md')).length).toBe(versions)
    expect(a.vault.getText('Shared/Mine.md')).toContain('[[Shared/Home/Trip]]')
    // The other members' notes are not rewritten: their paths have not changed.
    expect(await server.readText('Shared/Home/Trip.md')).toContain('[[Shared/Family/Food]]')

    await a.sync.sync()
    expect(notesIn(a.log)).toEqual(['POST /account/api/move family Shared/Home', 'PUT Shared/Mine.md'])
    expect(a.sync.pendingCount()).toBe(0)
  })

  it('reaches the other device without it moving anything either', async () => {
    const { server, a } = await family()
    const b = await makeDevice(server, 'phone')
    await b.sync.sync()
    b.log.length = 0
    await a.folders.renameFolder('Shared/Family', 'Home')
    await b.sync.sync()
    expect(b.vault.getText('Shared/Home/Trip.md')).toContain('Trip')
    expect(b.vault.getRaw('Shared/Family/Trip.md')).toBeUndefined()
    expect(b.log.filter((l) => !l.startsWith('PUT') || l.includes('Family'))).toEqual([])
  })

  it('changes nothing on a clash, and says why', async () => {
    const { server, a } = await family()
    server.refuse.set('family', 'There is already something at Shared/Home.')
    await expect(a.folders.renameFolder('Shared/Family', 'Home')).rejects.toThrow('already something')
    await a.sync.sync()
    expect(a.vault.getText('Shared/Family/Trip.md')).toContain('Trip')
    expect(a.vault.getText('Shared/Mine.md')).toContain('[[Shared/Family/Trip]]')
    expect(notesIn(a.log)).toEqual(['POST /account/api/move family Shared/Home'])
  })

  it('does nothing offline', async () => {
    const { a } = await family()
    online(false)
    await expect(a.folders.renameFolder('Shared/Family', 'Home')).rejects.toThrow(/offline/i)
    expect(a.log).toEqual([])
    expect(a.vault.getText('Shared/Family/Trip.md')).toContain('Trip')
  })

  it('of a folder around it has the server move the shared one', async () => {
    const { server, a } = await family()
    await a.folders.renameFolder('Shared', 'With others')
    await a.sync.sync()
    // Mine.md is the user's own: its link follows the folder, then it moves as any note does.
    expect(notesIn(a.log).sort()).toEqual([
      'DELETE Shared/Mine.md',
      'POST /account/api/move family With others/Family',
      'PUT Shared/Mine.md',
      'PUT With others/Mine.md',
    ])
    expect(server.under('With others/Family').length).toBe(3)
    expect(a.vault.getText('With others/Family/Trip.md')).toContain('Trip')
  })

  it('of a folder around two moves both or neither', async () => {
    const { server, a } = await family()
    server.writeText('Shared/Trips/Rome.md', 'Rome')
    server.share('trips', 'Shared/Trips')
    await a.sync.sync()
    a.log.length = 0
    server.refuse.set('trips', 'No.')
    await expect(a.folders.renameFolder('Shared', 'Ours')).rejects.toThrow('No.')
    expect(server.paths.get('family')).toBe('Shared/Family')
    expect(a.vault.getText('Shared/Family/Trip.md')).toContain('Trip')
    expect(a.vault.getText('Shared/Mine.md')).toContain('mine')
    expect(a.log.filter((l) => /^(PUT|DELETE)/.test(l) && !l.includes('.backstage/'))).toEqual([])
  })
})

describe('a note in a shared folder', () => {
  it('is not encrypted', async () => {
    const { a } = await family()
    await expect(a.vault.setNoteEncrypted('Shared/Family/Trip.md', true)).rejects.toThrow(/shared folder/)
  })
})

describe('a vault without the record', () => {
  it('deletes and renames a folder note by note, as before', async () => {
    const server = new SharingServer()
    server.writeText('Shared/Family/Trip.md', 'Trip')
    server.writeText('Work/Plan.md', 'Plan')
    const a = await makeDevice(server, 'mac')
    await a.sync.sync()
    a.log.length = 0
    expect(a.shared.sharedFolders.value).toEqual([])
    await a.folders.renameFolder('Work', 'Job')
    expect(await a.folders.deleteFolder('Shared/Family')).toBe(1)
    // Both work with no connection at all, and nothing has been asked of the server.
    expect(a.log).toEqual([])
    await a.sync.sync()
    expect(notesIn(a.log).sort()).toEqual(['DELETE Shared/Family/Trip.md', 'DELETE Work/Plan.md', 'PUT Job/Plan.md'])
    expect(a.vault.trashItems().length).toBe(1)
  })
})

/* ------------------------------------------------ files used by shared notes */

describe('pictures and files', () => {
  const pic = (what: string) => new Blob([what], { type: 'image/png' })
  const at = 'attachments/2026/12/a.png'

  async function withPicture() {
    const { server, a } = await family()
    await a.vault.addAttachment(pic('mine'), at)
    return { server, a }
  }
  const textAt = (a: Awaited<ReturnType<typeof makeDevice>>, p: string) => a.vault.getText(p)
  const bytes = async (a: Awaited<ReturnType<typeof makeDevice>>, p?: string) => p && a.vault.getRaw(p)?.blob?.text()

  it('go into the shared folder with the note, and stay for the notes left behind', async () => {
    const { server, a } = await withPicture()
    await newNote(a, 'Cake.md', `![[${at}]] ![x](${at}#w=200) [[${at}|the file]]\n`)
    const to = await a.folders.moveNoteToFolder('Cake.md', 'Shared/Family')
    expect(a.vault.getText(to)).toBe(`![[${at}]] ![x](${at}#w=200) [[${at}|the file]]\n`)
    expect(a.vault.resolveEmbed(at, to)).toBe(`Shared/Family/${at}`)
    expect(a.vault.resolveAttachment(at, to)).toBe(`Shared/Family/${at}`)
    expect(await bytes(a, at)).toBe('mine')
    await a.sync.sync()
    expect(server.files.has(`Shared/Family/${at}`)).toBe(true)
    expect(server.files.has(at)).toBe(true)
  })

  it('are found by another member, who has the folder elsewhere and a file of that name', async () => {
    const { a } = await withPicture()
    // What a member with the folder at Shared/Family sees when somebody else wrote it.
    await a.vault.addAttachment(pic('theirs'), `Shared/Family/${at}`)
    await newNote(a, 'Shared/Family/Sub/Deep.md', `![[${at}]] ![[a.png]]\n`)
    expect(await bytes(a, a.vault.resolveEmbed(at, 'Shared/Family/Sub/Deep.md'))).toBe('theirs')
    expect(await bytes(a, a.vault.resolveEmbed('a.png', 'Shared/Family/Sub/Deep.md'))).toBe('theirs')
    expect(await bytes(a, a.vault.resolveAttachment('a.png', 'Shared/Family/Sub/Deep.md'))).toBe('theirs')
    expect(await bytes(a, a.vault.resolveEmbed(at, 'Shared/Mine.md'))).toBe('mine')
  })

  it('take another name where the folder has a different file of that one', async () => {
    const { a } = await withPicture()
    await a.vault.addAttachment(pic('theirs'), `Shared/Family/${at}`)
    await newNote(a, 'Cake.md', `![[${at}]]\n`)
    const to = await a.folders.moveNoteToFolder('Cake.md', 'Shared/Family')
    expect(textAt(a, to)).toBe('![[attachments/2026/12/a-2.png]]\n')
    expect(await bytes(a, a.vault.resolveEmbed('attachments/2026/12/a-2.png', to))).toBe('mine')
  })

  it('come back out with the note', async () => {
    const { a } = await family()
    await a.vault.addAttachment(pic('theirs'), `Shared/Family/${at}`)
    await newNote(a, 'Shared/Family/Cake.md', `![[${at}]]\n`)
    const to = await a.folders.moveNoteToFolder('Shared/Family/Cake.md', '')
    expect(textAt(a, to)).toBe(`![[${at}]]\n`)
    expect(await bytes(a, a.vault.resolveEmbed(at, to))).toBe('theirs')
    expect(a.vault.exists(at)).toBe(true)
    // In again: the copy that is there already serves.
    await a.folders.moveNoteToFolder(to, 'Shared/Family')
    expect(a.vault.exists('Shared/Family/attachments/2026/12/a-2.png')).toBe(false)
  })

  it('keep their names when the note moves within the folder', async () => {
    const { a } = await family()
    await a.vault.addAttachment(pic('theirs'), `Shared/Family/${at}`)
    await newNote(a, 'Shared/Family/Cake.md', `![[${at}]]\n`)
    const to = await a.folders.moveNoteToFolder('Shared/Family/Cake.md', 'Shared/Family/Sub')
    expect(textAt(a, to)).toBe(`![[${at}]]\n`)
    expect(a.vault.resolveEmbed(at, to)).toBe(`Shared/Family/${at}`)
  })

  it('and are untouched when the folder is renamed', async () => {
    const { a } = await family()
    await a.vault.addAttachment(pic('theirs'), `Shared/Family/${at}`)
    await newNote(a, 'Shared/Family/Cake.md', `![[${at}]]\n`)
    await a.sync.sync()
    await a.folders.renameFolder('Shared/Family', 'Kin')
    expect(textAt(a, 'Shared/Kin/Cake.md')).toBe(`![[${at}]]\n`)
    expect(a.vault.resolveEmbed(at, 'Shared/Kin/Cake.md')).toBe(`Shared/Kin/${at}`)
  })

  it('two notes moved into one place at once both arrive', async () => {
    const { a } = await withPicture()
    await newNote(a, 'X/Cake.md', `x ![[${at}]]\n`)
    await newNote(a, 'Y/Cake.md', `y ![[${at}]]\n`)
    const to = await Promise.all(['X', 'Y'].map((d) => a.folders.moveNoteToFolder(`${d}/Cake.md`, 'Shared/Family')))
    expect(new Set(to).size).toBe(2)
    expect(to.map((p) => textAt(a, p)![0]).sort()).toEqual(['x', 'y'])
  })
})

/* ------------------------------------------------------ sharing from Slate */

describe('sharing from Slate', () => {
  async function empty(prepare?: (s: SharingServer) => void, name = 'mac') {
    const server = new SharingServer()
    prepare?.(server)
    server.record()
    const a = await makeDevice(server, name)
    const actions = await import('./sharedactions')
    await a.sync.sync()
    a.log.length = 0
    return { server, a, actions }
  }

  it('is offered by a server that says it can, and by no other', async () => {
    const { a } = await empty()
    expect(a.shared.canShare.value).toBe(true)
    const old = await empty((s) => void (s.actions = false), 'old')
    expect(old.a.shared.canShare.value).toBe(false)
    await expect(old.actions.createShared('Family', [])).rejects.toThrow('cannot share')
    const none = await makeDevice(new SharingServer(), 'none')
    await none.sync.sync()
    expect(none.shared.canShare.value).toBe(false)
  })

  it('makes a folder and has it at once', async () => {
    const { a, actions } = await empty()
    expect(await actions.createShared('Family', ['bob'])).toBe('Shared/Family')
    expect(a.shared.sharedAt('Shared/Family')?.id).toBe('family')
    expect(await actions.people()).toEqual(['bob', 'carol'])
  })

  it('never lands on notes the server has not been sent', async () => {
    const { server, a, actions } = await empty((s) => s.invites.push({ id: 'family', name: 'Family', owner: 'bob' }))
    expect(a.shared.sharing.value.invites).toEqual([{ id: 'family', name: 'Family', owner: 'bob' }])
    await newNote(a, 'Shared/Family/Diary.md', 'private\n')
    const to = await actions.acceptInvite(a.shared.sharing.value.invites[0])
    expect(to).toBe('Shared/Family 2')
    expect(a.shared.sharing.value.invites).toEqual([])
    expect(a.shared.sharedHolding('Shared/Family/Diary.md')).toBeUndefined()
    expect(server.files.has('Shared/Family/Diary.md')).toBe(true)
  })

  it('declines, and does nothing offline', async () => {
    const { a, actions } = await empty((s) => s.invites.push({ id: 'family', name: 'Family', owner: 'bob' }))
    const [i] = a.shared.sharing.value.invites
    online(false)
    await expect(actions.declineInvite(i)).rejects.toThrow('offline')
    expect(a.log.filter((l) => l.startsWith('POST'))).toEqual([])
    online(true)
    await actions.declineInvite(i)
    expect(a.shared.sharing.value.invites).toEqual([])
  })

  it('lists shared folders apart from your own', async () => {
    const { a } = await family()
    const names = (n: { path: string; count: number; children: unknown[] }): string[] => [
      `${n.path}:${n.count}`,
      ...(n.children as Array<typeof n>).flatMap(names),
    ]
    expect(names(a.folders.ownFolderTree.value)).toEqual([':1', 'Shared:1'])
    await a.vault.deleteNote('Shared/Mine.md')
    expect(names(a.folders.ownFolderTree.value)).toEqual([':0'])
    expect(a.folders.folderNode('Shared/Family')?.count).toBe(3)
    expect(a.folders.folderNode('Shared/Fam')).toBeUndefined()
  })

  it('does not take the record for the rest of .backstage/', async () => {
    const { server, a } = await empty()
    await a.folders.createFolder('', 'Mine')
    await a.sync.sync()
    expect(server.files.has('.backstage/folders.json')).toBe(true)
    // The server stops listing the vault's own files, but still has its record.
    for (const p of [...server.files.keys()]) if (p.startsWith('.backstage/') && p !== RECORD) server.files.delete(p)
    await a.sync.sync()
    expect(a.sync.status.peek().phase).toBe('error')
    expect(a.vault.exists('.backstage/folders.json')).toBe(true)
  })
})
