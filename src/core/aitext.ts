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
import { findInlineTokens } from './crypto/note'
import { hasInlineSecrets, inlineFor, lockedView, vaultKeys } from './sealed'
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
  const allowed = !!vaultKeys.peek() && !!settings.peek().ai.sendDecrypted
  if (!isEncrypted(path)) return withSecrets(getText(path) ?? '', 'plain', allowed)
  const open = getEntry(path)?.encrypted === 'open'
  if (open && allowed) return withSecrets(getText(path) ?? '', 'decrypted', allowed)
  return { text: lockedView(f.text), kind: 'withheld', why: open ? 'not-allowed' : 'locked' }
}

/** What an inline secret is sent as when what it says may not go. */
export const SECRET_PLACEHOLDER = '[encrypted]'

/**
 * Inline secrets (§4.2) go as what they say where that is allowed, which makes
 * whatever is made from the note something to save encrypted, and as
 * `[encrypted]` otherwise. Never as a token: base64 means nothing to a model.
 */
function withSecrets(text: string, kind: 'plain' | 'decrypted', allowed: boolean): AiText {
  if (!hasInlineSecrets(text)) return { text, kind }
  let out = ''
  let at = 0
  let revealed = false
  for (const t of findInlineTokens(text)) {
    const plain = allowed ? inlineFor(t.token) : undefined
    if (plain !== undefined) revealed = true
    out += text.slice(at, t.from) + (plain ?? SECRET_PLACEHOLDER)
    at = t.to
  }
  return { text: out + text.slice(at), kind: revealed ? 'decrypted' : kind }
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
