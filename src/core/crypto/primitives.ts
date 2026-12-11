/**
 * The cryptographic primitives, and nothing else: AES-256-GCM, SHA-256 and
 * HKDF from WebCrypto, Argon2id from a bundled WASM build. See
 * docs/encryption.md §2.
 *
 * Every key that leaves this file as a `CryptoKey` is non-extractable. The raw
 * bytes of a vault key exist only briefly, while a keyring is being opened or
 * rewritten, and are wiped afterwards.
 */

import { concatBytes, utf8 } from './encoding'

export const KEY_BYTES = 32
export const NONCE_BYTES = 12
export const TAG_BYTES = 16

export function randomBytes(n: number): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(n))
}

/** Best effort: JavaScript can't promise the bytes were never copied, but this copy is gone. */
export function wipe(bytes: Uint8Array): void {
  bytes.fill(0)
}

export function importAesKey(raw: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
}

/**
 * AES-256-GCM with a fresh random nonce. Returns `nonce ‖ ciphertext ‖ tag`,
 * the order every token and wrap stores them in.
 */
export async function seal(
  key: CryptoKey,
  aad: string,
  plaintext: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const nonce = randomBytes(NONCE_BYTES)
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: utf8(aad), tagLength: TAG_BYTES * 8 },
    key,
    plaintext,
  )
  return concatBytes(nonce, new Uint8Array(sealed))
}

/**
 * The inverse of `seal`. Undefined when the tag does not check out: a wrong
 * key, the wrong associated data, or bytes that were changed.
 */
export async function unseal(
  key: CryptoKey,
  aad: string,
  data: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (data.length < NONCE_BYTES + TAG_BYTES) return undefined
  try {
    const plain = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: data.subarray(0, NONCE_BYTES),
        additionalData: utf8(aad),
        tagLength: TAG_BYTES * 8,
      },
      key,
      data.subarray(NONCE_BYTES),
    )
    return new Uint8Array(plain)
  } catch {
    return undefined
  }
}

export async function sha256(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data))
}

export async function hkdfSha256(
  ikm: Uint8Array<ArrayBuffer>,
  salt: Uint8Array<ArrayBuffer>,
  info: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const base = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info: utf8(info) },
    base,
    KEY_BYTES * 8,
  )
  return new Uint8Array(bits)
}

export interface Argon2Params {
  /** Memory, in KiB, as RFC 9106 counts it. */
  m: number
  /** Passes over the memory. */
  t: number
  /** Lanes. Changes the result, so it is stored even though the WASM build runs them one at a time. */
  p: number
}

/** §2.1: about a second on a recent phone. */
export const DEFAULT_ARGON2: Argon2Params = { m: 65536, t: 3, p: 1 }

/**
 * What a keyring may ask for. The ceiling keeps a damaged or hostile keyring
 * from asking a phone for gigabytes; the floor is RFC 9106's own minimum.
 */
export function argon2ParamsValid({ m, t, p }: Argon2Params): boolean {
  const int = (n: number) => Number.isInteger(n)
  return int(m) && int(t) && int(p) && p >= 1 && p <= 16 && t >= 1 && t <= 64 && m >= 8 * p && m <= 1 << 20
}

/**
 * Argon2id (RFC 9106, version 0x13) over the password, NFC-normalized and
 * UTF-8 encoded (§2.3), giving a 32-byte key.
 *
 * Loaded on first use, so the WASM is only fetched by something that unlocks.
 */
export async function argon2id(
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  params: Argon2Params,
): Promise<Uint8Array<ArrayBuffer>> {
  const { argon2id: run } = await import('hash-wasm')
  const out = await run({
    password: utf8(password.normalize('NFC')),
    salt,
    iterations: params.t,
    parallelism: params.p,
    memorySize: params.m,
    hashLength: KEY_BYTES,
    outputType: 'binary',
  })
  return new Uint8Array(out)
}
