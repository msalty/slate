/**
 * Inline secrets: a selection encrypted in place (docs/encryption.md §4.2).
 * Searchable while unlocked, never structural, and never shown in a snippet,
 * an excerpt or a task row (§5.1, §5.2).
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

const FAST = { argon2: { m: 64, t: 1, p: 1 } }

type Device = {
  vault: typeof import('./vault')
  enc: typeof import('./encryption')
  sealed: typeof import('./sealed')
  markdown: typeof import('./markdown')
}

let seq = 0
const stops: Array<() => void> = []

afterEach(() => {
  for (const stop of stops.splice(0)) stop()
})

async function makeDevice(): Promise<Device> {
  vi.resetModules()
  ;(globalThis as { __SLATE_DB__?: string }).__SLATE_DB__ = `slate-inline-${++seq}`
  const vault = await import('./vault')
  const devices = await import('./devices')
  const vaults = await import('./vaults')
  const d: Device = {
    vault,
    enc: await import('./encryption'),
    sealed: await import('./sealed'),
    markdown: await import('./markdown'),
  }
  vaults.activeVaultId.value = `inline-${seq}`
  devices.setLocalDevice('id-a', 'a')
  await vault.initVault()
  stops.push(await d.enc.startEncryption())
  const pending = await d.enc.prepareEncryption('pw', FAST)
  await pending.finish()
  return d
}

const NOTE = `---
tags: [home]
---
# Router

The wifi password is hunter2-orchid and the router is upstairs.

- [ ] Change hunter2-orchid soon
`

const SECRET = 'hunter2-orchid'

/** What the editor does: encrypt the first occurrence of `what` and save. */
async function encryptWord(d: Device, path: string, what = SECRET, nth = 0): Promise<string> {
  const text = d.vault.getText(path)!
  let at = -1
  for (let i = 0; i <= nth; i++) at = text.indexOf(what, at + 1)
  const out = await d.sealed.sealSelection(text, at, at + what.length)
  await d.vault.saveNote(path, out.text)
  return out.token
}

const stored = (d: Device, path: string) => d.vault.getRaw(path)!.text!
const found = (d: Device, q: string) => d.vault.search(q).map((h) => h.entry.path)

