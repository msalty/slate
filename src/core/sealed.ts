/**
 * Encrypted notes as the rest of Slate reads them. See docs/encryption.md §5.
 *
 * The vault stores exactly what is on disk: for an encrypted note, its front
 * matter and a ciphertext fence. This module holds what that ciphertext says,
 * in memory only, while the vault is unlocked: one entry per note, keyed by
 * path and tied to the hash of the text it was decrypted from, so an entry for
 * text that has since changed is never believed.
 *
 * It is a leaf on purpose. The vault reads it while indexing and writing, and
 * `encryption.ts`, which imports the vault, sets the keys; neither could hold
 * this without importing the other.
 *
 * Decryption is asynchronous (WebCrypto) and indexing is not, so a note whose
 * plaintext is not here yet is indexed from its locked view and queued; once
 * it has been decrypted the vault is told, and indexes it again.
 */

import { signal } from '@preact/signals'
import { EncryptionError } from './crypto/errors'
import type { VaultKeys } from './crypto/keyring'
import {
  decryptInline,
  decryptNote,
  encryptNote,
  encryptSelection,
  findEncryptedBody,
  findInlineTokens,
} from './crypto/note'
import { encryptText } from './crypto/token'
import type { VaultFile } from './types'

/** The keys, while the vault is unlocked. Set by `encryption.ts`. */
export const vaultKeys = signal<VaultKeys | null>(null)

/** How many notes are waiting to be decrypted, for "decrypting…" in the interface. */
export const opening = signal(0)

interface Opened {
  /** The hash of the stored text this was decrypted from. */
  hash: string
  text: string
  /** Text sat outside the fence (§4.1 "Stray text"). */
  stray: boolean
}

interface Failed {
  hash: string
  error: EncryptionError
}

const plain = new Map<string, Opened>()
const failed = new Map<string, Failed>()

/*
 * Inline secrets (§4.2), by token. A token is its own nonce and ciphertext, so
 * the same token always says the same thing wherever it is pasted, and nothing
 * has to track which note it sits in.
 */
const inlinePlain = new Map<string, string>()
const inlineFailed = new Map<string, EncryptionError>()

/* --------------------------------------------------------------- reading */

/**
 * Whether stored text is an encrypted note. Cheap for every other note: the
 * fence's info string has to appear before anything is parsed.
 */
export function isSealedText(text: string | undefined): text is string {
  return !!text && text.includes('```slate-encrypted') && findEncryptedBody(text) !== undefined
}

export function isSealed(f: VaultFile | undefined): boolean {
  return !!f && f.kind === 'note' && !f.deleted && isSealedText(f.text)
}

/** The decrypted note, if it has been decrypted from the text stored now. */
export function plainFor(f: VaultFile): string | undefined {
  const o = plain.get(f.path)
  return o && o.hash === f.hash ? o.text : undefined
}

/** Why the stored text would not decrypt, if it would not. */
export function failureFor(f: VaultFile): EncryptionError | undefined {
  const x = failed.get(f.path)
  return x && x.hash === f.hash ? x.error : undefined
}

/** Whether the decrypted note had stray text around its fence. */
export function hadStray(f: VaultFile): boolean {
  const o = plain.get(f.path)
  return !!o && o.hash === f.hash && o.stray
}

/**
 * The locked view: front matter, and nothing of the body. Inline tokens and
 * everything else in the body are not looked at, so nothing in it becomes a
 * tag, link or task (§5.1).
 */
export function lockedView(text: string): string {
  const body = findEncryptedBody(text)
  return body ? text.slice(0, body.bodyStart) : text
}

/**
 * What the rest of Slate reads for a note: its text, or for an encrypted note
 * the decrypted text while unlocked, and the locked view otherwise.
 */
export function viewOf(f: VaultFile): string {
  const text = f.text ?? ''
  if (f.kind !== 'note' || !isSealedText(text)) return text
  return plainFor(f) ?? lockedView(text)
}

/* ---------------------------------------------------------- inline secrets */

/** Cheap for every note without one: the token's prefix has to be in it. */
const INLINE_HINT = /slate-enc:\d+:inline:/

/** Whether text holds an inline secret. */
export function hasInlineSecrets(text: string | undefined): boolean {
  return !!text && INLINE_HINT.test(text) && findInlineTokens(text).length > 0
}

/** What an inline secret says, if it has been decrypted. */
export function inlineFor(token: string): string | undefined {
  return inlinePlain.get(token)
}

