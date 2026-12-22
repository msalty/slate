/**
 * Shared folders: which folders of this vault other people are in too.
 *
 * Only Slate's own container has them (docs/hosting.md). It stores such a
 * folder once, shows it inside each member's vault at a path of their own, and
 * writes `.backstage/shared-folders.json` to say so. Slate reads that record
 * and never writes it: the sync engine takes it from the server and sends
 * nothing back. A vault without one has no shared folders, and everything here
 * then answers "no".
 *
 * Why Slate has to know at all: it deletes and moves a folder file by file, and
 * in a shared folder that would delete every file for everybody. What it does
 * instead is in core/sharedactions.ts.
 */

import { computed } from '@preact/signals'
import { SHARED_RECORD } from './types'
import { dirname, joinPath, normPath } from './util'
import { getRaw, revision } from './vault'

export interface SharedFolder {
  id: string
  /** What its owner calls it; the folder's name here is this user's own. */
  name: string
  path: string
  owner: string
  /** Whether this user owns it, and so says who is in it. */
  mine: boolean
  /** Everyone in it but this user. */
  others: string[]
  /** Who was invited and has not answered. Only the owner is told. */
  invited: string[]
  /** The record's own `root`, sent back with every action. */
  root: string
  /** Where to ask the server to leave it, or to move it in this vault. */
  leave: string
  move: string
}

/** Somebody wants to share a folder with this user. */
export interface SharedInvite {
  id: string
  name: string
  owner: string
}

/** What the server says about sharing in this vault. */
export interface Sharing {
  folders: SharedFolder[]
  invites: SharedInvite[]
  root: string
  /** Where its other actions are. Absent on a server that has none. */
  actions?: string
}

const isText = (v: unknown): v is string => typeof v === 'string'
/** A path on the server the vault is on, and nowhere else. */
const isServerPath = (v: unknown): v is string => isText(v) && /^\/[^/\\]/.test(v)
const texts = (v: unknown): string[] => (Array.isArray(v) ? v.filter(isText) : [])
const rows = (v: unknown) => (Array.isArray(v) ? (v as Array<Record<string, unknown> | null>) : [])

const NONE: Sharing = { folders: [], invites: [], root: '' }

function parseRecord(text: string): Sharing {
  let rec: Record<string, unknown>
  try {
    rec = JSON.parse(text)
  } catch {
    return NONE
  }
  if (rec?.version !== 1 || !Array.isArray(rec.folders)) return NONE
  const root = isText(rec.root) ? rec.root : ''
  const folders: SharedFolder[] = []
  for (const f of rows(rec.folders)) {
    if (!f || !isText(f.id) || !isText(f.path)) continue
    if (!isServerPath(f.leave) || !isServerPath(f.rename)) continue
    const path = normPath(f.path)
    if (!path) continue
    folders.push({
      id: f.id,
      name: isText(f.name) && f.name ? f.name : path,
      path,
      owner: isText(f.owner) ? f.owner : '',
      mine: isText(rec.user) && !!rec.user && f.owner === rec.user,
      others: texts(f.members).filter((m) => m !== rec.user),
      invited: texts(f.invited),
      root,
      leave: f.leave,
      move: f.rename,
    })
  }
  const invites: SharedInvite[] = []
  for (const i of rows(rec.invites))
    if (i && isText(i.id) && isText(i.name) && isText(i.owner)) invites.push({ id: i.id, name: i.name, owner: i.owner })
  return { folders, invites, root, actions: isServerPath(rec.actions) ? rec.actions : undefined }
}

let read: { hash: string; sharing: Sharing } | undefined

/**
 * What the server last told this vault about sharing.
 *
 * Only a record that came from the server this vault syncs with, as it came: a
 * copy that arrived another way (an import, a move from another server) says
 * nothing about where these notes are now.
 */
export const sharing = computed<Sharing>(() => {
  revision.value
  const f = getRaw(SHARED_RECORD)
  if (!f || f.deleted || !f.text || f.dirty || f.sync.baseHash !== f.hash) return NONE
  if (read?.hash !== f.hash) read = { hash: f.hash, sharing: parseRecord(f.text) }
  return read.sharing
})

/** The shared folders the server last told this vault about. */
export const sharedFolders = computed<SharedFolder[]>(() => sharing.value.folders)

/** Whether Shared has anything to show: this server can share, or has shared. */
export const canShare = computed(() => !!sharing.value.actions || sharedFolders.value.length > 0)

/** Whether `path` is `dir` or somewhere inside it. */
export const isWithin = (path: string, dir: string): boolean => path === dir || path.startsWith(`${dir}/`)

/** The shared folder that is exactly this folder. */
export function sharedAt(folder: string): SharedFolder | undefined {
  const p = normPath(folder)
  return sharedFolders.value.find((f) => f.path === p)
}

/** The shared folder this file or folder is in, or is. */
export function sharedHolding(path: string): SharedFolder | undefined {
  const p = normPath(path)
  return sharedFolders.value.find((f) => isWithin(p, f.path))
}

/** The shared folders at or below this folder. */
export function sharedUnder(folder: string): SharedFolder[] {
  const p = normPath(folder)
  return p ? sharedFolders.value.filter((f) => isWithin(f.path, p)) : []
}

/** Who else is in it, for a sentence: "with bob and carol". */
export function sharedWith(f: SharedFolder): string {
  const who = f.others
  if (!who.length) return 'with nobody else yet'
  if (who.length === 1) return `with ${who[0]}`
  return `with ${who.slice(0, -1).join(', ')} and ${who[who.length - 1]}`
}

/** Why nothing in a shared folder is encrypted. */
export function cannotEncryptIn(f: SharedFolder): string {
  return `This note is in the shared folder “${f.name}”. The other members couldn’t open it if it were encrypted.`
}

/* ----------------------------------------------------- files in a shared folder */

/**
 * Where the files used by a shared folder's notes are kept: inside it, or the
 * other members would not have them.
 *
 * A note there names them by their path in the *shared folder*, not in the
 * vault (`attachments/2026/12/a.webp`), since every member has the folder at a
 * path of their own. `candidatesFor` is how such a name is read.
 */
export const attachmentsIn = (f: SharedFolder): string => `${f.path}/attachments`

/** How a note in `f` names the file at `path`, which is in `f` too. */
export const nameWithin = (f: SharedFolder, path: string): string => path.slice(f.path.length + 1)

/** What a file named `ref` in the note at `notePath` may be, best first. */
export function candidatesFor(ref: string, notePath: string): string[] {
  const plain = [normPath(ref), joinPath(dirname(notePath), ref)]
  const f = sharedHolding(notePath)
  return f ? [joinPath(f.path, ref), plain[1], plain[0]] : plain
}
