/**
 * Encrypted notes in the vault: what is indexed and searched locked and
 * unlocked, how every writer is made to encrypt, and what arrives by sync.
 * See docs/encryption.md §5 and §8.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryAdapter, MemoryServer } from '../adapters/memory'

const FAST = { argon2: { m: 64, t: 1, p: 1 } }

type Device = {
  vault: typeof import('./vault')
  sync: typeof import('./sync')
  enc: typeof import('./encryption')
  sealed: typeof import('./sealed')
  db: typeof import('./db')
}

let seq = 0
const stops: Array<() => void> = []

afterEach(() => {
  for (const stop of stops.splice(0)) stop()
})

/** What the fake model was sent, and what it says back. */
const sent: string[] = []

async function makeDevice(name: string, server?: MemoryServer): Promise<Device> {
  vi.resetModules()
  sent.length = 0
  vi.doMock('../adapters/llm', () => ({
    streamText: async (_ai: unknown, _system: string, user: string) => {
      sent.push(user)
      return 'An answer.'
    },
  }))
  ;(globalThis as { __SLATE_DB__?: string }).__SLATE_DB__ = `slate-encnotes-${name}-${++seq}`
  const vault = await import('./vault')
  const sync = await import('./sync')
  const devices = await import('./devices')
  const vaults = await import('./vaults')
  const d: Device = {
    vault,
    sync,
    enc: await import('./encryption'),
    sealed: await import('./sealed'),
    db: await import('./db'),
  }
  vaults.activeVaultId.value = `${name}-${seq}`
  devices.setLocalDevice(`id-${name}`, name)
  await vault.initVault()
  if (server) {
    sync.setAdapter(new MemoryAdapter(server))
    sync.setDeviceLabel(name)
  }
  stops.push(await d.enc.startEncryption())
  return d
}

async function setUp(d: Device, password = 'pw'): Promise<string> {
  const pending = await d.enc.prepareEncryption(password, FAST)
  await pending.finish()
  return pending.recoveryKey
}

const NOTE = `---
tags: [finance]
keywords: [brokerage]
---
# Taxes

Owed to [[Accountant]] #private

- [ ] File the return 📅 2027-04-15
`

async function encryptedNote(d: Device, text = NOTE, title = 'Taxes'): Promise<string> {
  const path = await d.vault.createNote('', title, text)
  expect(await d.vault.setNoteEncrypted(path, true)).toBe(true)
  return path
}

const stored = (d: Device, path: string) => d.vault.getRaw(path)!.text!
const entry = (d: Device, path: string) => d.vault.getEntry(path)!
const found = (d: Device, q: string) => d.vault.search(q).map((h) => h.entry.path)

describe('encrypting a note', () => {
  it('stores ciphertext under the front matter, and reads exactly as before while unlocked', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    const path = await encryptedNote(d)

    const text = stored(d, path)
    expect(text.startsWith('---\ntags: [finance]\nkeywords: [brokerage]\n---\n```slate-encrypted\nslate-enc:1:note:')).toBe(true)
    expect(text).not.toContain('Accountant')
    expect(d.vault.getText(path)).toBe(NOTE)

    const e = entry(d, path)
    expect(e.encrypted).toBe('open')
    expect(e.tags.sort()).toEqual(['finance', 'private'])
    expect(e.links).toEqual(['Accountant'])
    expect(e.tasks.map((t) => t.text)).toEqual(['File the return'])
    expect(e.excerpt).toBe('Owed to Accountant #private')
    expect(found(d, 'accountant')).toEqual([path])
  })

  it('is refused while locked, and is a no-op on a note that already is', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    const path = await encryptedNote(d)
    expect(await d.vault.setNoteEncrypted(path, true)).toBe(false)
    const plain = await d.vault.createNote('', 'Plain', 'hello')
    await d.enc.lockVault()
    await expect(d.vault.setNoteEncrypted(plain, true)).rejects.toMatchObject({ code: 'locked' })
    expect(stored(d, plain)).toBe('hello')
  })

  it('can drop the plain-text copies kept in version history', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    const path = await d.vault.createNote('', 'Diary', 'first')
    await d.vault.saveNote(path, 'second')
    const kept = await d.vault.createNote('', 'Kept', 'first')
    await d.vault.saveNote(kept, 'second')

    await d.vault.setNoteEncrypted(path, true, { dropPlainVersions: true })
    await d.vault.setNoteEncrypted(kept, true)
    expect(await d.db.versionsFor(path)).toEqual([])
    // Kept, though without 'second': ordinary edits a moment apart coalesce into one version.
    expect((await d.db.versionsFor(kept)).map((v) => v.text)).toContain('first')
  })

  it('decrypts for good with Remove encryption, and only while unlocked', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    const path = await encryptedNote(d)
    await d.enc.lockVault()
    await expect(d.vault.setNoteEncrypted(path, false)).rejects.toMatchObject({ code: 'locked' })
    await d.enc.unlockVault({ password: 'pw' })
    expect(await d.vault.setNoteEncrypted(path, false)).toBe(true)
    expect(stored(d, path)).toBe(NOTE)
    expect(entry(d, path).encrypted).toBeUndefined()
  })
})

