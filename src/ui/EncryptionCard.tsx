/**
 * Settings → Encryption: set it up, lock and unlock, the password and the
 * recovery key, and this device's auto-lock. See docs/encryption.md §6 and §9.
 */

import { encryptionStatus, keyringState, lockVault, setStayUnlocked, vaultKeys } from '../core/encryption'
import { settings, update } from '../core/settings'
import { IconLock, IconLockOpen, IconWarn } from './Icons'
import { explain, openEncryptionDialog, reencrypting, runReencrypt } from './encryptionUi'
import { revision, staleEncrypted } from '../core/vault'

const AUTO_LOCK: Array<[number, string]> = [
  [5, 'After 5 minutes'],
  [15, 'After 15 minutes'],
  [30, 'After 30 minutes'],
  [60, 'After an hour'],
  [240, 'After 4 hours'],
  [0, 'Never'],
]

export function EncryptionCard() {
  const status = encryptionStatus.value
  const s = settings.value

  if (status === 'unreadable') {
    return (
      <div class="callout callout-danger">
        <IconWarn size={13} style={{ verticalAlign: '-2px', marginRight: 4 }} />
        <strong>This vault’s keyring can’t be read.</strong>{' '}
        {explain(keyringState.value.error, false)} The file is{' '}
        <code>.backstage/encryption/keyring.json</code>.
      </div>
    )
  }

  if (status === 'off') {
    return (
      <>
        <p class="enc-text">
          Encrypt whole notes, or just a passage in one, under a single password for this vault.
          Front matter stays readable, so tags and properties can still be searched. Notes are
          encrypted before they leave this device, so your sync service only ever holds the
          encrypted text.
        </p>
        <p class="enc-text">
          Setting it up encrypts nothing by itself: choose <em>Encrypt note</em> from a note’s menu
          or the command palette for each note you want kept private.
        </p>
        <div class="enc-actions">
          <button class="btn btn-primary" onClick={() => openEncryptionDialog({ kind: 'setup' })}>
            Set up encryption…
          </button>
        </div>
      </>
    )
  }

  const unlocked = status === 'unlocked'
  const missing = vaultKeys.value?.missing ?? []
  // Read so the count follows the vault; a scan of notes holding a token.
  void revision.value
  const running = reencrypting.value
  const stale = unlocked && !running ? staleEncrypted().length : 0

  return (
    <>
      <div class="enc-status" data-unlocked={unlocked ? '1' : '0'}>
        {unlocked ? <IconLockOpen size={18} /> : <IconLock size={18} />}
        <div>
          <strong>{unlocked ? 'Unlocked' : 'Locked'}</strong>
          <small>
            {unlocked
              ? 'Encrypted notes can be read and edited on this device.'
              : 'Encrypted notes stay unreadable until you unlock.'}
          </small>
        </div>
        <span class="spacer" />
        {unlocked ? (
          <button class="btn" onClick={() => void lockVault()}>
            Lock now
          </button>
        ) : (
          <button class="btn btn-primary" onClick={() => openEncryptionDialog({ kind: 'unlock' })}>
            Unlock…
          </button>
        )}
      </div>

      {missing.length > 0 && (
        <div class="callout callout-danger">
          <strong>Some older encrypted text can’t be opened with this password.</strong> The
          password was changed on one device while the vault key changed on another. Set the
          password again using your recovery key to bring everything under one password.
          <div class="enc-actions">
            <button
              class="btn"
              onClick={() => openEncryptionDialog({ kind: 'change-password', useRecovery: true })}
            >
              Use the recovery key…
            </button>
          </div>
        </div>
      )}

      {running && (
        <div class="callout">
          Re-encrypting under the new key… {running.total ? `${running.done} of ${running.total}` : ''}
        </div>
      )}
      {stale > 0 && (
        <div class="callout">
          <strong>
            {stale} {stale === 1 ? 'note is' : 'notes are'} still encrypted under an older key.
          </strong>{' '}
          The vault key was changed, and re-encrypting didn’t finish here.
          <div class="enc-actions">
            <button class="btn" onClick={() => void runReencrypt()}>
              Re-encrypt now
            </button>
          </div>
        </div>
      )}

      <div class="enc-actions">
        <button class="btn" onClick={() => openEncryptionDialog({ kind: 'change-password' })}>
          Change password…
        </button>
        <button class="btn" onClick={() => openEncryptionDialog({ kind: 'new-recovery' })}>
          New recovery key…
        </button>
        <button
          class="btn"
          disabled={!unlocked || !!running}
          title={unlocked ? undefined : 'Unlock the vault first'}
          onClick={() => openEncryptionDialog({ kind: 'rotate-key' })}
        >
          Change vault key…
        </button>
      </div>

      <h4 class="set-group">On this device</h4>

      <label class="field">
        <span>Lock automatically</span>
        <select
          value={String(s.autoLockMinutes)}
          onChange={(e) => update({ autoLockMinutes: Number((e.target as HTMLSelectElement).value) })}
        >
          {AUTO_LOCK.map(([minutes, label]) => (
            <option key={minutes} value={String(minutes)}>
              {label}
            </option>
          ))}
        </select>
        <small>Counted from the last time you touched Slate, in any of its windows.</small>
      </label>

      <label class="check">
        <input
          type="checkbox"
          checked={s.stayUnlocked}
          onChange={(e) => void setStayUnlocked((e.target as HTMLInputElement).checked)}
        />
        <span>
          Stay unlocked when Slate is reloaded
          <small>
            Keeps the vault’s keys in this browser, so a reload doesn’t ask for the password.
            Anyone who can use this browser profile can then read your encrypted notes until it
            locks. Leave this off on a shared computer.
          </small>
        </span>
      </label>

      <div class="callout">
        <strong>If Slate is ever gone,</strong> the vault’s <code>.backstage/encryption/</code>{' '}
        folder holds a recovery kit: <code>decrypt.html</code> opens in any browser, offline, and
        decrypts notes with your password or recovery key. <code>README.md</code> there describes
        the format in full. The folder is hidden, like every name starting with a dot: in the
        Finder, ⌘⇧. shows it.
      </div>
    </>
  )
}
