/**
 * What Slate asks the server to do about shared folders: see core/shared.ts for
 * what they are.
 *
 * Making one, answering an invitation and saying who is in it take nothing out
 * of anybody's vault here; they are at the end. Leaving one and moving one do.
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

import { isWithin, sharedHolding, sharing, type SharedFolder, type SharedInvite } from './shared'
import { currentAdapter, exclusive, recentFailures, status, sync } from './sync'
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
        await ask(async (at, f, extra) => void (await adapter.act!(at, { id: f.id, root: f.root, ...extra })))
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

/* --------------------------------------- making, inviting, accepting */

async function request(action: string, body: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const { actions, root } = sharing.peek()
  const adapter = currentAdapter()
  if (!actions || !adapter?.act) throw new Error('The server this vault syncs with cannot share folders.')
  if (!navigator.onLine) throw new Error('You’re offline. Sharing needs a connection. Nothing was changed.')
  return adapter.act(`${actions}${action}`, { root, ...body })
}

/** What is under `Shared/` here. The server must not put a folder where notes it has not seen are waiting. */
function underShared(): string[] {
  const out = new Set<string>()
  for (const f of listAll()) {
    const [top, name, ...rest] = f.path.split('/')
    if (!f.deleted && top === 'Shared' && name && rest.length) out.add(name)
  }
  return [...out]
}

/**
 * A folder arrives. Inside the engine's own turn, like leaving one, so that no
 * run is sending notes to the place while the server fills it.
 */
async function arrive(action: string, body: Record<string, unknown>): Promise<string> {
  return exclusive(async (syncNow) => {
    try {
      const { path } = await request(action, { ...body, avoid: underShared() })
      return typeof path === 'string' ? path : ''
    } finally {
      await syncNow()
    }
  })
}

/** Make a shared folder and invite these people. Answers where it is in this vault. */
export const createShared = (name: string, users: readonly string[]): Promise<string> =>
  arrive('create', { name, users })

/** Join a folder this user was invited to. Answers where it is in this vault. */
export const acceptInvite = (i: SharedInvite): Promise<string> => arrive('accept', { id: i.id })

async function tell(action: string, body: Record<string, unknown>): Promise<void> {
  try {
    await request(action, body)
  } finally {
    // The record says who is in it, so read it again.
    await sync()
  }
}

export const declineInvite = (i: SharedInvite): Promise<void> => tell('decline', { id: i.id })
export const inviteTo = (f: SharedFolder, users: readonly string[]): Promise<void> =>
  tell('invite', { id: f.id, users })
export const takeBackInvite = (f: SharedFolder, user: string): Promise<void> => tell('uninvite', { id: f.id, user })
export const removeMember = (f: SharedFolder, user: string): Promise<void> =>
  tell('member-remove', { id: f.id, user })

/** Who could be invited. Nothing when the server keeps the names to itself. */
export async function people(): Promise<string[] | undefined> {
  const r = await request('people')
  return r.listed === true && Array.isArray(r.users) ? r.users.filter((u) => typeof u === 'string') : undefined
}
