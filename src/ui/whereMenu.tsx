/**
 * Where a note is: the chevron beside the note's title, and the menu it opens.
 *
 * A note's folder is not on screen anywhere once it is open — the list may be
 * showing a tag, a search, a day, or every note in the vault — and a path is
 * too long to leave lying in the header, where it would push the title out of
 * the way of the one thing the header is for. So it is asked for: point at the
 * title, a chevron appears, and the menu lists the folders the note is in.
 *
 * Nearest first, then outward to the vault, the way a Mac title bar's
 * Command-click menu lists the folders a document is in. The question being
 * answered is "what folder is this in", and the answer is the first line.
 */

import { signal } from '@preact/signals'
import { setFolderOpen, setSharedOpen } from '../core/disclosure'
import { settings, update } from '../core/settings'
import { sharedHolding } from '../core/shared'
import { activeVault } from '../core/vaults'
import { IconFolder, IconNotes } from './Icons'
import { closeDrawer, revealSidebar } from './layout'
import { openMenu, type MenuItem } from './Menu'
import { editorMaximized, setScope } from './state'

/** The class the menu is opened with, so the title can stay drawn as open. */
export const WHERE_MENU = 'where-menu'

/** The folders a note in `folder` is in, nearest first: `A/B/C`, `A/B`, `A`. */
export function enclosingFolders(folder: string): string[] {
  const parts = folder.split('/').filter(Boolean)
  return parts.map((_, i) => parts.slice(0, parts.length - i).join('/'))
}

/**
 * A folder the sidebar has been asked to bring into view — and to flash, when
 * the asking was "show me where this is" rather than "take me there", where
 * the row being the selected one already says it. A new object every time, so
 * asking twice for the same folder still scrolls to it.
 */
export const revealedFolder = signal<{ path: string; flash: boolean } | undefined>(undefined)

/** How long the flash lasts; `side-flash` in app.css runs for the same. */
const FLASH_MS = 1600

function reveal(path: string, flash: boolean) {
  // Every folder above it opened, and the Folders group itself (or Shared, for
  // a folder listed there), or there is no row on screen to bring into view.
  for (const p of enclosingFolders(path).slice(1)) setFolderOpen(p, true)
  if (sharedHolding(path)) setSharedOpen(true)
  else if (settings.peek().collapseFolders) update({ collapseFolders: false })
  const r = { path, flash }
  revealedFolder.value = r
  setTimeout(() => {
    if (revealedFolder.peek() === r) revealedFolder.value = undefined
  }, FLASH_MS)
}

/**
 * Open a folder in the note list. Focus mode has put the list away, so it
 * comes back: going to a folder you cannot see would look like nothing at all.
 */
function goToFolder(path: string) {
  editorMaximized.value = false
  setScope({ kind: 'folder', path })
  closeDrawer()
  reveal(path, false)
}

/** Bring the note's folder into view in the sidebar, without changing the list. */
function showInSidebar(path: string) {
  editorMaximized.value = false
  revealSidebar()
  reveal(path, true)
}

/**
 * The menu itself, for a note in `folder` (`''` for the top of the vault),
 * opened at `at` — under the title, by the chevron that asks for it.
 */
export function openWhereMenu(at: { clientX: number; clientY: number }, folder: string) {
  const chain = enclosingFolders(folder)
  const items: MenuItem[] = chain.map((p, i) => ({
    label: p.slice(p.lastIndexOf('/') + 1),
    icon: <IconFolder size={15} />,
    labelClass: i === 0 ? 'menu-strong' : undefined,
    onSelect: () => goToFolder(p),
  }))
  // The vault, at the top of every path. A note in no folder is simply in it.
  items.push({
    label: activeVault()?.name ?? 'Slate',
    icon: <IconNotes size={15} />,
    labelClass: chain.length ? undefined : 'menu-strong',
    onSelect: () => {
      editorMaximized.value = false
      setScope({ kind: 'all' })
      closeDrawer()
    },
  })
  if (chain.length)
    items.push({ label: 'Show in sidebar', separated: true, onSelect: () => showInSidebar(folder) })
  openMenu(at, items, undefined, { cls: WHERE_MENU })
}
