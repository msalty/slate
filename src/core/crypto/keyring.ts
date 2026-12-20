/**
 * The keyring: the vault keys, each stored only wrapped under a key derived
 * from the password or the recovery key. See docs/encryption.md §3.
 *
 * Everything here is pure: it takes a keyring and returns a new one, and never
 * reads or writes `.backstage/encryption/keyring.json` itself.
 *
 * **One Argon2id run per unlock.** Every operation that writes password wraps
 * writes them for all keys at once, under one salt, so a keyring that has been
 * through any number of rotations still opens with a single derivation. The
 * keys a derivation produces are cached by their parameters while a keyring is
 * being opened.
 */

import { BACKSTAGE } from '../types'
import { EncryptionError } from './errors'
import { fromBase64, toBase64, toHex } from './encoding'
import {
  type Argon2Params,
  DEFAULT_ARGON2,
  KEY_BYTES,
  NONCE_BYTES,
  TAG_BYTES,
  argon2ParamsValid,
  argon2id,
  hkdfSha256,
  importAesKey,
  randomBytes,
  seal,
  unseal,
  wipe,
} from './primitives'
import { generateRecoveryKey, parseRecoveryKey } from './recovery'

export const KEYRING_FORMAT = 'slate-keyring'
export const KEYRING_VERSION = 1
export const RECOVERY_INFO = 'slate recovery v1'
const SALT_BYTES = 16
const KEY_ID = /^[0-9a-f]{8}$/

export interface Argon2Kdf extends Argon2Params {
  alg: 'argon2id'
  v: 19
  salt: string
}

export interface HkdfKdf {
  alg: 'hkdf-sha256'
  salt: string
  info: string
}

export interface PasswordWrap {
  type: 'password'
  created: string
  kdf: Argon2Kdf
  nonce: string
  wrapped: string
}

export interface RecoveryWrap {
  type: 'recovery'
  created: string
  kdf: HkdfKdf
  nonce: string
  wrapped: string
}

/**
 * A kind of wrap this version does not know, such as a future public-key wrap
 * (§2.2). Kept exactly as found, so that a device running an older Slate does
 * not delete it when it rewrites the keyring.
 */
export interface ForeignWrap {
  type: string
  created: string
  [field: string]: unknown
}

export type Wrap = PasswordWrap | RecoveryWrap | ForeignWrap

export interface KeyEntry {
  id: string
  created: string
  wraps: Wrap[]
}

export interface Keyring {
  format: typeof KEYRING_FORMAT
  version: typeof KEYRING_VERSION
  /** The key new encryptions use. */
  current: string
  keys: KeyEntry[]
}

/** How to open a keyring: the password, or the recovery key as typed. */
export type Secret = { password: string } | { recoveryKey: string }

/** An unlocked vault: every key the secret opened, as non-extractable keys. */
export interface VaultKeys {
  current: string
  keys: ReadonlyMap<string, CryptoKey>
  /**
   * Keys in the keyring this secret did not open. Normally empty; see
   * `mergeKeyrings` for how a key can end up wrapped under an older password.
   */
  missing: string[]
}

export interface KeyringOptions {
  /** Argon2id parameters for new password wraps. */
  argon2?: Argon2Params
  now?: Date
}

const isPasswordWrap = (w: Wrap): w is PasswordWrap => w.type === 'password'
const isRecoveryWrap = (w: Wrap): w is RecoveryWrap => w.type === 'recovery'

/* ------------------------------------------------------------- reading */

