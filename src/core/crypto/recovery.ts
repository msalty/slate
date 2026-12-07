/**
 * The recovery key: 32 random bytes, written as 14 groups of 4 Crockford
 * base32 characters, the last group a checksum. See docs/encryption.md §3.3.
 */

import { EncryptionError } from './errors'
import { toBase32, fromBase32 } from './encoding'
import { KEY_BYTES, randomBytes, sha256 } from './primitives'

/** 32 bytes take 52 base32 characters. */
const BODY_CHARS = 52
const CHECK_CHARS = 4

async function checksum(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return toBase32(await sha256(bytes)).slice(0, CHECK_CHARS)
}

/** `7K2Q-…-M4XD`: the bytes, their checksum, in groups of four. */
export async function formatRecoveryKey(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  if (bytes.length !== KEY_BYTES) throw new Error('A recovery key is 32 bytes')
  const chars = toBase32(bytes) + (await checksum(bytes))
  return chars.match(/.{4}/g)!.join('-')
}

export async function generateRecoveryKey(): Promise<{
  bytes: Uint8Array<ArrayBuffer>
  text: string
}> {
  const bytes = randomBytes(KEY_BYTES)
  return { bytes, text: await formatRecoveryKey(bytes) }
}

/**
 * A recovery key as somebody typed it back: any case, with or without
 * hyphens and spaces, `I` and `L` read as `1`, `O` as `0`.
 *
 * Throws `format` for something that is not a recovery key at all, and
 * `checksum` for one with a typo, before any decryption is tried.
 */
export async function parseRecoveryKey(text: string): Promise<Uint8Array<ArrayBuffer>> {
  const chars = text
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/[IL]/g, '1')
    .replace(/O/g, '0')
  if (chars.length !== BODY_CHARS + CHECK_CHARS) {
    throw new EncryptionError(
      'format',
      `A recovery key has ${BODY_CHARS + CHECK_CHARS} characters; this has ${chars.length}.`,
    )
  }
  const bytes = fromBase32(chars.slice(0, BODY_CHARS))
  // A character outside the alphabet, or stray padding bits: a typo either way.
  if (!bytes || (await checksum(bytes)) !== chars.slice(BODY_CHARS)) {
    throw new EncryptionError('checksum', 'This recovery key has a typo in it.')
  }
  return bytes
}
