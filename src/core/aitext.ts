/**
 * What AI features may read of a note (docs/encryption.md §7).
 *
 * Every note's text goes to the provider through here. A plain note is sent as
 * it reads. An encrypted note is sent decrypted only while the vault is
 * unlocked and "Send decrypted content to AI" is on, on this device; otherwise
 * its title and front matter are all that go, as they are all that a locked
 * vault can read either.
 */

import { parseFrontmatter } from './markdown'
import { lockedView } from './sealed'
import { settings } from './settings'
import { getEntry, getRaw, getText, isEncrypted } from './vault'

export interface AiText {
  text: string
  /**
   * `plain`: not encrypted. `decrypted`: encrypted, and this is its decrypted
   * text, so whatever is made from it is saved encrypted. `withheld`:
   * encrypted, and this is its front matter alone.
   */
  kind: 'plain' | 'decrypted' | 'withheld'
  /** Why a `withheld` note was: the vault is locked, or the switch is off. */
  why?: 'locked' | 'not-allowed'
}

export function aiText(path: string): AiText | undefined {
  const f = getRaw(path)
  if (!f || f.kind !== 'note' || f.deleted || f.text === undefined) return undefined
  if (!isEncrypted(path)) return { text: getText(path) ?? '', kind: 'plain' }
  const open = getEntry(path)?.encrypted === 'open'
  if (open && settings.peek().ai.sendDecrypted) return { text: getText(path) ?? '', kind: 'decrypted' }
  return { text: lockedView(f.text), kind: 'withheld', why: open ? 'not-allowed' : 'locked' }
}

/**
 * What of an encrypted note an AI feature that works on its body can do: the
 * answer for Summarise or Transform on the note itself, or Ask about it.
 */
export function aiMayRead(path: string): 'yes' | 'locked' | 'not-allowed' {
  const t = aiText(path)
  return t?.kind === 'withheld' ? (t.why ?? 'locked') : 'yes'
}

/** What to tell somebody an AI feature was refused for an encrypted note. */
export function aiRefusal(why: 'locked' | 'not-allowed'): string {
  return why === 'locked'
    ? 'This note is encrypted. Unlock the vault first.'
    : 'This note is encrypted, and decrypted text isn’t sent to AI. Turn on “Send decrypted content to AI” in Settings → AI to allow it.'
}

/** A withheld note's front matter as text a model can read, without the `---` lines. */
export function frontMatterText(text: string): string {
  const { bodyStart } = parseFrontmatter(text)
  return text
    .slice(0, bodyStart)
    .replace(/^---[ \t]*\r?\n/, '')
    .replace(/\r?\n---[ \t]*\r?\n?$/, '')
    .trim()
}
