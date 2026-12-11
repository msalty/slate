import { beforeAll, describe, expect, it } from 'vitest'
import { codeRegions, parseFrontmatter, scanTags, scanTasks, scanWikiLinks } from '../markdown'
import { type VaultKeys, createKeyring } from './keyring'
import {
  decryptAll,
  decryptInline,
  decryptNote,
  encryptNote,
  encryptSelection,
  findEncryptedBody,
  findInlineTokens,
  isEncryptedNote,
} from './note'
import { decryptText, encryptText, parseToken } from './token'

let keys: VaultKeys
let otherVault: VaultKeys

beforeAll(async () => {
  keys = (await createKeyring('pw', { argon2: { m: 64, t: 1, p: 1 } })).keys
  otherVault = (await createKeyring('pw', { argon2: { m: 64, t: 1, p: 1 } })).keys
})

const FM = '---\ntags: [finance]\nkeywords: [1099]\n---\n'
const BODY = '# Taxes\n\nSee [[Accountant]] #private\n- [ ] File by April 15\n'

describe('tokens', () => {
  it('round-trip, with a fresh nonce every time', async () => {
    const a = await encryptText(keys, 'inline', 'hunter2')
    const b = await encryptText(keys, 'inline', 'hunter2')
    expect(a).not.toBe(b)
    expect(await decryptText(keys, 'inline', a)).toBe('hunter2')
  })

  it('pad short secrets to the same length', async () => {
    const short = await encryptText(keys, 'inline', 'abc')
    const longer = await encryptText(keys, 'inline', 'a much longer pass')
    expect(short).toHaveLength(longer.length)
  })

  it('pad notes to 256-byte blocks and selections to 32 (§4.4)', async () => {
    const size = async (kind: 'note' | 'inline', text: string) =>
      parseToken(await encryptText(keys, kind, text))!.data.length - 12 - 16
    expect(await size('note', 'x')).toBe(256)
    expect(await size('note', 'x'.repeat(256))).toBe(512)
    expect(await size('inline', 'x')).toBe(32)
    expect(await size('inline', 'x'.repeat(32))).toBe(64)
  })

  it('refuse the wrong kind, an unknown key, and a newer version', async () => {
    const inline = await encryptText(keys, 'inline', 'x')
    await expect(decryptText(keys, 'note', inline)).rejects.toMatchObject({ code: 'format' })
    await expect(decryptText(otherVault, 'inline', inline)).rejects.toMatchObject({ code: 'unknown-key' })
    expect(() => parseToken(inline.replace('slate-enc:1:', 'slate-enc:2:'))).toThrow(
      expect.objectContaining({ code: 'newer-format' }),
    )
    expect(parseToken('hello')).toBeUndefined()
  })

  it('refuse a token whose key ID was swapped for another key in the keyring', async () => {
    // Same vault, two keys: the ID is bound into the tag, so swapping it fails.
    const { keyring } = await createKeyring('pw', { argon2: { m: 64, t: 1, p: 1 } })
    const { rotateKey } = await import('./keyring')
    const rotated = await rotateKey(keyring, { password: 'pw' }, 'pw', { argon2: { m: 64, t: 1, p: 1 } })
    const token = await encryptText(rotated.keys, 'inline', 'x')
    const swapped = token.replace(`:${rotated.keys.current}:`, `:${keyring.current}:`)
    await expect(decryptText(rotated.keys, 'inline', swapped)).rejects.toMatchObject({ code: 'corrupt' })
  })
})

