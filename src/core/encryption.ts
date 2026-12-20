/**
 * The vault's encryption state: whether it is set up, locked or unlocked, and
 * everything that moves it between those. See docs/encryption.md §3, §6, §11.
 *
 * `crypto/` is the format, and pure. This is where the format meets the vault:
 * the keyring is read from `.backstage/encryption/keyring.json` whenever the
 * vault changes, the keys live in memory here while unlocked, and every window
 * of the app over this vault agrees on whether it is locked.
 *
 * Locked is the default. A reload forgets the keys unless "Stay unlocked on
 * this device" kept them, and the vault locks itself after a spell without
 * input in any window.
 */

import { computed, effect, signal } from '@preact/signals'
import { getMeta, setMeta } from './db'
import { EncryptionError } from './crypto/errors'
import {
  type Keyring,
  type KeyringOptions,
  KEYRING_PATH,
  type Secret,
  type VaultKeys,
  changePassword,
  createKeyring,
  parseKeyring,
  replaceRecoveryKey,
  rotateKey,
  serializeKeyring,
  unlock,
} from './crypto/keyring'
import { settings, update } from './settings'
import { BACKSTAGE } from './types'
import { forgetAll, vaultKeys } from './sealed'
import { getRaw, reviewEncrypted, revision, writeBackstageText } from './vault'
import { activeVaultId } from './vaults'
import { legacyFor } from './legacy'

/** The folder under .backstage/ that holds the keyring and the recovery kit. */
export const ENCRYPTION_DIR = 'encryption'
const KIT_README = `${BACKSTAGE}/${ENCRYPTION_DIR}/README.md`

/* ------------------------------------------------------------------ state */

/** Bumped when this window writes the keyring, which `revision` does not see. */
const keyringWrites = signal(0)

let parsedFrom: string | undefined
let parsed: KeyringState = {}

export interface KeyringState {
  keyring?: Keyring
  /** Set when there is a keyring this version cannot read. */
  error?: EncryptionError
}

/** The keyring as the vault holds it now. Read again whenever a file changes. */
export const keyringState = computed<KeyringState>(() => {
  void revision.value
  void keyringWrites.value
  // At the old address until a vault from before the rename is moved across
  // (core/legacy.ts). Read from there meanwhile, or a vault with encryption set
  // up would look, for those seconds, like one without.
  const live = (p: string | undefined) => {
    const f = p ? getRaw(p) : undefined
    return f && !f.deleted ? f : undefined
  }
  const f = live(KEYRING_PATH) ?? live(legacyFor(KEYRING_PATH))
  const text = f?.text
  if (text === parsedFrom) return parsed
  parsedFrom = text
  if (text === undefined) parsed = {}
  else {
    try {
      parsed = { keyring: parseKeyring(text) }
    } catch (e) {
      parsed = {
        error: e instanceof EncryptionError ? e : new EncryptionError('format', String(e)),
      }
    }
  }
  return parsed
})

export { vaultKeys }

export type EncryptionStatus = 'off' | 'locked' | 'unlocked' | 'unreadable'

export const encryptionStatus = computed<EncryptionStatus>(() => {
  const { keyring, error } = keyringState.value
  if (error) return 'unreadable'
  if (!keyring) return 'off'
  return vaultKeys.value ? 'unlocked' : 'locked'
})

export type LockReason = 'manual' | 'idle' | 'keyring-changed' | 'other-window'

/** Why the vault last locked, for the interface to say so. */
export const lastLock = signal<{ reason: LockReason; at: number } | null>(null)

/**
 * Hold these keys, or none. Every encrypted note is indexed again to match:
 * from its decrypted body once that is ready, or from its front matter alone.
 */
function setKeys(keys: VaultKeys | null): void {
  if (keys === vaultKeys.peek()) return
  vaultKeys.value = keys
  if (!keys) forgetAll()
  reviewEncrypted()
}

/* ------------------------------------------------------------ the keyring */

function currentKeyring(): Keyring {
  const { keyring, error } = keyringState.peek()
  if (error) throw error
  if (!keyring) throw new EncryptionError('not-allowed', 'Encryption is not set up in this vault.')
  return keyring
}

async function writeKeyring(keyring: Keyring): Promise<void> {
  await writeBackstageText(`${ENCRYPTION_DIR}/keyring.json`, serializeKeyring(keyring))
  keyringWrites.value++
}

/**
 * Write the recovery kit, unless one at least as new is already there. A
 * device running an older Slate never writes over a newer kit.
 */