describe('encrypting a selection', () => {
  it('stores a token in a code span, and finds the note by what it says while unlocked', async () => {
    const d = await makeDevice()
    const path = await d.vault.createNote('', 'Router', NOTE)
    const token = await encryptWord(d, path)

    const text = stored(d, path)
    expect(text).toContain(`The wifi password is \`${token}\` and the router`)
    expect(text.match(/hunter2-orchid/g)).toHaveLength(1) // the task line is untouched
    expect(token).toMatch(/^slate-enc:1:inline:[0-9a-f]{8}:/)
    expect(d.sealed.inlineFor(token)).toBe(SECRET)

    const hits = d.vault.search('orchid')
    expect(hits.map((h) => h.entry.path)).toEqual([path])
  })

  it('never shows a secret in a snippet, an excerpt or a task row', async () => {
    const d = await makeDevice()
    const path = await d.vault.createNote('', 'Router', NOTE)
    await encryptWord(d, path)
    await encryptWord(d, path) // now the one on the task line

    const [hit] = d.vault.search('orchid')
    expect(hit.snippet).toBe('🔒 Match in encrypted text')

    const [near] = d.vault.search('upstairs')
    expect(near.snippet).toContain('🔒')
    expect(near.snippet).not.toContain('orchid')
    expect(near.snippet).not.toContain('slate-enc')

    const e = d.vault.getEntry(path)!
    expect(e.excerpt).toBe('The wifi password is 🔒 and the router is upstairs.')
    expect(d.markdown.maskSecrets(e.tasks[0].text)).toBe('Change 🔒 soon')
  })

  it('is not searchable while locked, and its base64 never is', async () => {
    const d = await makeDevice()
    const path = await d.vault.createNote('', 'Router', NOTE.replace('\n- [ ] Change hunter2-orchid soon\n', ''))
    const token = await encryptWord(d, path)
    const b64 = token.split(':')[4].slice(4, 12)

    await d.enc.lockVault()
    expect(found(d, 'orchid')).toEqual([])
    expect(found(d, b64)).toEqual([])
    expect(found(d, 'upstairs')).toEqual([path])
    expect(d.vault.search('upstairs')[0].snippet).toContain('🔒')

    await d.enc.unlockVault({ password: 'pw' })
    await d.sealed.whenOpened()
    expect(found(d, 'orchid')).toEqual([path])
    expect(found(d, b64)).toEqual([])
  })

  it('never becomes a tag, link or task, locked or unlocked', async () => {
    const d = await makeDevice()
    const path = await d.vault.createNote('', 'Plan', 'See #hidden [[Target]] here.\n')
    const text = d.vault.getText(path)!
    const at = text.indexOf('#hidden')
    const out = await d.sealed.sealSelection(text, at, text.indexOf(' here'))
    await d.vault.saveNote(path, out.text)
    const e = d.vault.getEntry(path)!
    expect(e.tags).toEqual([])
    expect(e.links).toEqual([])
    expect(found(d, 'target')).toEqual([path])
  })

  it('is refused in front matter, in an encrypted note, over another secret, and while locked', async () => {
    const d = await makeDevice()
    const text = '---\ntags: [x]\n---\nOne two three\n'
    await expect(d.sealed.sealSelection(text, 4, 9)).rejects.toMatchObject({ code: 'not-allowed' })
    const once = await d.sealed.sealSelection(text, text.indexOf('two'), text.indexOf(' three'))
    await expect(d.sealed.sealSelection(once.text, once.from - 2, once.to + 2)).rejects.toMatchObject({
      code: 'not-allowed',
    })
    const whole = await d.sealed.sealText(text)
    await expect(d.sealed.sealSelection(whole, whole.length - 5, whole.length - 2)).rejects.toMatchObject({
      code: 'not-allowed',
    })
    await d.enc.lockVault()
    await expect(d.sealed.sealSelection(text, 20, 23)).rejects.toMatchObject({ code: 'locked' })
    await expect(d.sealed.sealSecret('x')).rejects.toMatchObject({ code: 'locked' })
  })

  it('is decrypted in the background after unlock, inside an encrypted note too', async () => {
    const d = await makeDevice()
    const path = await d.vault.createNote('', 'Router', NOTE)
    await encryptWord(d, path)
    expect(await d.vault.setNoteEncrypted(path, true)).toBe(true)

    await d.enc.lockVault()
    expect(found(d, 'orchid')).toEqual([])
    await d.enc.unlockVault({ password: 'pw' })
    await d.sealed.whenOpened()
    // The body first, then the secret inside it.
    expect(d.vault.getText(path)).toContain('`slate-enc:1:inline:')
    expect(d.vault.search('orchid').map((h) => h.snippet)).toEqual(['🔒 Match in encrypted text'])
    expect(d.vault.search('change')[0].snippet).toContain('hunter2-orchid') // the plain one
    expect(d.vault.search('password is')[0].snippet).toContain('🔒')
  })

  it('an edited secret is a new token, remembered without decrypting', async () => {
    const d = await makeDevice()
    const path = await d.vault.createNote('', 'Router', NOTE.replace('\n- [ ] Change hunter2-orchid soon\n', ''))
    const token = await encryptWord(d, path)
    const span = await d.sealed.sealSecret('maple-quartz')
    const next = d.vault.getText(path)!.replace(`\`${token}\``, span)
    await d.vault.saveNote(path, next)
    expect(span).not.toContain(token)
    expect(d.sealed.inlineFor(span.slice(1, -1))).toBe('maple-quartz')
    expect(found(d, 'maple')).toEqual([path])
    expect(d.vault.search('password is')[0].snippet).not.toContain('orchid')
  })

  it('a damaged token costs that secret, not the note', async () => {
    const d = await makeDevice()
    const path = await d.vault.createNote('', 'Router', NOTE)
    const token = await encryptWord(d, path)
    const b64 = token.split(':')[4]
    const broken = token.replace(b64, (b64[0] === 'A' ? 'B' : 'A') + b64.slice(1))
    await d.vault.saveNote(path, d.vault.getText(path)!.replace(token, broken))
    await d.enc.lockVault()
    await d.enc.unlockVault({ password: 'pw' })
    await d.sealed.whenOpened()
    expect(d.sealed.inlineFailure(broken)?.code).toBeTruthy()
    expect(found(d, 'upstairs')).toEqual([path])
  })
})

describe('inline secrets and AI', () => {
  it('go as [encrypted], or as what they say where decrypted content may be sent', async () => {
    const d = await makeDevice()
    const aitext = await import('./aitext')
    const settings = await import('./settings')
    const allow = (on: boolean) => settings.update({ ai: { ...settings.settings.peek().ai, sendDecrypted: on } })
    const path = await d.vault.createNote('', 'Router', NOTE)
    await encryptWord(d, path)

    allow(false)
    let read = aitext.aiText(path)!
    expect(read.kind).toBe('plain')
    expect(read.text).toContain('The wifi password is [encrypted] and')
    expect(read.text).not.toContain('slate-enc')

    allow(true)
    read = aitext.aiText(path)!
    expect(read.kind).toBe('decrypted') // so a summary of it is saved encrypted
    expect(read.text).toContain('The wifi password is hunter2-orchid and')

    await d.enc.lockVault()
    read = aitext.aiText(path)!
    expect(read.kind).toBe('plain')
    expect(read.text).toContain('[encrypted]')
  })
})

describe('maskSecrets', () => {
  it('turns tokens into a padlock in previews, headings included', async () => {
    const d = await makeDevice()
    const t = '`slate-enc:1:inline:0123abcd:QUJDREVGR0g=`'
    expect(d.markdown.maskSecrets(`a ${t} b`)).toBe('a 🔒 b')
    expect(d.markdown.stripInline(`**a** ${t}`)).toBe('a 🔒')
    expect(d.markdown.scanHeadings(`## Wifi ${t}\n`)[0].text).toBe('Wifi 🔒')
    // An example in prose without its backticks is left alone.
    expect(d.markdown.maskSecrets('slate-enc:1:inline:0123abcd:QUJD')).toBe('slate-enc:1:inline:0123abcd:QUJD')
  })
})