describe('locked and unlocked views', () => {
  it('locked, keeps the front matter and nothing of the body', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    const path = await encryptedNote(d)
    await d.enc.lockVault()

    const e = entry(d, path)
    expect(e.encrypted).toBe('sealed')
    expect(e.tags).toEqual(['finance'])
    expect(e.links).toEqual([])
    expect(e.tasks).toEqual([])
    expect(e.excerpt).toBe('')
    expect(d.vault.tasks.value).toEqual([])
    expect(d.vault.getText(path)).toBe('---\ntags: [finance]\nkeywords: [brokerage]\n---\n')

    expect(found(d, 'accountant')).toEqual([])
    expect(found(d, 'brokerage')).toEqual([path])
    expect(found(d, 'taxes')).toEqual([path])
  })

  it('unlocked again, decrypts in the background and brings it all back', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    const path = await encryptedNote(d)
    await d.enc.lockVault()
    await d.enc.unlockVault({ password: 'pw' })
    await d.sealed.whenOpened()

    expect(entry(d, path).encrypted).toBe('open')
    expect(entry(d, path).tags.sort()).toEqual(['finance', 'private'])
    expect(found(d, 'accountant')).toEqual([path])
  })

  it('links from an encrypted note count as backlinks only while unlocked', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    const target = await d.vault.createNote('', 'Accountant', 'Jo')
    const path = await encryptedNote(d)
    expect(d.vault.backlinkMap.value.get(target)).toEqual([path])
    await d.enc.lockVault()
    expect(d.vault.backlinkMap.value.get(target)).toBeUndefined()
  })

  it('searches decrypted bodies through the search index too', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    const path = await encryptedNote(d)
    d.vault.warmSearchIndex(true)
    expect(found(d, 'accountant')).toEqual([path])
    await d.enc.lockVault()
    expect(found(d, 'accountant')).toEqual([])
    await d.enc.unlockVault({ password: 'pw' })
    await d.sealed.whenOpened()
    expect(found(d, 'accountant')).toEqual([path])
  })

  it('knows a file is used in an encrypted note while unlocked, and says it cannot while locked', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    const file = await d.vault.addAttachment(new Blob(['x'], { type: 'image/png' }), 'attachments/scan.png')
    const path = await encryptedNote(d, `# Taxes\n\n![](${file})\n`)
    expect([...d.vault.orphanFiles.value]).toEqual([])
    expect(d.vault.fileUses.value.get(file)).toEqual([path])
    expect(d.vault.unreadableNotes.value).toBe(0)

    await d.enc.lockVault()
    expect(d.vault.fileUses.value.has(file)).toBe(false)
    expect(d.vault.unreadableNotes.value).toBe(1)

    await d.enc.unlockVault({ password: 'pw' })
    await vi.waitFor(() => expect(d.vault.fileUses.value.get(file)).toEqual([path]))
    expect(d.vault.unreadableNotes.value).toBe(0)
  })

  it('keeps a damaged note in its locked view, and says why', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    const path = await encryptedNote(d)
    const text = stored(d, path)
    const broken = text.replace(/(slate-enc:1:note:[0-9a-f]{8}:)(.)/, (_, p, c) => p + (c === 'A' ? 'B' : 'A'))
    // As another program, or a damaged sync, might leave it.
    await d.vault.saveNote(path, broken)
    await d.sealed.whenOpened()

    expect(entry(d, path).encrypted).toBe('sealed')
    expect(d.vault.encryptionFailure(path)?.code).toBe('corrupt')
    // Its properties can still be changed.
    await d.vault.editNote(path, (t) => t.replace('finance', 'money'))
    expect(entry(d, path).tags).toEqual(['money'])
  })
})