export async function writeRecoveryKit(): Promise<boolean> {
  const { KIT_VERSION, kitFiles, kitVersionOf } = await import('./crypto/kit')
  const readme = getRaw(KIT_README)
  if (readme && !readme.deleted && kitVersionOf(readme.text) >= KIT_VERSION) return false
  for (const [name, text] of kitFiles()) {
    await writeBackstageText(`${ENCRYPTION_DIR}/${name}`, text)
  }
  return true
}

/* ----------------------------------------------------------------- setup */

export interface PendingKeyring {
  /** Show it once; the change is written only when `finish` is called. */
  recoveryKey: string
  finish(): Promise<void>
}

/**
 * Set up encryption: everything but the write.
 *
 * The keyring is written by `finish`, which the interface calls only once the
 * recovery key has been saved and typed back (§3.3). Closing the dialog before
 * then leaves the vault exactly as it was.
 */
export async function prepareEncryption(
  password: string,
  opts: KeyringOptions = {},
): Promise<PendingKeyring> {
  if (keyringState.peek().keyring || keyringState.peek().error) {
    throw new EncryptionError('not-allowed', 'Encryption is already set up in this vault.')
  }
  const made = await createKeyring(password, opts)
  return {
    recoveryKey: made.recoveryKey,
    async finish() {
      // Another device may have set it up in the meantime, and synced it here.
      if (keyringState.peek().keyring || keyringState.peek().error) {
        throw new EncryptionError(
          'not-allowed',
          'Encryption was set up on another device while this was open. Unlock with that password.',
        )
      }
      await writeKeyring(made.keyring)
      await writeRecoveryKit()
      await adopt(made.keys, { broadcast: true })
    },
  }
}

/* ------------------------------------------------------------ lock, unlock */

/**
 * Unlock with the password or the recovery key. Throws `wrong-secret`, or
 * `format`/`checksum` for a recovery key that is not one.
 *
 * Returns the keys, whose `missing` list is worth showing if not empty: see
 * `mergeKeyrings` for how a key ends up under another password.
 */
export async function unlockVault(secret: Secret): Promise<VaultKeys> {
  const keys = await unlock(currentKeyring(), secret)
  await adopt(keys, { broadcast: true })
  void writeRecoveryKit().catch((e) => console.warn('[slate] could not refresh the recovery kit', e))
  return keys
}

const beforeLock = new Set<() => void | Promise<void>>()

/**
 * Run something before the keys go: a pending save of an open encrypted note
 * has to be encrypted while it still can be. Returns the unsubscribe.
 */
export function onBeforeLock(fn: () => void | Promise<void>): () => void {
  beforeLock.add(fn)
  return () => beforeLock.delete(fn)
}

export async function lockVault(reason: LockReason = 'manual'): Promise<void> {
  if (!vaultKeys.peek()) return
  for (const fn of [...beforeLock]) {
    try {
      await fn()
    } catch (e) {
      console.warn('[slate] before-lock handler failed', e)
    }
  }
  setKeys(null)
  lastLock.value = { reason, at: Date.now() }
  await forgetPersistedKeys()
  // A keyring that changed is every window's to notice for itself: one that
  // has the new keys already (it rotated them) must not be locked by one
  // that hasn't.
  if (reason !== 'other-window' && reason !== 'keyring-changed') post({ kind: 'lock' })
}

async function adopt(keys: VaultKeys, opts: { broadcast: boolean }): Promise<void> {
  setKeys(keys)
  markActive()
  await persistKeys()
  if (opts.broadcast) shareKeys()
}

/* ----------------------------------------------------- password, recovery */

/**
 * Change the password, with the current one or the recovery key. Opened with
 * the recovery key, every key in the keyring is re-wrapped, which is also how
 * keys that went missing (§3.1) are brought back.
 */
export async function changeVaultPassword(
  secret: Secret,
  newPassword: string,
  opts: KeyringOptions = {},
): Promise<void> {
  const next = await changePassword(currentKeyring(), secret, newPassword, opts)
  await writeKeyring(next)
  // Unlocked with keys missing: open again, now that they are all under one secret.
  if (vaultKeys.peek()?.missing.length) {
    const keys = await unlock(next, 'recoveryKey' in secret ? secret : { password: newPassword })
    await adopt(keys, { broadcast: true })
  }
}