function fail(message: string): never {
  throw new EncryptionError('format', message)
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function bytesField(o: Record<string, unknown>, field: string, length?: number, min?: number): string {
  const v = o[field]
  const bytes = typeof v === 'string' ? fromBase64(v) : undefined
  if (!bytes) fail(`"${field}" is not base64.`)
  if (length !== undefined && bytes.length !== length) fail(`"${field}" should be ${length} bytes.`)
  if (min !== undefined && bytes.length < min) fail(`"${field}" should be at least ${min} bytes.`)
  return v as string
}

function stringField(o: Record<string, unknown>, field: string): string {
  const v = o[field]
  if (typeof v !== 'string' || !v) fail(`"${field}" is missing.`)
  return v
}

function readWrap(raw: unknown): Wrap {
  if (!isObject(raw)) fail('A wrap is not an object.')
  const type = stringField(raw, 'type')
  const created = stringField(raw, 'created')
  if (type !== 'password' && type !== 'recovery') return { ...raw, type, created }

  const kdf = raw.kdf
  if (!isObject(kdf)) fail(`The ${type} wrap has no "kdf".`)
  const nonce = bytesField(raw, 'nonce', NONCE_BYTES)
  const wrapped = bytesField(raw, 'wrapped', KEY_BYTES + TAG_BYTES)
  const salt = bytesField(kdf, 'salt', undefined, SALT_BYTES)

  if (type === 'password') {
    if (kdf.alg !== 'argon2id') {
      throw new EncryptionError('newer-format', `Unknown password KDF "${String(kdf.alg)}".`)
    }
    const params = { m: kdf.m as number, t: kdf.t as number, p: kdf.p as number }
    if (kdf.v !== 19) throw new EncryptionError('newer-format', `Unknown Argon2 version ${String(kdf.v)}.`)
    if (!argon2ParamsValid(params)) fail('The Argon2id parameters are out of range.')
    return { type, created, kdf: { alg: 'argon2id', v: 19, ...params, salt }, nonce, wrapped }
  }
  if (kdf.alg !== 'hkdf-sha256') {
    throw new EncryptionError('newer-format', `Unknown recovery KDF "${String(kdf.alg)}".`)
  }
  const info = stringField(kdf, 'info')
  return { type, created, kdf: { alg: 'hkdf-sha256', salt, info }, nonce, wrapped }
}

function readKey(raw: unknown): KeyEntry {
  if (!isObject(raw)) fail('A key is not an object.')
  const id = stringField(raw, 'id')
  if (!KEY_ID.test(id)) fail(`"${id}" is not a key ID.`)
  const created = stringField(raw, 'created')
  if (!Array.isArray(raw.wraps)) fail(`Key ${id} has no "wraps".`)
  return { id, created, wraps: raw.wraps.map(readWrap) }
}

/** Check a keyring's shape and return it normalized. Throws `format` or `newer-format`. */
export function validateKeyring(raw: unknown): Keyring {
  if (!isObject(raw) || raw.format !== KEYRING_FORMAT) fail('This is not a Slate keyring.')
  if (typeof raw.version !== 'number') fail('The keyring has no version.')
  if (raw.version > KEYRING_VERSION) {
    throw new EncryptionError('newer-format', 'This keyring was written by a newer version of Slate.')
  }
  if (raw.version !== KEYRING_VERSION) fail(`Unknown keyring version ${raw.version}.`)
  if (!Array.isArray(raw.keys) || raw.keys.length === 0) fail('The keyring has no keys.')
  const keys = raw.keys.map(readKey)
  const ids = new Set(keys.map((k) => k.id))
  if (ids.size !== keys.length) fail('The keyring lists a key twice.')
  const current = stringField(raw, 'current')
  if (!ids.has(current)) fail(`The current key ${current} is not in the keyring.`)
  return { format: KEYRING_FORMAT, version: KEYRING_VERSION, current, keys }
}

export function parseKeyring(text: string): Keyring {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    fail('The keyring is not valid JSON.')
  }
  return validateKeyring(raw)
}

export function serializeKeyring(keyring: Keyring): string {
  return `${JSON.stringify(keyring, null, 2)}\n`
}

/* ------------------------------------------------------------- opening */

function wrapAad(id: string, type: string): string {
  return `slate-keyring:${KEYRING_VERSION}:${id}:${type}`
}

const sealedOf = (w: PasswordWrap | RecoveryWrap) =>
  // Both were checked to be base64 of the right length when the keyring was read.
  Uint8Array.from([...fromBase64(w.nonce)!, ...fromBase64(w.wrapped)!])

const newestFirst = (a: { created: string }, b: { created: string }) =>
  a.created < b.created ? 1 : a.created > b.created ? -1 : 0

/**
 * The raw bytes of every key the secret opens. The caller wipes them.
 *
 * Throws `wrong-secret` unless the current key is among them: a keyring whose
 * current key cannot be opened cannot encrypt anything, so it is not unlocked.
 */
