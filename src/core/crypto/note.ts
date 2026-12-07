/**
 * Where tokens sit in a note: the whole body in a `slate-encrypted` fence, or a
 * selection in an inline code span. See docs/encryption.md §4.1 and §4.2.
 *
 * Front matter is never encrypted and never moved: everything here works on
 * what comes after it, so tags and properties stay readable and editable while
 * the vault is locked.
 */

import { codeRegions, parseFrontmatter } from '../markdown'
import { EncryptionError } from './errors'
import type { VaultKeys } from './keyring'
import { decryptText, encryptText } from './token'

export const FENCE_INFO = 'slate-encrypted'

/** Shaped like a token: anything looser would catch an example written with `…` in it. */
const TOKEN = String.raw`slate-enc:\d+:[a-z]+:[0-9a-f]{8}:[A-Za-z0-9+/]+={0,2}`

/**
 * The fence, at the start of a line in the body. Its token is one line, so a
 * line-based merge can never splice two of them together (§8.1).
 */
const FENCE = new RegExp(
  String.raw`(^|\n)\`\`\`${FENCE_INFO}[ \t]*\r?\n(${TOKEN})\r?\n\`\`\`[ \t]*(?:\r?\n|$)`,
  'g',
)

/** An inline token, backticks included. Base64 has no backticks, so the span cannot break. */
const INLINE = /`(slate-enc:\d+:inline:[0-9a-f]{8}:[A-Za-z0-9+/]+={0,2})`/g

/**
 * Whether a match at `at` is real, rather than an example shown inside some
 * other code block or span: no code region may start before it and contain it.
 * Only worked out once something matched, which ordinary notes never do.
 */
function outsideCode(regions: Array<[number, number]>, at: number): boolean {
  return !regions.some(([a, b]) => a < at && at < b)
}

export interface EncryptedBody {
  /** Where the body starts: the end of the front matter. */
  bodyStart: number
  /** The fence, from its opening backticks to the end of its closing line. */
  from: number
  to: number
  token: string
}

/** The note's encrypted body, if it has one. */
export function findEncryptedBody(text: string): EncryptedBody | undefined {
  const { bodyStart } = parseFrontmatter(text)
  let regions: Array<[number, number]> | undefined
  for (const m of text.slice(bodyStart).matchAll(FENCE)) {
    const from = bodyStart + m.index + m[1].length
    regions ??= codeRegions(text)
    if (outsideCode(regions, from)) {
      return { bodyStart, from, to: bodyStart + m.index + m[0].length, token: m[2] }
    }
  }
  return undefined
}

export function isEncryptedNote(text: string): boolean {
  return findEncryptedBody(text) !== undefined
}

/** Encrypt everything after the front matter. */
export async function encryptNote(text: string, keys: VaultKeys): Promise<string> {
  if (isEncryptedNote(text)) throw new EncryptionError('not-allowed', 'This note is already encrypted.')
  const { bodyStart } = parseFrontmatter(text)
  const head = text.slice(0, bodyStart)
  const token = await encryptText(keys, 'note', text.slice(bodyStart))
  const gap = head && !head.endsWith('\n') ? '\n' : ''
  return `${head}${gap}\`\`\`${FENCE_INFO}\n${token}\n\`\`\`\n`
}

/**
 * The note with its body decrypted. Throws if it is not an encrypted note.
 *
 * `stray` is set when something other than whitespace sat outside the fence,
 * such as a line another program added. It is kept where it was, around the
 * decrypted body, and is encrypted with the rest on the next save (§4.1).
 */
export async function decryptNote(
  text: string,
  keys: VaultKeys,
): Promise<{ text: string; stray: boolean }> {
  const body = findEncryptedBody(text)
  if (!body) throw new EncryptionError('format', 'This note is not encrypted.')
  const before = text.slice(body.bodyStart, body.from)
  const after = text.slice(body.to)
  const plain = await decryptText(keys, 'note', body.token)
  return {
    text: text.slice(0, body.bodyStart) + before + plain + after,
    stray: /\S/.test(before + after),
  }
}

export interface InlineToken {
  /** The code span, backticks included. */
  from: number
  to: number
  token: string
}

export function findInlineTokens(text: string): InlineToken[] {
  const found = [...text.matchAll(INLINE)]
  if (!found.length) return []
  const regions = codeRegions(text)
  return found
    .filter((m) => outsideCode(regions, m.index))
    .map((m) => ({ from: m.index, to: m.index + m[0].length, token: m[1] }))
}

export function decryptInline(token: string, keys: VaultKeys): Promise<string> {
  return decryptText(keys, 'inline', token)
}

/**
 * The note with its body and every selection decrypted: what search reads
 * while the vault is unlocked (§5.1). Nothing here is ever written back.
 *
 * A part that will not decrypt is left as it was and counted in `failed`, so a
 * damaged selection costs that selection, not the rest of the note.
 */
export async function decryptAll(
  text: string,
  keys: VaultKeys,
): Promise<{ text: string; failed: number }> {
  let failed = 0
  if (isEncryptedNote(text)) {
    try {
      text = (await decryptNote(text, keys)).text
    } catch {
      failed++
    }
  }
  let out = ''
  let at = 0
  for (const t of findInlineTokens(text)) {
    let plain: string | undefined
    try {
      plain = await decryptInline(t.token, keys)
    } catch {
      failed++
    }
    out += text.slice(at, t.from) + (plain ?? text.slice(t.from, t.to))
    at = t.to
  }
  return { text: out + text.slice(at), failed }
}

/**
 * Encrypt the text between `from` and `to` in place. Returns the new note and
 * where the token's code span now sits.
 *
 * Refused (`not-allowed`) for an empty selection, one that reaches into the
 * front matter, one in a note already encrypted whole, and one that overlaps a
 * token already there.
 */
export async function encryptSelection(
  text: string,
  from: number,
  to: number,
  keys: VaultKeys,
): Promise<{ text: string; from: number; to: number }> {
  const refuse = (why: string): never => {
    throw new EncryptionError('not-allowed', why)
  }
  if (!(Number.isInteger(from) && Number.isInteger(to) && 0 <= from && from < to && to <= text.length)) {
    refuse('Nothing is selected.')
  }
  if (from < parseFrontmatter(text).bodyStart) refuse('Properties cannot be encrypted.')
  if (isEncryptedNote(text)) refuse('This note is already encrypted.')
  if (findInlineTokens(text).some((t) => t.from < to && from < t.to)) {
    refuse('The selection includes text that is already encrypted.')
  }
  const span = `\`${await encryptText(keys, 'inline', text.slice(from, to))}\``
  return { text: text.slice(0, from) + span + text.slice(to), from, to: from + span.length }
}
