/**
 * The vault's own folder as it used to be named: `backstage/`, without the dot.
 *
 * It was renamed to `.backstage/` (see `BACKSTAGE` in core/types.ts). A vault
 * from before is moved across by core/backstagemove.ts, but not at the instant
 * it opens: a device that has not synced yet must not move files another device
 * has already moved, or the two copies meet on the server as a conflict. So for
 * the seconds between opening and that first sync, the files can still be at
 * the old address, and these predicates let the rest of Slate keep treating
 * them as its own: hidden from every list, read when the new copy is missing.
 *
 * Only what Slate and its helpers put there is matched, by the name directly
 * under the old folder. A folder somebody makes today called `backstage` is an
 * ordinary folder, and a note at `backstage/Ideas.md` is an ordinary note.
 *
 * Pure: no vault access, so anything may import it.
 */

import { BACKSTAGE } from './types'
import { normPath } from './util'

export const LEGACY_BACKSTAGE = 'backstage'

/** The names Slate, and the calendar helper, ever wrote directly into `backstage/`. */
const OWNED = new Set([
  'config.json',
  'folders.json',
  'smart-folders.json',
  'templates.json',
  'devices',
  'encryption',
  'trash',
  'calendar',
])

/** Whether `path` is one of Slate's files at the old address. */
export function isLegacyBackstage(path: string): boolean {
  const segs = normPath(path).split('/')
  return segs.length >= 2 && segs[0] === LEGACY_BACKSTAGE && OWNED.has(segs[1])
}

/** Where a file at the old address belongs now. `path` must pass `isLegacyBackstage`. */
export function currentFor(legacyPath: string): string {
  return BACKSTAGE + normPath(legacyPath).slice(LEGACY_BACKSTAGE.length)
}

/**
 * The old address of a path in the vault's folder, or undefined for any other
 * path or one whose old address Slate would never have written.
 */
export function legacyFor(path: string): string | undefined {
  const p = normPath(path)
  if (!p.startsWith(`${BACKSTAGE}/`)) return undefined
  const old = LEGACY_BACKSTAGE + p.slice(BACKSTAGE.length)
  return isLegacyBackstage(old) ? old : undefined
}
