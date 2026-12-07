/**
 * The one error type the encryption core throws, with a code to act on.
 *
 * The interface decides what to say from the code, not the message: "wrong
 * password" and "this note was damaged" call for different words and different
 * buttons, and a caller matching on message text would break the first time a
 * sentence was reworded. The message is for logs and tests.
 */

export type EncryptionErrorCode =
  /** Not something this format can read: bad JSON, a malformed token. */
  | 'format'
  /** Written by a newer version of the format than this one. */
  | 'newer-format'
  /** The password or recovery key did not open the keyring. */
  | 'wrong-secret'
  /** A recovery key with a typo in it: its check characters do not match. */
  | 'checksum'
  /** A token names a key that is not in the keyring, or was not opened. */
  | 'unknown-key'
  /** A token failed its integrity check: damaged, or tampered with. */
  | 'corrupt'
  /** A request the format rules refuse, such as encrypting the front matter. */
  | 'not-allowed'
  /** Needs the vault unlocked: reading or changing an encrypted body while locked. */
  | 'locked'

export class EncryptionError extends Error {
  constructor(
    readonly code: EncryptionErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'EncryptionError'
  }
}
