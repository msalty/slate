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
import { decryptNote, encryptNote, findEncryptedBody } from './crypto/note'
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

/** Decrypt this note soon, if the vault is unlocked and it needs it. */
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
      if (!f || !isSealed(f) || plainFor(f) !== undefined || failureFor(f)) continue
      try {
        await openNow(f)
      } catch {
        // Recorded by openNow; the note stays in its locked view.
      }
      done.push(path)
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
