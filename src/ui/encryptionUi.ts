/**
 * What the interface needs to know about encryption, beyond the core's state:
 * whether to offer it at all yet, and which dialog is open.
 *
 * **Offered behind a preview switch until notes can be encrypted** (phase 3 of
 * docs/encryption.md). Before then, setting a password that protects nothing
 * would be a promise the app cannot keep. `?preview=encryption` turns it on for
 * this browser and `?preview=off` turns it off again. A vault that already has
 * a keyring (set up in a preview on another device, say) always shows it, so
 * nobody is left with a locked vault and no way to see why.
 */

import { computed, signal } from '@preact/signals'
import { encryptionStatus } from '../core/encryption'
import { EncryptionError } from '../core/crypto/errors'

const PREVIEW_KEY = 'slate:preview'

function readPreview(): boolean {
  try {
    const asked = new URLSearchParams(location.search).get('preview')
    if (asked === 'encryption') localStorage.setItem(PREVIEW_KEY, 'encryption')
    else if (asked === 'off') localStorage.removeItem(PREVIEW_KEY)
    return localStorage.getItem(PREVIEW_KEY) === 'encryption'
  } catch {
    return false
  }
}

export const encryptionPreview = signal(readPreview())

export const encryptionOffered = computed(
  () => encryptionPreview.value || encryptionStatus.value !== 'off',
)

export type EncryptionDialogMode =
  | { kind: 'setup' }
  | { kind: 'unlock'; then?: () => void }
  | { kind: 'change-password'; useRecovery?: boolean }
  | { kind: 'new-recovery' }

export const encryptionDialog = signal<EncryptionDialogMode | null>(null)

export function openEncryptionDialog(mode: EncryptionDialogMode): void {
  encryptionDialog.value = mode
}

/** Do something that needs the vault unlocked, asking for the password first if it is not. */
export function whenUnlocked(run: () => void): void {
  if (encryptionStatus.value === 'unlocked') run()
  else openEncryptionDialog({ kind: 'unlock', then: run })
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