/** Why an inline secret will not decrypt, if it would not. */
export function inlineFailure(token: string): EncryptionError | undefined {
  return inlineFailed.get(token)
}

/** Whether text holds an inline secret nobody has tried to decrypt yet. */
export function pendingInline(text: string): boolean {
  if (!INLINE_HINT.test(text)) return false
  return findInlineTokens(text).some((t) => !inlinePlain.has(t.token) && !inlineFailed.has(t.token))
}

/**
 * Decrypt an inline secret now. Throws `locked` while locked, or the
 * decryption's own error.
 */
export async function openInline(token: string): Promise<string> {
  const known = inlinePlain.get(token)
  if (known !== undefined) return known
  const keys = vaultKeys.peek()
  if (!keys) throw lockedError()
  try {
    const out = await decryptInline(token, keys)
    if (vaultKeys.peek() === keys) {
      inlinePlain.set(token, out)
      inlineFailed.delete(token)
    }
    return out
  } catch (e) {
    const error = asEncryptionError(e)
    if (vaultKeys.peek() === keys) inlineFailed.set(token, error)
    throw error
  }
}

/** Remember what a token just made says, so nothing has to decrypt it again. */
export function rememberInline(token: string, text: string): void {
  inlinePlain.set(token, text)
  inlineFailed.delete(token)
}

/**
 * Encrypt the selection `from`–`to` of a note's text, in place, with the
 * current key. Refused (`not-allowed`) where `encryptSelection` refuses, and
 * `locked` while locked. The new token's plaintext is remembered.
 */
export async function sealSelection(
  text: string,
  from: number,
  to: number,
): Promise<{ text: string; from: number; to: number; token: string }> {
  const keys = vaultKeys.peek()
  if (!keys) throw lockedError()
  const out = await encryptSelection(text, from, to, keys)
  const token = out.text.slice(out.from + 1, out.to - 1)
  if (vaultKeys.peek() === keys) rememberInline(token, text.slice(from, to))
  return { ...out, token }
}

/**
 * A new inline token saying `text`, backticks included: what an edited secret
 * is replaced with. Throws `locked` while locked.
 */
export async function sealSecret(text: string): Promise<string> {
  const keys = vaultKeys.peek()
  if (!keys) throw lockedError()
  const token = await encryptText(keys, 'inline', text)
  if (vaultKeys.peek() === keys) rememberInline(token, text)
  return `\`${token}\``
}

/** A stretch of the search view that came from an inline secret. */
export type SecretRange = [from: number, to: number]

/**
 * What search reads for a note (§5.1): its view, with every inline secret
 * replaced by what it says while that is known, and by nothing otherwise, so
 * a token's base64 never matches a query. `secrets` says where each one
 * landed, so a snippet can be kept from showing it (§5.2).
 */
export function searchView(f: VaultFile): { text: string; secrets: SecretRange[] } {
  const view = viewOf(f)
  if (!INLINE_HINT.test(view)) return { text: view, secrets: [] }
  const tokens = findInlineTokens(view)
  if (!tokens.length) return { text: view, secrets: [] }
  const secrets: SecretRange[] = []
  let out = ''
  let at = 0
  for (const t of tokens) {
    out += view.slice(at, t.from)
    const from = out.length
    out += inlinePlain.get(t.token) ?? ''
    secrets.push([from, out.length])
    at = t.to
  }
  return { text: out + view.slice(at), secrets }
}

/* ------------------------------------------------------------ decrypting */

/**
 * Decrypt a note now, for a writer or the editor that cannot wait for the
 * queue. Throws `EncryptionError` with code `locked` while locked, or the
 * decryption's own error.
 */
export async function openNow(f: VaultFile): Promise<string> {
  const known = plainFor(f)
  if (known !== undefined) return known
  const keys = vaultKeys.peek()
  if (!keys) throw lockedError()
  const text = f.text ?? ''
  try {
    const out = await decryptNote(text, keys)
    if (vaultKeys.peek() === keys) {
      plain.set(f.path, { hash: f.hash, text: out.text, stray: out.stray })
      failed.delete(f.path)
    }
    return out.text
  } catch (e) {
    const error = asEncryptionError(e)
    if (vaultKeys.peek() === keys) failed.set(f.path, { hash: f.hash, error })
    throw error
  }
}