describe('writing to an encrypted note', () => {
  it('hands writers the decrypted text, and stores their result encrypted afresh', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    const path = await encryptedNote(d)
    const before = stored(d, path)

    let seen = ''
    await d.vault.editNote(path, (t) => {
      seen = t
      return t.replace('Owed to', 'Paid to')
    })
    expect(seen).toBe(NOTE)
    expect(stored(d, path)).not.toBe(before)
    expect(stored(d, path)).not.toContain('Paid')
    expect(d.vault.getText(path)).toContain('Paid to [[Accountant]]')
    expect(entry(d, path).excerpt).toBe('Paid to Accountant #private')
  })

  it('ticks a task from the task list without leaving plaintext behind', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    const path = await encryptedNote(d)
    const task = d.vault.tasks.value[0]
    expect(await d.vault.toggleTask(path, task.line, task.text)).toBe(true)
    expect(stored(d, path)).not.toContain('[x]')
    expect(d.vault.getText(path)).toContain('- [x] File the return')
  })

  it('while locked, changes the front matter and leaves the ciphertext untouched', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    const path = await encryptedNote(d)
    await d.enc.lockVault()
    const token = stored(d, path).split('\n').find((l) => l.startsWith('slate-enc:'))

    await d.vault.editNote(path, (t) => t.replace('tags: [finance]', 'tags: [finance, 2026]'))
    expect(stored(d, path)).toContain('tags: [finance, 2026]')
    expect(stored(d, path)).toContain(token)
    expect(entry(d, path).tags.sort()).toEqual(['2026', 'finance'])
  })

  it('while locked, gives a note without front matter its first property', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    const path = await encryptedNote(d, 'just a body\n', 'Bare')
    await d.enc.lockVault()
    const token = stored(d, path).split('\n')[1]
    const { addProperty } = await import('./properties')
    await d.vault.saveNote(path, addProperty(stored(d, path), 'status', 'filed'))
    expect(stored(d, path).startsWith('---\nstatus: filed\n---\n')).toBe(true)
    expect(stored(d, path)).toContain(token)
    await d.enc.unlockVault({ password: 'pw' })
    await d.sealed.whenOpened()
    expect(d.vault.getText(path)).toContain('just a body')
  })

  it('while locked, refuses ciphertext other than what is stored', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    const path = await encryptedNote(d)
    const old = stored(d, path)
    await d.vault.editNote(path, (t) => t.replace('Owed', 'Paid'))
    await d.enc.lockVault()
    await expect(d.vault.saveNote(path, old)).rejects.toMatchObject({ code: 'locked' })
  })

  it('while locked, refuses anything that touches the body', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    const path = await encryptedNote(d)
    await d.enc.lockVault()
    const before = stored(d, path)
    await expect(d.vault.editNote(path, (t) => `${t}appended\n`)).rejects.toMatchObject({ code: 'locked' })
    await expect(d.vault.saveNote(path, '# Replaced\n')).rejects.toMatchObject({ code: 'locked' })
    expect(stored(d, path)).toBe(before)
  })

  it('keeps an encrypted text handed back as it is, such as an old version restored', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    const path = await encryptedNote(d)
    const old = stored(d, path)
    await d.vault.editNote(path, (t) => t.replace('Owed', 'Paid'))
    await d.vault.saveNote(path, old)
    expect(stored(d, path)).toBe(old)
    await d.sealed.whenOpened()
    expect(d.vault.getText(path)).toBe(NOTE)
  })

  it('encrypts an editor save marked sealed even if the note was deleted meanwhile', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    const path = await encryptedNote(d)
    await d.vault.deleteNote(path)
    await d.vault.saveNote(path, 'the buffer', { sealed: true })
    expect(stored(d, path)).toContain('```slate-encrypted')
    expect(stored(d, path)).not.toContain('the buffer')
    expect(d.vault.getText(path)).toBe('the buffer')
  })

  it('updates links inside encrypted notes when a note is renamed, while unlocked', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    const target = await d.vault.createNote('', 'Accountant', 'Jo')
    const path = await encryptedNote(d)
    await d.vault.renameNote(target, 'Tax Adviser')
    expect(d.vault.getText(path)).toContain('Owed to [[Tax Adviser]]')
    expect(stored(d, path)).not.toContain('Tax Adviser')
    expect(entry(d, path).links).toEqual(['Tax Adviser'])
  })

  it('updates links in the front matter of an encrypted note while locked, and not in its body', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    const target = await d.vault.createNote('', 'Accountant', 'Jo')
    const path = await encryptedNote(d, `---\nwho: "[[Accountant]]"\n---\nSee [[Accountant]]\n`)
    await d.enc.lockVault()
    await d.vault.renameNote(target, 'Adviser')
    expect(stored(d, path)).toContain('who: "[[Adviser]]"')
    await d.enc.unlockVault({ password: 'pw' })
    await d.sealed.whenOpened()
    expect(d.vault.getText(path)).toContain('See [[Accountant]]')
  })

  it('stays renamed when the editor saves what it held under the old name', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    const path = await encryptedNote(d)
    const held = d.vault.getText(path)!
    const next = await d.vault.renameNote(path, 'Tax Adviser')
    // What the editor does as a rename lands: save its buffer for the path it had.
    await d.vault.saveNote(path, held, { sealed: true })
    expect(d.vault.getRaw(path)?.deleted).toBe(true)
    expect(d.vault.notes.value.map((n) => n.path)).toEqual([next])
  })

  it('brings a renamed note back encrypted if the editor held edits it hadn’t saved', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    const path = await encryptedNote(d)
    const held = d.vault.getText(path)! + 'Typed just before.\n'
    await d.vault.renameNote(path, 'Tax Adviser')
    await d.vault.saveNote(path, held, { sealed: true })
    expect(d.vault.getRaw(path)?.deleted).toBe(false)
    expect(stored(d, path)).toContain('```slate-encrypted')
    expect(stored(d, path)).not.toContain('Typed just before')
    expect(d.vault.getText(path)).toBe(held)
  })

  it('updates links in an encrypted note renamed just after unlocking, before it has been decrypted', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    const target = await d.vault.createNote('', 'Accountant', 'Jo')
    const path = await encryptedNote(d)
    await d.enc.lockVault()
    await d.enc.unlockVault({ password: 'pw' })
    // What “Unlock and rename” does: rename at once, not after the background pass.
    await d.vault.renameNote(target, 'Tax Adviser')
    await d.sealed.whenOpened()
    expect(d.vault.getText(path)).toContain('Owed to [[Tax Adviser]]')
  })
})

