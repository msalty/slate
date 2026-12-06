/**
 * What the interface needs to know about encryption, beyond the core's state:
 * which dialog is open, and the flows that start from a command or a menu —
 * each of which sets encryption up, or unlocks, first if it has to.
 */

import { signal } from '@preact/signals'
import { encryptionStatus } from '../core/encryption'
import { EncryptionError } from '../core/crypto/errors'
import { getEntry, isEncrypted, setNoteEncrypted } from '../core/vault'
import { openConfirm } from './ConfirmDialog'
import { notify } from './state'

export type EncryptionDialogMode =
  | { kind: 'setup'; then?: () => void }
  | { kind: 'unlock'; then?: () => void }
  | { kind: 'change-password'; useRecovery?: boolean }
  | { kind: 'new-recovery' }
  | { kind: 'encrypt-note'; path: string }

export const encryptionDialog = signal<EncryptionDialogMode | null>(null)

export function openEncryptionDialog(mode: EncryptionDialogMode): void {
  encryptionDialog.value = mode
}

/**
 * Do something that needs the vault unlocked: set encryption up first if it
 * is not, and ask for the password if it is locked.
 */
export function whenUnlocked(run: () => void): void {
  const status = encryptionStatus.peek()
  if (status === 'unlocked') run()
  else if (status === 'off') openEncryptionDialog({ kind: 'setup', then: run })
  else if (status === 'locked') openEncryptionDialog({ kind: 'unlock', then: run })
  else notify('This vault’s encryption keyring can’t be read. See Settings → Encryption.', 'error')
}

/* ------------------------------------------------------ the open editor */

const flushers = new Set<() => Promise<void>>()

/**
 * Registered by each editor: write its buffer now. Encrypting or decrypting a
 * note starts from what is stored, so an edit still waiting on autosave has to
 * be stored first.
 */
export function onFlushRequest(fn: () => Promise<void>): () => void {
  flushers.add(fn)
  return () => flushers.delete(fn)
}

async function flushEditors(): Promise<void> {
  await Promise.all([...flushers].map((fn) => fn().catch(() => undefined)))
}

/* ------------------------------------------------- encrypt, decrypt a note */

/** "Encrypt note": set up or unlock first if need be, then ask how. */
export function encryptNoteFlow(path: string): void {
  if (isEncrypted(path)) return notify('This note is already encrypted.')
  whenUnlocked(() => openEncryptionDialog({ kind: 'encrypt-note', path }))
}

/** Encrypt it, once the dialog has been answered. */
export async function encryptNow(path: string, dropPlainVersions: boolean): Promise<void> {
  await flushEditors()
  await setNoteEncrypted(path, true, { dropPlainVersions })
}

/** "Remove encryption": confirmed, since it writes plain text that then syncs everywhere. */
export function decryptNoteFlow(path: string): void {
  if (!isEncrypted(path)) return notify('This note isn’t encrypted.')
  const title = getEntry(path)?.title ?? 'this note'
  whenUnlocked(() =>
    openConfirm({
      title: 'Remove encryption?',
      body: `“${title}” will be saved as plain text, here and on every device it syncs to, and your sync service will be able to read it.`,
      confirm: 'Remove encryption',
      onConfirm: async () => {
        try {
          await flushEditors()
          await setNoteEncrypted(path, false)
          notify('Encryption removed')
        } catch (e) {
          notify(explain(e, false), 'error')
        }
      },
    }),
  )
}

/** What to tell somebody when a secret did not work. */
export function explain(e: unknown, usingRecovery: boolean): string {
  if (!(e instanceof EncryptionError)) return (e as Error)?.message ?? String(e)
  switch (e.code) {
    case 'wrong-secret':
      return usingRecovery
        ? 'That recovery key doesn’t unlock this vault.'
        : 'That password doesn’t unlock this vault. If it was changed on another device recently, sync first.'
    case 'checksum':
      return 'That recovery key has a typo in it. Check each group of four.'
    case 'format':
      return usingRecovery ? `${e.message} It’s 14 groups of 4.` : e.message
    case 'newer-format':
      return 'This vault’s encryption was set up by a newer version of Slate. Update Slate on this device.'
    case 'locked':
      return 'The vault is locked. Unlock it and try again.'
    case 'unknown-key':
      return 'It was encrypted with a key this password doesn’t open. Setting the password again with your recovery key fixes this (Settings → Encryption).'
    case 'corrupt':
      return 'Its encrypted text has been damaged, so it can’t be decrypted. Version history may hold an intact copy.'
    default:
      return e.message
  }
}

/**
 * A rough read of a password's strength, to warn and never to refuse: a long
 * phrase of ordinary words is strong, and that is the advice it gives.
 */
export function passwordStrength(pw: string): { level: 0 | 1 | 2 | 3; label: string; hint: string } {
  if (!pw) return { level: 0, label: '', hint: '' }
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(pw)).length
  const words = pw.trim().split(/\s+/).length
  const score = pw.length + (classes - 1) * 3 + (words >= 4 ? 6 : 0)
  if (score >= 24) return { level: 3, label: 'Strong', hint: '' }
  if (score >= 16) return { level: 2, label: 'Fair', hint: 'Longer is stronger: four or more ordinary words make a good password.' }
  return { level: 1, label: 'Weak', hint: 'Anyone who gets a copy of your vault could guess this. Four or more ordinary words make a good password.' }
}
