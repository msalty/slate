/**
 * Names never read, never written, and never deleted, on any sync target.
 *
 * A connected folder and a WebDAV server are both places other tools own too,
 * and every one of them keeps state there that is emphatically not part of the
 * vault: `.git` is the repository, `.obsidian` is Obsidian's workspace and
 * plugins, `.stfolder` is Syncthing's marker, and `~$Report.xlsx` is the owner
 * file Excel writes beside a workbook while it is open and removes when it
 * closes. Slate has no business syncing any of it to a phone, and — much more
 * importantly — no business *deleting* it, which is what would happen the
 * moment the vault decided those files were notes some other device removed.
 *
 * So the rule is symmetric and absolute: the sync engine (core/engine.ts) skips
 * a matching path on both sides, which means it can neither replicate it nor
 * remove it. A lock file is also the worst kind of thing to try: it appears and
 * vanishes under you, and servers that know what it is refuse to store it, so
 * every run would report it as a failure and none would ever succeed.
 *
 * Slate's own files live under `.backstage/`, the one dot-name that is not
 * someone else's: it is exempt at the vault's root, and only there. Inside it
 * the rule applies as everywhere else, so a `.DS_Store` or another tool's temp
 * file in there is still left alone.
 */

import { BACKSTAGE } from './types'
import { normPath } from './util'

export function isIgnoredName(name: string): boolean {
  return (
    // Every dotfile and dot-directory: .git, .obsidian, .trash, .DS_Store,
    // .stfolder, .syncthing.*.tmp, and whatever the next tool invents.
    name.startsWith('.') ||
    // Office and editor lock files, which appear and vanish under you.
    name.startsWith('~$') ||
    name.endsWith('~') ||
    name === 'node_modules' ||
    name === 'Thumbs.db' ||
    name === 'desktop.ini'
  )
}

/**
 * Whether the entry `name` in the folder `parent` is off-limits — the vault's
 * own folder at the root is not. For a walk that meets one name at a time.
 */
export function isIgnoredEntry(parent: string, name: string): boolean {
  return isIgnoredName(name) && !(normPath(parent) === '' && name === BACKSTAGE)
}

/** A path is off-limits if any of its segments is. */
export function isIgnoredPath(path: string): boolean {
  const segs = normPath(path).split('/')
  return segs.some((seg, i) => isIgnoredName(seg) && !(i === 0 && seg === BACKSTAGE))
}