describe('sync', () => {
  it('decrypts a note that arrives encrypted, once unlocked here', async () => {
    const server = new MemoryServer()
    const a = await makeDevice('a', server)
    await setUp(a)
    const path = await encryptedNote(a)
    await a.sync.sync()

    const b = await makeDevice('b', server)
    await b.sync.sync()
    await b.sealed.whenOpened()
    expect(b.vault.getEntry(path)?.encrypted).toBe('sealed')
    expect(b.vault.getEntry(path)?.tags).toEqual(['finance'])

    await b.enc.unlockVault({ password: 'pw' })
    await b.sealed.whenOpened()
    expect(b.vault.getEntry(path)?.encrypted).toBe('open')
    expect(b.vault.getText(path)).toBe(NOTE)

    // An edit made on a, unlocked on b, is decrypted as it arrives.
    await a.vault.editNote(path, (t) => t.replace('Owed', 'Paid'))
    await a.sync.sync()
    await b.sync.sync()
    await b.sealed.whenOpened()
    expect(b.vault.getText(path)).toContain('Paid to')
  })
})

describe('performance', () => {
  it('decrypts a thousand notes on unlock in well under a few seconds', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    const body = 'A paragraph of ordinary prose that runs to a sensible length. '.repeat(20)
    for (let i = 0; i < 1000; i++) await d.vault.createNote('', `N${i}`, `# N${i}\n\n${body} #t${i % 7}\n`)
    for (const e of d.vault.notes.value) await d.vault.setNoteEncrypted(e.path, true)
    await d.enc.lockVault()
    expect(d.vault.notes.value.every((e) => e.encrypted === 'sealed')).toBe(true)

    const t0 = performance.now()
    await d.enc.unlockVault({ password: 'pw' })
    await d.sealed.whenOpened()
    const ms = performance.now() - t0
    expect(d.vault.notes.value.every((e) => e.encrypted === 'open')).toBe(true)
    console.log(`[perf] unlock + decrypt + reindex of 1000 notes: ${ms.toFixed(0)} ms`)
    expect(ms).toBeLessThan(10_000)
  }, 120_000)
})