/**
 * Any stored text as it reads: an encrypted note's decrypted, anything else
 * as it is. For text that is not a vault file's current content, such as a
 * version in history, so nothing is remembered. Throws `locked` while locked,
 * or the decryption's own error.
 */
export async function openText(text: string): Promise<string> {
  if (!isSealedText(text)) return text
  const keys = vaultKeys.peek()
  if (!keys) throw lockedError()
  try {
    return (await decryptNote(text, keys)).text
  } catch (e) {
    throw asEncryptionError(e)
  }
}

/**
 * Encrypt a note's text for storing, with the current key. Throws `locked`
 * while locked. Text that is already an encrypted note is returned as it is.
 */
export async function sealText(text: string): Promise<string> {
  if (isSealedText(text)) return text
  const keys = vaultKeys.peek()
  if (!keys) throw lockedError()
  return encryptNote(text, keys)
}

/** Remember what a note just written says, so nothing has to decrypt it again. */
export function remember(path: string, hash: string, text: string): void {
  plain.set(path, { hash, text, stray: false })
  failed.delete(path)
}

export function forget(path: string): void {
  plain.delete(path)
  failed.delete(path)
}

/** Drop every decrypted note: the vault has locked. */
export function forgetAll(): void {
  plain.clear()
  failed.clear()
  inlinePlain.clear()
  inlineFailed.clear()
  queue.clear()
  opening.value = 0
}

export function lockedError(): EncryptionError {
  return new EncryptionError('locked', 'The vault is locked.')
}

function asEncryptionError(e: unknown): EncryptionError {
  return e instanceof EncryptionError ? e : new EncryptionError('corrupt', String(e))
}

/* ----------------------------------------------------------------- queue */

let fileOf: (path: string) => VaultFile | undefined = () => undefined
let opened: (paths: string[]) => void = () => undefined

/**
 * Called once by the vault: how to look a file up, and what to do with the
 * paths that have just been decrypted (index them again).
 */
export function connectVault(
  lookup: (path: string) => VaultFile | undefined,
  onOpened: (paths: string[]) => void,
): void {
  fileOf = lookup
  opened = onOpened
}

const queue = new Set<string>()
let running: Promise<void> | undefined

/** Notes decrypted per slice: each is a fraction of a millisecond. */
const SLICE = 64

/** Decrypt this note, or the secrets in it, soon, if the vault is unlocked. */
export function requestOpen(path: string): void {
  if (!vaultKeys.peek()) return
  queue.add(path)
  opening.value = queue.size
  running ??= drain().finally(() => {
    running = undefined
  })
}

/** Resolves once nothing is waiting to be decrypted. */
export async function whenOpened(): Promise<void> {
  while (running) await running
}

async function drain(): Promise<void> {
  // Let the caller finish the indexing pass that asked, so a whole vault's
  // worth of requests is one queue rather than one slice each.
  await nextSlice()
  while (queue.size) {
    const keys = vaultKeys.peek()
    if (!keys) {
      queue.clear()
      break
    }
    const batch = [...queue].slice(0, SLICE)
    const done: string[] = []
    for (const path of batch) {
      queue.delete(path)
      const f = fileOf(path)
      if (!f) continue
      let changed = false
      if (isSealed(f) && plainFor(f) === undefined && !failureFor(f)) {
        try {
          await openNow(f)
        } catch {
          // Recorded by openNow; the note stays in its locked view.
        }
        changed = true
      }
      // Inline secrets, in a plain note or inside one just decrypted.
      const view = viewOf(f)
      if (pendingInline(view)) {
        for (const t of findInlineTokens(view)) {
          if (inlinePlain.has(t.token) || inlineFailed.has(t.token)) continue
          try {
            await openInline(t.token)
          } catch {
            // Recorded by openInline; search leaves this one out.
          }
        }
        changed = true
      }
      if (changed) done.push(path)
    }
    opening.value = queue.size
    if (vaultKeys.peek() !== keys) break
    if (done.length) opened(done)
    if (queue.size) await nextSlice()
  }
  opening.value = queue.size
}

/** The next moment nobody is waiting on, or failing that the next tick. */
function nextSlice(): Promise<void> {
  const idle = (globalThis as { requestIdleCallback?: (cb: () => void, o?: object) => void })
    .requestIdleCallback
  return new Promise((resolve) => {
    if (idle) idle(() => resolve(), { timeout: 200 })
    else setTimeout(resolve, 0)
  })
}
