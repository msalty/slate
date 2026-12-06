/**
 * The token: one encrypted piece of text, written on one line.
 *
 *     slate-enc:<version>:<kind>:<key id>:<base64(nonce ‖ ciphertext ‖ tag)>
 *
 * See docs/encryption.md §4.3. The associated data is everything before the
 * last colon, so the version, kind and key ID cannot be changed without the
 * tag failing.
 */

import { EncryptionError } from './errors'
import { fromBase64, fromUtf8, toBase64, utf8 } from './encoding'
import type { VaultKeys } from './keyring'
import { pad, unpad } from './padding'
import { NONCE_BYTES, TAG_BYTES, seal, unseal } from './primitives'

export const TOKEN_PREFIX = 'slate-enc'
export const TOKEN_VERSION = 1

export type TokenKind = 'note' | 'inline'

/** §4.4: how far each kind is padded. */
export const PAD_BLOCK: Record<TokenKind, number> = { note: 256, inline: 32 }

export interface Token {
  version: number
  kind: TokenKind
  keyId: string
  /** `nonce ‖ ciphertext ‖ tag`. */
  data: Uint8Array<ArrayBuffer>
}

function header(kind: TokenKind, keyId: string): string {
  return `${TOKEN_PREFIX}:${TOKEN_VERSION}:${kind}:${keyId}`
}

/**
 * Read a token's fields without decrypting it.
 *
 * Undefined for text that is not a token at all. A token from a newer version
 * throws `newer-format`; one that is a token but malformed throws `format`.
 */
export function parseToken(text: string): Token | undefined {
  if (!text.startsWith(`${TOKEN_PREFIX}:`)) return undefined
  const parts = text.split(':')
  const version = Number(parts[1])
  if (Number.isInteger(version) && version > TOKEN_VERSION) {
    throw new EncryptionError('newer-format', 'This was encrypted by a newer version of Slate.')
  }
  if (parts.length !== 5 || version !== TOKEN_VERSION) {
    throw new EncryptionError('format', 'This encrypted text is not in a format Slate can read.')
  }
  const [, , kind, keyId, body] = parts
  if (kind !== 'note' && kind !== 'inline') {
    throw new EncryptionError('format', `Unknown kind of encrypted text "${kind}".`)
  }
  if (!/^[0-9a-f]{8}$/.test(keyId)) throw new EncryptionError('format', `"${keyId}" is not a key ID.`)
  const data = fromBase64(body)
  const block = PAD_BLOCK[kind]
  const padded = data ? data.length - NONCE_BYTES - TAG_BYTES : -1
  if (!data || padded < block || padded % block !== 0) {
    throw new EncryptionError('corrupt', 'This encrypted text has been damaged.')
  }
  return { version, kind, keyId, data }
}

/** Encrypt text under the vault's current key. */
export async function encryptText(keys: VaultKeys, kind: TokenKind, text: string): Promise<string> {
  const key = keys.keys.get(keys.current)
  if (!key) throw new EncryptionError('unknown-key', 'The vault is not unlocked.')
  const aad = header(kind, keys.current)
  const data = await seal(key, aad, pad(utf8(text), PAD_BLOCK[kind]))
  return `${aad}:${toBase64(data)}`
}

/**
 * Decrypt a token, which must be of the kind expected: an inline token in a
 * note's fence, or the other way round, is refused (`format`).
 */
export async function decryptText(keys: VaultKeys, kind: TokenKind, token: string): Promise<string> {
  const t = parseToken(token)
  if (!t) throw new EncryptionError('format', 'This is not encrypted text.')
  if (t.kind !== kind) throw new EncryptionError('format', `Expected encrypted ${kind} text, found ${t.kind}.`)
  const key = keys.keys.get(t.keyId)
  if (!key) {
    throw new EncryptionError('unknown-key', `This was encrypted with key ${t.keyId}, which is not unlocked.`)
  }
  const padded = await unseal(key, header(t.kind, t.keyId), t.data)
  const bytes = padded && unpad(padded)
  const text = bytes && fromUtf8(bytes)
  if (text === undefined) {
    throw new EncryptionError('corrupt', 'This encrypted text has been damaged.')
  }
  return text
}