async function openRaw(keyring: Keyring, secret: Secret): Promise<Map<string, Uint8Array<ArrayBuffer>>> {
  const recovery = 'recoveryKey' in secret ? await parseRecoveryKey(secret.recoveryKey) : undefined
  const type = recovery ? 'recovery' : 'password'
  const keks = new Map<string, Promise<CryptoKey>>()
  const kekFor = (w: PasswordWrap | RecoveryWrap) => {
    const id = JSON.stringify(w.kdf)
    let kek = keks.get(id)
    if (!kek) {
      kek = (async () => {
        const salt = fromBase64(w.kdf.salt)!
        const bytes =
          w.type === 'password'
            ? await argon2id((secret as { password: string }).password, salt, w.kdf)
            : await hkdfSha256(recovery!, salt, w.kdf.info)
        try {
          return await importAesKey(bytes)
        } finally {
          wipe(bytes)
        }
      })()
      keks.set(id, kek)
    }
    return kek
  }

  const opened = new Map<string, Uint8Array<ArrayBuffer>>()
  try {
    for (const key of keyring.keys) {
      const wraps = key.wraps
        .filter((w): w is PasswordWrap | RecoveryWrap => w.type === type)
        .sort(newestFirst)
      for (const w of wraps) {
        const raw = await unseal(await kekFor(w), wrapAad(key.id, type), sealedOf(w))
        if (raw?.length === KEY_BYTES) {
          opened.set(key.id, raw)
          break
        }
      }
    }
  } finally {
    if (recovery) wipe(recovery)
  }
  if (!opened.has(keyring.current)) {
    for (const raw of opened.values()) wipe(raw)
    throw new EncryptionError(
      'wrong-secret',
      type === 'password'
        ? 'That password does not unlock this vault.'
        : 'That recovery key does not unlock this vault.',
    )
  }
  return opened
}

async function importAll(
  keyring: Keyring,
  raw: Map<string, Uint8Array<ArrayBuffer>>,
): Promise<VaultKeys> {
  const keys = new Map<string, CryptoKey>()
  for (const [id, bytes] of raw) keys.set(id, await importAesKey(bytes))
  return {
    current: keyring.current,
    keys,
    missing: keyring.keys.map((k) => k.id).filter((id) => !keys.has(id)),
  }
}

/** Open the keyring. Throws `wrong-secret`, or `format`/`checksum` for a mistyped recovery key. */
export async function unlock(keyring: Keyring, secret: Secret): Promise<VaultKeys> {
  const raw = await openRaw(keyring, secret)
  try {
    return await importAll(keyring, raw)
  } finally {
    for (const bytes of raw.values()) wipe(bytes)
  }
}

/* ------------------------------------------------------------- writing */

function timestamp(opts: KeyringOptions): string {
  return (opts.now ?? new Date()).toISOString()
}

function checkPassword(password: string): void {
  if (!password.normalize('NFC')) throw new EncryptionError('not-allowed', 'The password is empty.')
}

/** Password wraps for every key in `raw`, all under one new salt. */
async function passwordWraps(
  raw: Map<string, Uint8Array<ArrayBuffer>>,
  password: string,
  opts: KeyringOptions,
): Promise<Map<string, PasswordWrap>> {
  const params = opts.argon2 ?? DEFAULT_ARGON2
  if (!argon2ParamsValid(params)) throw new Error('Argon2id parameters out of range')
  const salt = randomBytes(SALT_BYTES)
  const kdf: Argon2Kdf = { alg: 'argon2id', v: 19, ...params, salt: toBase64(salt) }
  const bytes = await argon2id(password, salt, params)
  const kek = await importAesKey(bytes)
  wipe(bytes)
  const created = timestamp(opts)
  const out = new Map<string, PasswordWrap>()
  for (const [id, key] of raw) {
    const sealed = await seal(kek, wrapAad(id, 'password'), key)
    out.set(id, {
      type: 'password',
      created,
      kdf,
      nonce: toBase64(sealed.subarray(0, NONCE_BYTES)),
      wrapped: toBase64(sealed.subarray(NONCE_BYTES)),
    })
  }
  return out
}

