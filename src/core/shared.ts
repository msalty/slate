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
import { normPath } from './util'
import { getRaw, revision } from './vault'

export interface SharedFolder {
  id: string
  /** What its owner calls it; the folder's name here is this user's own. */
  name: string
  path: string
  owner: string
  /** Everyone in it but this user. */
  others: string[]
  /** The record's own `root`, sent back with every action. */
  root: string
  /** Where to ask the server to leave it, or to move it in this vault. */
  leave: string
  move: string
}

const isText = (v: unknown): v is string => typeof v === 'string'
/** A path on the server the vault is on, and nowhere else. */
const isServerPath = (v: unknown): v is string => isText(v) && /^\/[^/\\]/.test(v)

function parseRecord(text: string): SharedFolder[] {
  let rec: Record<string, unknown>
  try {
    rec = JSON.parse(text)
  } catch {
    return []
  }
  if (rec?.version !== 1 || !Array.isArray(rec.folders)) return []
  const out: SharedFolder[] = []
  for (const f of rec.folders as Array<Record<string, unknown> | null>) {
    if (!f || !isText(f.id) || !isText(f.path)) continue
    if (!isServerPath(f.leave) || !isServerPath(f.rename)) continue
    const path = normPath(f.path)
    if (!path) continue
    const members = Array.isArray(f.members) ? f.members.filter(isText) : []
    out.push({
      id: f.id,
      name: isText(f.name) && f.name ? f.name : path,
      path,
      owner: isText(f.owner) ? f.owner : '',
      others: members.filter((m) => m !== rec.user),
      root: isText(rec.root) ? rec.root : '',
      leave: f.leave,
      move: f.rename,
    })
  }
  return out
}

let read: { hash: string; folders: SharedFolder[] } | undefined
const NONE: SharedFolder[] = []

/**
 * The shared folders the server last told this vault about.
 *
 * Only a record that came from the server this vault syncs with, as it came: a
 * copy that arrived another way (an import, a move from another server) says
 * nothing about where these notes are now.
 */
export const sharedFolders = computed<SharedFolder[]>(() => {
  revision.value
  const f = getRaw(SHARED_RECORD)
  if (!f || f.deleted || !f.text || f.dirty || f.sync.baseHash !== f.hash) return NONE
  if (read?.hash !== f.hash) read = { hash: f.hash, folders: parseRecord(f.text) }
  return read.folders
})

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