describe('AI', () => {
  async function withNotes() {
    const d = await makeDevice('a')
    await setUp(d)
    const path = await encryptedNote(d)
    const plain = await d.vault.createNote('', 'Groceries', '# Groceries\n\nbrokerage milk\n')
    const settings = await import('./settings')
    const allow = (on: boolean) => settings.update({ ai: { ...settings.settings.peek().ai, sendDecrypted: on } })
    return { d, path, plain, allow, ai: await import('./aitext') }
  }

  it('sends an encrypted note decrypted only while unlocked and allowed', async () => {
    const { d, path, plain, allow, ai } = await withNotes()
    expect(ai.aiText(plain)?.kind).toBe('plain')
    expect(ai.aiText(path)).toMatchObject({ kind: 'withheld', why: 'not-allowed' })
    expect(ai.aiText(path)?.text).not.toContain('Accountant')
    allow(true)
    expect(ai.aiText(path)).toMatchObject({ kind: 'decrypted', text: NOTE })
    await d.enc.lockVault()
    expect(ai.aiMayRead(path)).toBe('locked')
  })

  it('answers from properties alone unless allowed, and says so', async () => {
    const { path, allow } = await withNotes()
    const { askTurn } = await import('../app/ask')
    const seen: boolean[] = []
    const off = await askTurn('what about brokerage?', '', 'all', 'Chat.md', {
      terms: ['brokerage'],
      onSources: (dec) => void seen.push(dec),
    })
    expect(sent.at(-1)).toContain('keywords: [brokerage]')
    expect(sent.at(-1)).not.toContain('Owed to')
    expect(off.provenance.encryptedWithheld).toEqual({ locked: 0, notAllowed: 1 })

    allow(true)
    const on = await askTurn('what about brokerage?', '', 'all', 'Chat.md', {
      terms: ['brokerage'],
      onSources: (dec) => void seen.push(dec),
    })
    expect(sent.at(-1)).toContain('Owed to [[Accountant]]')
    expect(on.provenance.encryptedWithheld).toBeUndefined()
    expect(seen).toEqual([false, true])
    expect(path).toBeTruthy()
  })

  it('refuses to continue an encrypted conversation it may not read', async () => {
    const { d, allow } = await withNotes()
    const { askTurn } = await import('../app/ask')
    const chat = await d.vault.createNote('', 'Chat', '---\ntype: conversation\n---\n')
    await d.vault.setNoteEncrypted(chat, true)
    await expect(askTurn('q', '', 'all', chat, { terms: ['x'] })).rejects.toThrow(/encrypted/)
    allow(true)
    await expect(askTurn('q', '', 'all', chat, { terms: ['x'] })).resolves.toBeTruthy()
  })

  it('saves a summary made from decrypted notes encrypted', async () => {
    const { d, path, plain, allow } = await withNotes()
    const summarise = await import('../app/summarise')
    const entries = [d.vault.getEntry(path)!, d.vault.getEntry(plain)!]

    const off = summarise.planFor(entries)
    expect(off.decrypted).toBe(false)
    expect(off.withheld.notAllowed).toBe(1)

    allow(true)
    const on = summarise.planFor(entries)
    expect(on.decrypted).toBe(true)
    const body = await summarise.runSummary('these', on)
    const out = await summarise.writeSummaryNote('these', body, 2, on.decrypted)
    expect(stored(d, out)).toContain('```slate-encrypted')
    expect(stored(d, out)).not.toContain('An answer.')
    await d.sealed.whenOpened()
    expect(d.vault.getText(out)).toContain('An answer.')
  })
})