/** A new recovery key, and recovery wraps for every key in `raw` under it. */
async function recoveryWraps(
  raw: Map<string, Uint8Array<ArrayBuffer>>,
  opts: KeyringOptions,
): Promise<{ wraps: Map<string, RecoveryWrap>; recoveryKey: string }> {
  const recovery = await generateRecoveryKey()
  const salt = randomBytes(SALT_BYTES)
  const kdf: HkdfKdf = { alg: 'hkdf-sha256', salt: toBase64(salt), info: RECOVERY_INFO }
  const bytes = await hkdfSha256(recovery.bytes, salt, RECOVERY_INFO)
  wipe(recovery.bytes)
  const kek = await importAesKey(bytes)
  wipe(bytes)
  const created = timestamp(opts)
  const wraps = new Map<string, RecoveryWrap>()
  for (const [id, key] of raw) {
    const sealed = await seal(kek, wrapAad(id, 'recovery'), key)
    wraps.set(id, {
      type: 'recovery',
      created,
      kdf,
      nonce: toBase64(sealed.subarray(0, NONCE_BYTES)),
      wrapped: toBase64(sealed.subarray(NONCE_BYTES)),
    })
  }
  return { wraps, recoveryKey: recovery.text }
}

/**
 * The keyring with each listed key's wraps of that type replaced by the new
 * one, in the place the old one held, so the file changes where it changed.
 */
function replaceWraps(keyring: Keyring, type: string, wraps: Map<string, Wrap>): Keyring {
  return {
    ...keyring,
    keys: keyring.keys.map((k) => {
      const next = wraps.get(k.id)
      if (!next) return k
      const at = k.wraps.findIndex((w) => w.type === type)
      const rest = k.wraps.filter((w) => w.type !== type)
      rest.splice(at < 0 ? rest.length : at, 0, next)
      return { ...k, wraps: rest }
    }),
  }
}

function newKeyId(taken: Iterable<string>): string {
  const used = new Set(taken)
  for (;;) {
    const id = toHex(randomBytes(4))
    if (!used.has(id)) return id
  }
}

/**
 * Set up encryption: a new vault key, wrapped under the password and a new
 * recovery key. Returns the keyring to save, the recovery key to show once,
 * and the vault already unlocked, so setup does not run Argon2id twice.
 */
export async function createKeyring(
  password: string,
  opts: KeyringOptions = {},
): Promise<{ keyring: Keyring; recoveryKey: string; keys: VaultKeys }> {
  checkPassword(password)
  const id = newKeyId([])
  const raw = new Map([[id, randomBytes(KEY_BYTES)]])
  try {
    const pw = await passwordWraps(raw, password, opts)
    const rec = await recoveryWraps(raw, opts)
    const keyring: Keyring = {
      format: KEYRING_FORMAT,
      version: KEYRING_VERSION,
      current: id,
      keys: [{ id, created: timestamp(opts), wraps: [pw.get(id)!, rec.wraps.get(id)!] }],
    }
    return { keyring, recoveryKey: rec.recoveryKey, keys: await importAll(keyring, raw) }
  } finally {
    for (const bytes of raw.values()) wipe(bytes)
  }
}

/**
 * Re-wrap every key under a new password, opening them with the current
 * password or the recovery key. The way back from a forgotten password is this,
 * called with the recovery key.
 *
 * No note changes. Old copies of the keyring still open with the old password
 * (§3.4); `rotateKey` is the answer to a password that may have leaked.
 */
export async function changePassword(
  keyring: Keyring,
  secret: Secret,
  newPassword: string,
  opts: KeyringOptions = {},
): Promise<Keyring> {
  checkPassword(newPassword)
  const raw = await openRaw(keyring, secret)
  try {
    return replaceWraps(keyring, 'password', await passwordWraps(raw, newPassword, opts))
  } finally {
    for (const bytes of raw.values()) wipe(bytes)
  }
}

/** Replace the recovery key. The old one stops opening this keyring (not old copies of it). */
export async function replaceRecoveryKey(
  keyring: Keyring,
  secret: Secret,
  opts: KeyringOptions = {},
): Promise<{ keyring: Keyring; recoveryKey: string }> {
  const raw = await openRaw(keyring, secret)
  try {
    const rec = await recoveryWraps(raw, opts)
    return { keyring: replaceWraps(keyring, 'recovery', rec.wraps), recoveryKey: rec.recoveryKey }
  } finally {
    for (const bytes of raw.values()) wipe(bytes)
  }
}

