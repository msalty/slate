/** What the app says and asks about shared folders. See core/shared.ts. */

import { isWithin, sharedHolding, sharedUnder, sharedWith } from '../core/shared'
import { deleteFolder, type FolderNode } from '../core/folders'
import { basename } from '../core/util'
import { fileUses, frozenReason, getEntry, settleVault } from '../core/vault'
import { openConfirm } from './ConfirmDialog'
import { notify } from './state'

/**
 * Before deleting one note or file: true to go ahead.
 *
 * In a shared folder it goes for everybody, so it is always asked there.
 * Elsewhere only where it always was (`ask`). `detail` is one more line about
 * what deleting it does.
 */
export function confirmDelete(path: string, title: string, ask = false, detail?: string): boolean {
  const why = frozenReason(path)
  if (why) {
    notify(why, 'error')
    return false
  }
  const shared = sharedHolding(path)
  const more = detail ? `\n\n${detail}` : ''
  if (shared)
    return confirm(
      `Delete "${title}" for everyone?${more}\n\nIt is in the shared folder “${shared.name}”, shared ${sharedWith(shared)}. Only you will find it in Deleted.`,
    )
  return !ask || confirm(`Move "${title}" to Deleted?${more}`)
}

/**
 * Before deleting a file: asked wherever notes still use it, since they would be
 * left pointing at nothing, and always in a shared folder.
 */
export function confirmDeleteFile(path: string): boolean {
  settleVault()
  const n = fileUses.peek().get(path)?.length ?? 0
  return confirmDelete(
    path,
    basename(path),
    n > 0,
    n ? `${n} note${n === 1 ? ' uses' : 's use'} this file and will no longer show it.` : undefined,
  )
}

/** The folders whose "everyone can read this" has been read, on this device. */
const TOLD = 'slate-shared-told'
const told = (): string[] => {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(TOLD) ?? '[]')
    return Array.isArray(ids) ? ids : []
  } catch {
    return []
  }
}

/**
 * Before moving a note into `folder`: true to go ahead.
 *
 * Into a shared folder, asked once for each on this device, and every time for
 * an encrypted note. Out of one, always: to everybody else that is a delete.
 */
export function confirmMove(path: string, folder: string): boolean {
  const why = frozenReason(path)
  if (why) {
    notify(why, 'error')
    return false
  }
  const from = sharedHolding(path)
  const to = sharedHolding(folder)
  if (from?.id === to?.id) return true
  const entry = getEntry(path)
  const title = entry?.title ?? path
  const lines: string[] = []
  if (from) lines.push(`It leaves the shared folder “${from.name}”, and the vault of everyone else in it.`)
  if (to && entry?.encrypted) lines.push('It is encrypted, so the other members will see it but can’t open it.')
  else if (to && (from || !told().includes(to.id)))
    lines.push(`Everyone in “${to.name}” will be able to read, change and delete it.`)
  if (!lines.length) return true
  if (!confirm(`Move "${title}" ${to ? `into the shared folder “${to.name}”` : 'out'}?\n\n${lines.join('\n\n')}`))
    return false
  if (to && !told().includes(to.id)) {
    try {
      localStorage.setItem(TOLD, JSON.stringify([...told(), to.id]))
    } catch {
      // Asked again next time.
    }
  }
  return true
}

/** Unlike a delete, leaving puts nothing in Deleted. */
const NOT_KEPT = 'They won’t be in Deleted, so copy out any you want to keep first.'

const notesIn = (n: number) => `${n} note${n === 1 ? '' : 's'}`

const list = (names: string[]) =>
  names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`

/** "Delete folder", or "Leave" for a shared one. `done` runs once it has gone. */
export function removeFolderFlow(node: FolderNode, done: () => void): void {
  const shared = sharedUnder(node.path)

  const go = async (said: (deleted: number) => string) => {
    if (shared.length) notify(`Leaving ${list(shared.map((s) => `“${s.name}”`))}…`)
    try {
      const n = await deleteFolder(node.path)
      done()
      notify(said(n))
    } catch (e) {
      notify((e as Error).message, 'error')
    }
  }

  const self = shared.find((s) => s.path === node.path)
  if (self) {
    openConfirm({
      title: `Leave “${self.name}”?`,
      body: `${
        self.others.length
          ? `It stays as it is for the other members: ${list(self.others)}.`
          : 'Nobody else is in it, so the server puts it in its archive.'
      } Its notes leave this vault on every one of your devices. ${NOT_KEPT}`,
      confirm: 'Leave',
      onConfirm: () => go(() => `You left “${self.name}”`),
    })
    return
  }

  if (shared.length) {
    const rest = node.count - shared.reduce((n, s) => n + countIn(node, s.path), 0)
    const names = list(shared.map((s) => `“${s.name}”`))
    openConfirm({
      title: `Delete “${node.name}”?`,
      body: `You leave the shared folder${shared.length === 1 ? '' : 's'} ${names}. Any other members keep ${
        shared.length === 1 ? 'it' : 'them'
      }, and the shared notes leave this vault on every one of your devices. ${NOT_KEPT} ${
        rest ? `The other ${notesIn(rest)} in “${node.name}” move${rest === 1 ? 's' : ''} to Deleted.` : 'Nothing else is in this folder.'
      }`,
      confirm: rest ? 'Leave and delete' : 'Leave',
      onConfirm: () => go((n) => (n ? `You left ${names}. ${notesIn(n)} moved to Deleted` : `You left ${names}`)),
    })
    return
  }

  const n = node.count
  const outer = sharedHolding(node.path)
  const msg = outer
    ? `Delete "${node.name}"${n ? ` and its ${notesIn(n)}` : ''} for everyone?\n\nIt is inside the shared folder “${outer.name}”, shared ${sharedWith(outer)}. Only you will find the notes in Deleted.`
    : n
      ? `Move "${node.name}" and its ${notesIn(n)} to Deleted?`
      : `Delete the empty folder "${node.name}"?`
  if (!confirm(msg)) return
  void go(() => (n ? `${notesIn(n)} moved to Deleted` : 'Folder deleted'))
}

function countIn(node: FolderNode, path: string): number {
  if (node.path === path) return node.count
  const next = node.children.find((c) => isWithin(path, c.path))
  return next ? countIn(next, path) : 0
}
