/**
 * What the interface needs to know about encryption, beyond the core's state:
 * which dialog is open, and the flows that start from a command or a menu —
 * each of which sets encryption up, or unlocks, first if it has to.
 */

import { signal } from '@preact/signals'
import type { EditorView } from '@codemirror/view'
import { encryptionStatus } from '../core/encryption'
import { EncryptionError } from '../core/crypto/errors'
import { deleteVersions } from '../core/db'
import { inlineFailure, openInline } from '../core/sealed'
import { getEntry, isEncrypted, notes, reencryptVault, setNoteEncrypted } from '../core/vault'
import { cannotEncryptIn, sharedHolding } from '../core/shared'
import { activeEditor, noteContext } from '../editor/context'
import {
  type SecretMenuRequest,
  decryptSecretIn,
  encryptSelectionIn,
  isRevealed,
  setRevealed,
} from '../editor/secrets'
import { openConfirm } from './ConfirmDialog'
import { openMenu } from './Menu'
import { notify } from './state'

export type EncryptionDialogMode =
  | { kind: 'setup'; then?: () => void }
  | { kind: 'unlock'; then?: () => void }
  | { kind: 'change-password'; useRecovery?: boolean }
  | { kind: 'new-recovery' }
  | { kind: 'encrypt-note'; path: string }
  | { kind: 'edit-secret'; token: string; pos: number; view: EditorView; plain: string }
  | { kind: 'rotate-key' }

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
  const shared = sharedHolding(path)
  if (shared) return notify(cannotEncryptIn(shared), 'error')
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

/* ---------------------------------------------------------- key rotation */

/** Re-encrypting after a key rotation: how far it has got, while it runs. */
export const reencrypting = signal<{ done: number; total: number } | null>(null)

/**
 * Encrypt every note again under the current key (docs/encryption.md §3.4).
 * Run straight after a rotation, and again from Settings if it was cut short.
 */
export async function runReencrypt(): Promise<void> {
  if (reencrypting.peek()) return
  reencrypting.value = { done: 0, total: 0 }
  try {
    await flushEditors()
    const { changed, failed } = await reencryptVault((done, total) => (reencrypting.value = { done, total }))
    if (failed) {
      notify(
        `Re-encrypted ${changed} ${changed === 1 ? 'note' : 'notes'}. ${failed} couldn’t be decrypted and still use an older key.`,
        'error',
      )
    } else {
      notify(changed ? `Re-encrypted ${changed} ${changed === 1 ? 'note' : 'notes'} under the new key` : 'Everything already uses the new key')
    }
  } catch (e) {
    notify(`Re-encrypting stopped: ${explain(e, false)} Settings → Encryption picks it up again.`, 'error')
  } finally {
    reencrypting.value = null
  }
}

/* -------------------------------------------------------------- renames */

/**
 * Before a rename: locked, links inside encrypted notes can't be found, so
 * they'd keep pointing at the old name (docs/encryption.md §8.3). Offer to
 * unlock first; renaming anyway is still allowed.
 */
export function beforeRename(what: string, run: () => void, cancel?: () => void): void {
  if (encryptionStatus.peek() !== 'locked' || !notes.peek().some((n) => n.encrypted === 'sealed')) {
    run()
    return
  }
  openConfirm({
    title: 'Unlock first?',
    body: `The vault is locked, so links to ${what} inside encrypted notes can’t be found, and would keep the old name. Unlock first to update those too.`,
    confirm: 'Unlock and rename',
    other: { label: 'Rename anyway', run },
    onConfirm: () => whenUnlocked(run),
    onCancel: cancel,
  })
}

/* ------------------------------------------------------ inline secrets */

/**
 * "Encrypt selection": the selected text becomes an inline secret
 * (docs/encryption.md §4.2). Sets up or unlocks first if need be.
 */
export function encryptSelectionFlow(view: EditorView | null = activeEditor.peek()): void {
  if (!view) return notify('Open a note and select the text to encrypt.')
  if (view.state.selection.main.empty) return notify('Select the text to encrypt first.')
  if (view.state.readOnly) return notify('This note can’t be changed.')
  const path = view.state.facet(noteContext).path
  if (isEncrypted(path)) return notify('This whole note is already encrypted.')
  const shared = sharedHolding(path)
  if (shared) return notify(cannotEncryptIn(shared), 'error')
  whenUnlocked(() => {
    if (!view.dom.isConnected) return
    void encryptSelectionIn(view).then(
      (plain) => {
        // The buffer holds the token now; earlier saves may not.
        notify('Encrypted. Earlier versions of this note on this device may still hold it.', 'info', {
          label: 'Delete those',
          run: () => void dropVersionsHolding(path, plain),
        })
      },
      (e) => notify(explain(e, false), 'error'),
    )
  })
}

/** Delete the versions of a note that hold `plain`, once the editor has saved. */
async function dropVersionsHolding(path: string, plain: string): Promise<void> {
  try {
    await flushEditors()
    const n = await deleteVersions(path, (v) => v.text.includes(plain))
    notify(n ? `Deleted ${n} earlier ${n === 1 ? 'version' : 'versions'}` : 'No earlier version held it')
  } catch (e) {
    notify(explain(e, false), 'error')
  }
}

/** The menu a secret's chip opens. */
export function openSecretMenu(req: SecretMenuRequest): void {
  const { view, token, pos } = req
  const at = { clientX: req.x, clientY: req.y }
  const status = encryptionStatus.peek()
  if (status !== 'unlocked') {
    openMenu(at, [{ label: 'Unlock to read…', onSelect: () => whenUnlocked(() => undefined) }], 'Encrypted text')
    return
  }
  const failure = inlineFailure(token)
  if (failure) {
    notify(explain(failure, false), 'error')
    return
  }
  const fail = (e: unknown) => notify(explain(e, false), 'error')
  const shown = isRevealed(view.state, token)
  const writable = !view.state.readOnly
  openMenu(
    at,
    [
      {
        label: shown ? 'Hide' : 'Reveal',
        onSelect: () => setRevealed(view, token, !shown).catch(fail),
      },
      {
        label: 'Copy',
        onSelect: () =>
          openInline(token)
            .then((plain) => navigator.clipboard.writeText(plain))
            .then(() => notify('Copied'))
            .catch(fail),
      },
      ...(writable
        ? [
            {
              label: 'Edit…',
              onSelect: () =>
                openInline(token)
                  .then((plain) => openEncryptionDialog({ kind: 'edit-secret', token, pos, view, plain }))
                  .catch(fail),
            },
            {
              label: 'Remove encryption',
              separated: true,
              onSelect: () =>
                decryptSecretIn(view, token, pos)
                  .then((ok) => {
                    if (!ok) notify('It has changed since. Try again.')
                  })
                  .catch(fail),
            },
          ]
        : []),
    ],
    'Encrypted text',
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