/**
 * A new current key, with a new password and a new recovery key over every
 * key. Old keys stay, so older ciphertext still opens; re-encrypting the notes
 * under the new key is the caller's batch job (§3.4).
 */
export async function rotateKey(
  keyring: Keyring,
  secret: Secret,
  newPassword: string,
  opts: KeyringOptions = {},
): Promise<{ keyring: Keyring; recoveryKey: string; keys: VaultKeys }> {
  checkPassword(newPassword)
  const raw = await openRaw(keyring, secret)
  try {
    const id = newKeyId(keyring.keys.map((k) => k.id))
    raw.set(id, randomBytes(KEY_BYTES))
    const pw = await passwordWraps(raw, newPassword, opts)
    const rec = await recoveryWraps(raw, opts)
    let next: Keyring = {
      ...keyring,
      current: id,
      keys: [...keyring.keys, { id, created: timestamp(opts), wraps: [] }],
    }
    next = replaceWraps(next, 'password', pw)
    next = replaceWraps(next, 'recovery', rec.wraps)
    return { keyring: next, recoveryKey: rec.recoveryKey, keys: await importAll(next, raw) }
  } finally {
    for (const bytes of raw.values()) wipe(bytes)
  }
}

/* ------------------------------------------------------------- merging */

/** The later of two, by `created`; a tie goes to the one whose JSON sorts last, so both devices pick the same. */
function later<T extends { created: string }>(a: T, b: T): T {
  if (a.created !== b.created) return a.created > b.created ? a : b
  return JSON.stringify(a) >= JSON.stringify(b) ? a : b
}

/**
 * Two copies of the keyring, edited on two devices, made one (§3.1).
 *
 * The union of their keys; for each key, the newest wrap of each type. Every
 * wrap of a key protects the same bytes, so whichever survives is valid. The
 * current key is the newer of the two sides' current keys.
 *
 * One case needs a second look: a key rotated in on one device while the
 * password was changed on another. The new key arrives wrapped under the first
 * device's password; if the other change is newer, the older keys end up under
 * the second's. The first password then opens the current key but reports the
 * older ones in `VaultKeys.missing`, and the second does not unlock at all. The
 * rotation's recovery key still opens every key, and `changePassword` with it
 * re-wraps them all under one password again.
 */
export function mergeKeyrings(a: Keyring, b: Keyring): Keyring {
  const byId = new Map<string, KeyEntry>()
  for (const key of [...a.keys, ...b.keys]) {
    const seen = byId.get(key.id)
    if (!seen) {
      byId.set(key.id, key)
      continue
    }
    const wraps = new Map<string, Wrap>()
    for (const w of [...seen.wraps, ...key.wraps]) {
      const other = wraps.get(w.type)
      wraps.set(w.type, other ? later(other, w) : w)
    }
    byId.set(key.id, {
      id: key.id,
      created: seen.created < key.created ? seen.created : key.created,
      wraps: [...wraps.values()].sort((x, y) => (x.type < y.type ? -1 : x.type > y.type ? 1 : 0)),
    })
  }
  const keys = [...byId.values()].sort((x, y) =>
    x.created !== y.created ? (x.created < y.created ? -1 : 1) : x.id < y.id ? -1 : 1,
  )
  const current = later(byId.get(a.current)!, byId.get(b.current)!).id
  return { format: KEYRING_FORMAT, version: KEYRING_VERSION, current, keys }
}

export { isPasswordWrap, isRecoveryWrap }

/* ------------------------------------------------------------- in the vault */

/** Where the keyring lives: synced like the rest of backstage, hidden from every list. */
export const KEYRING_PATH = `${BACKSTAGE}/encryption/keyring.json`

/**
 * Two copies of the keyring's text as one, for the sync engine. Undefined if
 * either cannot be read, which leaves the decision to the ordinary merge: a
 * keyring this version cannot parse is not one it should rewrite.
 */
export function mergeKeyringTexts(local: string, remote: string): string | undefined {
  try {
    return serializeKeyring(mergeKeyrings(parseKeyring(local), parseKeyring(remote)))
  } catch {
    return undefined
  }
}