/** A new recovery key, written only when `finish` is called, as at setup. */
export async function prepareNewRecoveryKey(secret: Secret): Promise<PendingKeyring> {
  const base = currentKeyring()
  const made = await replaceRecoveryKey(base, secret)
  return {
    recoveryKey: made.recoveryKey,
    async finish() {
      if (currentKeyring() !== base) {
        throw new EncryptionError('not-allowed', 'The keyring changed while this was open. Try again.')
      }
      await writeKeyring(made.keyring)
    },
  }
}

/* ---------------------------------------------------------- key rotation */

/**
 * Rotate the vault key (§3.4): a new current key, a new password and a new
 * recovery key over every key, written only when `finish` is called, once the
 * new recovery key has been saved. Old keys stay, so history and backups
 * still open.
 *
 * `finish` adopts the new keys before writing the keyring: the other way
 * round, this window would see a current key it does not hold and lock, as it
 * should when the key is rotated on another device. Re-encrypting the notes is
 * the caller's next step (`reencryptVault`).
 */
export async function prepareKeyRotation(
  secret: Secret,
  newPassword: string,
  opts: KeyringOptions = {},
): Promise<PendingKeyring> {
  const base = currentKeyring()
  const made = await rotateKey(base, secret, newPassword, opts)
  return {
    recoveryKey: made.recoveryKey,
    async finish() {
      if (currentKeyring() !== base) {
        throw new EncryptionError('not-allowed', 'The keyring changed while this was open. Try again.')
      }
      await adopt(made.keys, { broadcast: true })
      await writeKeyring(made.keyring)
    },
  }
}

/* -------------------------------------------------------------- auto-lock */

let lastActive = Date.now()
let lastShared = 0
let lastSaved = 0

/** Input happened, here or in another window. */
export function markActive(at = Date.now(), fromOtherWindow = false): void {
  lastActive = Math.max(lastActive, at)
  if (!vaultKeys.peek()) return
  if (!fromOtherWindow && at - lastShared > 20_000) {
    lastShared = at
    post({ kind: 'active', at })
  }
  if (settings.peek().stayUnlocked && at - lastSaved > 60_000) {
    lastSaved = at
    void persistKeys()
  }
}

/** Lock if nobody has touched any window for longer than the setting allows. */
export function checkIdle(now = Date.now()): void {
  const minutes = settings.peek().autoLockMinutes
  if (!vaultKeys.peek() || !(minutes > 0)) return
  if (now - lastActive >= minutes * 60_000) void lockVault('idle')
}

/* ----------------------------------------------------- stay unlocked here */

const PERSIST_KEY = 'encryption.keys'

interface PersistedKeys {
  current: string
  keys: Array<[string, CryptoKey]>
  missing: string[]
  lastActive: number
}

async function persistKeys(): Promise<void> {
  const keys = vaultKeys.peek()
  if (!keys || !settings.peek().stayUnlocked) return
  const value: PersistedKeys = {
    current: keys.current,
    keys: [...keys.keys],
    missing: keys.missing,
    lastActive,
  }
  try {
    await setMeta(PERSIST_KEY, value)
  } catch (e) {
    // A browser that cannot store a CryptoKey just asks for the password after a reload.
    console.warn('[slate] could not keep the vault unlocked on this device', e)
  }
}

async function forgetPersistedKeys(): Promise<void> {
  await setMeta(PERSIST_KEY, undefined)
}

/** Turn "Stay unlocked on this device" on or off, saving or dropping the keys to match. */
export async function setStayUnlocked(on: boolean): Promise<void> {
  update({ stayUnlocked: on })
  if (on) await persistKeys()
  else await forgetPersistedKeys()
}

/**
 * The keys kept from last time, if the setting is on, they still fit the
 * keyring, and the vault would not have auto-locked in the meantime.
 */
async function restorePersistedKeys(): Promise<void> {
  if (!settings.peek().stayUnlocked) return forgetPersistedKeys()
  const kept = await getMeta<PersistedKeys>(PERSIST_KEY)
  const keyring = keyringState.peek().keyring
  if (!kept || !keyring) return
  const fits = kept.current === keyring.current && kept.keys.some(([id]) => id === keyring.current)
  const minutes = settings.peek().autoLockMinutes
  const idle = minutes > 0 && Date.now() - kept.lastActive >= minutes * 60_000
  if (!fits || idle) return forgetPersistedKeys()
  lastActive = Math.max(lastActive, kept.lastActive)
  setKeys({ current: kept.current, keys: new Map(kept.keys), missing: kept.missing })
  markActive()
}