describe('encryptNote / decryptNote', () => {
  it('leave the front matter as it was and give back the exact note', async () => {
    for (const note of [FM + BODY, BODY, `${FM}`, '', '---\r\na: 1\r\n---\r\nCRLF\r\nbody\r\n', '﻿BOM']) {
      const enc = await encryptNote(note, keys)
      expect(isEncryptedNote(enc)).toBe(true)
      expect(parseFrontmatter(enc).raw).toBe(parseFrontmatter(note).raw)
      expect(await decryptNote(enc, keys)).toEqual({ text: note, stray: false })
    }
  })

  it('puts the token on a single line between the fences', async () => {
    const enc = await encryptNote(FM + BODY, keys)
    expect(enc.slice(FM.length).split('\n')).toEqual(['```slate-encrypted', expect.stringMatching(/^slate-enc:1:note:/), '```', ''])
  })

  it('starts a new line after front matter that lacks one', async () => {
    const enc = await encryptNote('---\na: 1\n---', keys)
    expect(enc.startsWith('---\na: 1\n---\n```slate-encrypted\n')).toBe(true)
  })

  it('hides the body from tags, links and tasks', async () => {
    const enc = await encryptNote(FM + BODY, keys)
    expect(scanTags(enc)).toEqual([])
    expect(scanWikiLinks(enc)).toEqual([])
    expect(scanTasks(enc)).toEqual([])
    expect(parseFrontmatter(enc).data.tags).toEqual(['finance'])
  })

  it('keeps stray text where it was, and says so', async () => {
    const enc = await encryptNote(FM + BODY, keys)
    const fence = enc.slice(FM.length)
    const strayed = `${FM}Added.\n${fence}Also.\n`
    expect(await decryptNote(strayed, keys)).toEqual({ text: `${FM}Added.\n${BODY}Also.\n`, stray: true })
  })

  it('will not encrypt twice', async () => {
    const enc = await encryptNote(BODY, keys)
    await expect(encryptNote(enc, keys)).rejects.toMatchObject({ code: 'not-allowed' })
  })

  it('does not mistake an example inside another code block for an encrypted note', async () => {
    const real = (await encryptNote('x', keys)).trimEnd()
    const doc = `# Format\n\n~~~markdown\n${real}\n~~~\n`
    expect(isEncryptedNote(doc)).toBe(false)
    expect(findInlineTokens('```\n`slate-enc:1:inline:00000000:AAAA`\n```\n')).toEqual([])
  })

  it('does not take a placeholder with an ellipsis for a token', () => {
    expect(isEncryptedNote('```slate-encrypted\nslate-enc:1:note:7f3a9c2e:q3V0Ia…\n```\n')).toBe(false)
  })

  it('reports where the fence is', async () => {
    const enc = await encryptNote(FM + BODY, keys)
    const found = findEncryptedBody(enc)!
    expect(found.bodyStart).toBe(FM.length)
    expect(found.from).toBe(FM.length)
    expect(found.to).toBe(enc.length)
    // The fence is one code region from its first backtick, so the index skips all of it.
    expect(codeRegions(enc)).toContainEqual([found.from, expect.any(Number)])
  })
})

describe('encryptSelection', () => {
  const note = `${FM}Bank login: hunter2 — ask first.\n`
  const from = note.indexOf('hunter2')
  const to = from + 'hunter2'.length

  it('replaces the selection with a code span that decrypts back to it', async () => {
    const out = await encryptSelection(note, from, to, keys)
    const [token] = findInlineTokens(out.text)
    expect(token).toEqual({ from: out.from, to: out.to, token: expect.stringMatching(/^slate-enc:1:inline:/) })
    expect(out.text.slice(out.to)).toBe(' — ask first.\n')
    expect(await decryptInline(token.token, keys)).toBe('hunter2')
    expect((await decryptAll(out.text, keys)).text).toBe(note)
  })

  it('takes selections spanning lines', async () => {
    const text = 'a\nline one\nline two\nb'
    const out = await encryptSelection(text, 2, 19, keys)
    expect(out.text.split('\n')).toHaveLength(3)
    expect((await decryptAll(out.text, keys)).text).toBe(text)
  })

  it('refuses what the format rules out', async () => {
    const once = await encryptSelection(note, from, to, keys)
    const refusals: Array<[string, number, number]> = [
      [note, from, from],
      [note, 3, 10],
      [await encryptNote(note, keys), 0, 1],
      [once.text, once.from - 2, once.from + 3],
    ]
    for (const [text, a, b] of refusals) {
      await expect(encryptSelection(text, a, b, keys)).rejects.toMatchObject({ code: 'not-allowed' })
    }
  })
})

describe('decryptAll', () => {
  it('decrypts a body and the selections inside it', async () => {
    const inner = await encryptSelection('pin: 1234', 5, 9, keys)
    const enc = await encryptNote(FM + inner.text, keys)
    expect(await decryptAll(enc, keys)).toEqual({ text: `${FM}pin: 1234`, failed: 0 })
  })

  it('leaves a part that will not decrypt as it was, and counts it', async () => {
    const good = await encryptSelection('a b', 0, 1, keys)
    const foreign = await encryptSelection('c', 0, 1, otherVault)
    const text = `${good.text} ${foreign.text}`
    expect(await decryptAll(text, keys)).toEqual({ text: `a b ${foreign.text}`, failed: 1 })
  })
})
