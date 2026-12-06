/**
 * The padlock: whether the vault is locked, and the quickest way to change
 * that. Shown only once encryption is set up (or, for now, in preview).
 */

import { encryptionStatus, lockVault } from '../core/encryption'
import { IconLock, IconLockOpen, IconWarn } from './Icons'
import { encryptionOffered, openEncryptionDialog } from './encryptionUi'
import { openSettings } from './state'

export function VaultLock({ size = 16 }: { size?: number }) {
  const status = encryptionStatus.value
  if (!encryptionOffered.value || status === 'off') return null

  if (status === 'unreadable') {
    return (
      <button
        class="icon-btn vault-lock"
        title="The encryption keyring can’t be read"
        aria-label="The encryption keyring can’t be read"
        onClick={() => openSettings('encryption')}
      >
        <IconWarn size={size} />
      </button>
    )
  }

  const unlocked = status === 'unlocked'
  const label = unlocked ? 'Unlocked — lock the vault' : 'Locked — unlock the vault'
  return (
    <button
      class="icon-btn vault-lock"
      data-unlocked={unlocked ? '1' : '0'}
      title={label}
      aria-label={label}
      onClick={() => (unlocked ? void lockVault() : openEncryptionDialog({ kind: 'unlock' }))}
    >
      {unlocked ? <IconLockOpen size={size} /> : <IconLock size={size} />}
    </button>
  )
}