/* -------------------------------------------------------- other windows */

type Message =
  | { kind: 'ask' }
  | { kind: 'keys'; current: string; keys: Array<[string, CryptoKey]>; missing: string[] }
  | { kind: 'lock' }
  | { kind: 'active'; at: number }

let channel: BroadcastChannel | undefined

function post(message: Message): void {
  try {
    channel?.postMessage(message)
  } catch (e) {
    // A browser that cannot clone a CryptoKey: each window unlocks on its own.
    console.warn('[slate] could not reach the other windows', e)
  }
}

function shareKeys(): void {
  const keys = vaultKeys.peek()
  if (keys) post({ kind: 'keys', current: keys.current, keys: [...keys.keys], missing: keys.missing })
}

/**
 * Keys another window sent that do not fit this window's keyring yet: it
 * rotated the vault key, and the new keyring has not reached this window. They
 * are taken up when it does, instead of locking.
 */
let offered: VaultKeys | undefined

const fits = (keys: VaultKeys, keyring: Keyring | undefined) => !!keyring && keys.keys.has(keyring.current)

function receive(message: Message): void {
  switch (message.kind) {
    case 'ask':
      shareKeys()
      return
    case 'keys': {
      const keys: VaultKeys = { current: message.current, keys: new Map(message.keys), missing: message.missing }
      const keyring = keyringState.peek().keyring
      const held = vaultKeys.peek()
      if (!keyring) return
      if (keyring.current !== message.current) {
        offered = keys
        return
      }
      // Locked here, or holding keys the keyring has moved on from.
      if (!held || !fits(held, keyring)) void adopt(keys, { broadcast: false })
      return
    }
    case 'lock':
      void lockVault('other-window')
      return
    case 'active':
      markActive(message.at, true)
      return
  }
}

/* ----------------------------------------------------------------- start */

const ACTIVITY = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const

/** How long a window whose keys no longer fit waits for another window's before locking. */
const KEY_GRACE_MS = 400

/**
 * Start watching: called once the vault is loaded. Returns a stop function,
 * which the app never calls and the tests do.
 */
export async function startEncryption(): Promise<() => void> {
  const stops: Array<() => void> = []

  if (typeof BroadcastChannel !== 'undefined') {
    const ch = new BroadcastChannel(`slate:keys:${activeVaultId.peek()}`)
    ch.onmessage = (e: MessageEvent<Message>) => receive(e.data)
    channel = ch
    stops.push(() => {
      ch.close()
      if (channel === ch) channel = undefined
    })
  }

  if (typeof window !== 'undefined') {
    const onInput = () => markActive()
    for (const type of ACTIVITY) addEventListener(type, onInput, { passive: true, capture: true })
    // A tab in the background has its timers slowed or stopped, so coming back is checked at once.
    const onVisible = () => document.visibilityState === 'visible' && checkIdle()
    document.addEventListener('visibilitychange', onVisible)
    const timer = setInterval(() => checkIdle(), 15_000)
    stops.push(() => {
      for (const type of ACTIVITY) removeEventListener(type, onInput, { capture: true })
      document.removeEventListener('visibilitychange', onVisible)
      clearInterval(timer)
    })
  }

  /*
   * Keys this window holds that no longer fit the keyring (it was rotated, or
   * removed, on another device) are dropped rather than used. Unless another
   * window has the keys that do fit: one that rotated them sends them before
   * it writes the keyring, and the two can arrive here in either order. So
   * the other windows are asked, and given a moment to answer.
   */
  let grace: ReturnType<typeof setTimeout> | undefined
  const review = (final: boolean) => {
    const { keyring } = keyringState.peek()
    const keys = vaultKeys.peek()
    if (!keys || fits(keys, keyring)) return
    if (offered && fits(offered, keyring)) {
      const next = offered
      offered = undefined
      void adopt(next, { broadcast: false })
    } else if (final) void lockVault('keyring-changed')
    else {
      post({ kind: 'ask' })
      clearTimeout(grace)
      grace = setTimeout(() => review(true), KEY_GRACE_MS)
    }
  }
  stops.push(
    effect(() => {
      void keyringState.value
      void vaultKeys.value
      // Not from inside the effect: adopting or locking writes the signals it reads.
      queueMicrotask(() => review(false))
    }),
    () => clearTimeout(grace),
  )

  await restorePersistedKeys()
  if (!vaultKeys.peek()) post({ kind: 'ask' })

  return () => {
    for (const stop of stops) stop()
  }
}
