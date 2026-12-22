/**
 * Leaving a shared folder, and moving one: see core/shared.ts for what they are.
 *
 * Both are one request to the server, never a file at a time. Deleting the
 * notes would delete them for every member, and moving them would take them out
 * of everybody else's vault. So:
 *
 *  - The server is asked first. Until it says yes nothing here has changed, and
 *    offline nothing is even tried.
 *  - It happens inside the sync engine's own turn, in every window of the vault
 *    (`exclusive`). A run holding a listing from before the change would act on
 *    files that are no longer there.
 *  - A run goes first, so an edit still waiting reaches the other members
 *    instead of being left behind. A *delete* still waiting is refused, not
 *    sent: whoever is leaving must not be deleting anything on the way out.
 *  - While it goes on, nothing in the folder can be deleted or moved here
 *    (`freezeFolder`), so no new delete can be queued.
 *  - A run goes after, which finds the files gone and treats them as any file
 *    deleted elsewhere.
 */

import { isWithin, sharedHolding, type SharedFolder } from './shared'
import { currentAdapter, exclusive, recentFailures, status } from './sync'
import { freezeFolder, listAll, pendingFor, relocate } from './vault'
import { isIgnoredPath } from './ignore'
import { isProvisional } from './provisional'

const names = (folders: readonly SharedFolder[]) => folders.map((f) => `“${f.name}”`).join(', ')

const inside = (folders: readonly SharedFolder[]) =>
  listAll().filter((f) => !isIgnoredPath(f.path) && folders.some((s) => isWithin(f.path, s.path)))

function refuseQueuedDeletes(folders: readonly SharedFolder[]): void {
  if (inside(folders).some((f) => f.deleted && pendingFor(f, 'cloud')))
    throw new Error(
      `Notes you deleted or moved out of ${names(folders)} are still waiting to sync. Sync first, then try again. Nothing was changed.`,
    )
}

type Post = (at: string, f: SharedFolder, extra?: Record<string, unknown>) => Promise<void>

async function withServer(
  folders: readonly SharedFolder[],
  doing: string,
  ask: (post: Post) => Promise<void>,
): Promise<void> {
  const adapter = currentAdapter()
  if (!adapter?.act) throw new Error(`${doing} needs the server this vault syncs with. Nothing was changed.`)
  if (!navigator.onLine)
    throw new Error(`You’re offline. ${doing} needs a connection. Nothing was changed.`)
  refuseQueuedDeletes(folders)

  const thaw = folders.map((f) => freezeFolder(f.path, `“${f.name}” is being left or moved. Try again in a moment.`))
  try {
    await exclusive(async (syncNow) => {
      await syncNow()
      const { phase, lastError } = status.peek()
      if (phase === 'error' && !recentFailures.peek().length)
        throw new Error(`${lastError ?? 'The server could not be reached.'} Nothing was changed.`)
      refuseQueuedDeletes(folders)
      if (inside(folders).some((f) => !f.deleted && pendingFor(f, 'cloud') && !isProvisional(f.path)))
        throw new Error(
          `Some changes in ${names(folders)} haven’t synced yet. Try again once they have. Nothing was changed.`,
        )
      try {
        await ask((at, f, extra) => adapter.act!(at, { id: f.id, root: f.root, ...extra }))
      } finally {
        // Also after a failure: an answer lost on the way may still have been a yes.
        await syncNow()
      }
    })
  } finally {
    for (const t of thaw) t()
  }
}

/** Leave these shared folders. The other members keep them. */
export async function leaveShared(folders: readonly SharedFolder[]): Promise<void> {
  if (!folders.length) return
  const left: SharedFolder[] = []
  await withServer(folders, 'Leaving a shared folder', async (post) => {
    for (const f of folders) {
      try {
        await post(f.leave, f)
      } catch (e) {
        if (!left.length) throw e
        throw new Error(`You left ${names(left)}, but not “${f.name}”: ${(e as Error).message}`)
      }
      left.push(f)
    }
  })
}

/**
 * Move shared folders to other paths in this user's vault, and no one else's.
 * All of them or none.
 *
 * Once the server has moved them, the notes here are re-filed to match, without
 * a word to the server: they keep their history and their sync records, and
 * links to them from this user's own notes follow. Notes in a shared folder are
 * not rewritten, since the other members' paths have not changed.
 */
export async function moveShared(moves: ReadonlyArray<{ folder: SharedFolder; to: string }>): Promise<void> {
  if (!moves.length) return
  await withServer(moves.map((m) => m.folder), 'Moving a shared folder', async (post) => {
    const made: typeof moves[number][] = []
    try {
      for (const m of moves) {
        await post(m.folder.move, m.folder, { path: m.to })
        made.push(m)
      }
    } catch (e) {
      for (const m of made.reverse()) await post(m.folder.move, m.folder, { path: m.folder.path })
      throw e
    }
    const files = new Map<string, string>()
    for (const { folder, to } of moves)
      for (const f of listAll())
        if (!f.deleted && isWithin(f.path, folder.path)) files.set(f.path, `${to}${f.path.slice(folder.path.length)}`)
    // Should this fail, the run that follows still puts the notes right: gone
    // from the old path, new at the new one.
    await relocate(files, { onServer: true, rewrite: (path) => !sharedHolding(path) }).catch((e) =>
      console.warn('[slate] could not re-file a moved shared folder', e),
    )
  })
}
