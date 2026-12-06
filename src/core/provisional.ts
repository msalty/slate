/**
 * New notes that nobody has written in yet.
 *
 * *New note* makes a file, because everything in the app — the list, the
 * editor, links, rename, history, a pop-out window — is about files, and a note
 * that was only a promise of one would need each of them to learn about it. But
 * a note you open, look at and leave without typing a word was a change of
 * mind, not a note, and the vault should not keep an empty Untitled for every
 * one of those. So a note made to be written in is held here as *provisional*
 * until it is left: still exactly as it was made, it goes, silently and not to
 * Deleted; anything in it at all — a word, a ticked box, a rename — and it is a
 * note like any other.
 *
 * "As it was made" rather than "empty", because a new note is often not: a
 * template, the tags of the Tag Folder it was made in, the heading a link asked
 * for. Untouched is the test, and it is a byte-for-byte one, by hash.
 *
 * While it is provisional it also stays off the server. A sync that came round
 * in the half minute somebody spent deciding what to write would otherwise put
 * an empty Untitled on every other device, only to take it away again.
 *
 * The list is kept in the vault's own database as well as here, because the
 * commonest way to leave a new note on a phone is not to tap Back but to switch
 * apps and have the system close this one. Whatever is still on the list at the
 * next start was never come back to, and goes then (`sweepProvisional`).
 */

import { getMeta, setMeta } from './db'
import { discardUntouched, getRaw, onPathMoved } from './vault'

const KEY = 'provisionalNotes'

/** Path → the hash it was made with. */
const held = new Map<string, string>()

/**
 * The stored list, written one change at a time. Read-modify-write, not this
 * window's map written out whole: a pop-out window holds notes of its own, and
 * either window saving its whole map would wipe out the other's.
 */
let queue: Promise<unknown> = Promise.resolve()
function store(change: (list: Record<string, string>) => void): Promise<void> {
  const next = queue.then(async () => {
    const list = (await getMeta<Record<string, string>>(KEY)) ?? {}
    change(list)
    await setMeta(KEY, list)
  })
  queue = next.catch((e) => console.warn('[slate] could not record a new note', e))
  return next.catch(() => undefined)
}

/** Hold a note that has just been made to be written in. */
export function holdProvisional(path: string): void {
  const f = getRaw(path)
  if (!f || f.deleted || f.kind !== 'note') return
  held.set(path, f.hash)
  void store((list) => {
    list[path] = f.hash
  })
}

function release(path: string): void {
  if (!held.delete(path)) return
  void store((list) => {
    delete list[path]
  })
}

/**
 * Whether a note is new and still untouched. What sync asks before sending a
 * file up for the first time.
 */
export function isProvisional(path: string): boolean {
  const hash = held.get(path)
  if (hash === undefined) return false
  const f = getRaw(path)
  return !!f && !f.deleted && f.hash === hash
}

/**
 * The note has been left. If nothing was written in it, it goes. Resolves to
 * whether it did.
 *
 * The caller's job is to have saved whatever was typed first — the editor
 * flushes its buffer and only then calls this — since what is compared is what
 * the vault holds.
 */
export async function settleProvisional(path: string): Promise<boolean> {
  const hash = held.get(path)
  if (hash === undefined) return false
  release(path)
  return discardUntouched(path, hash)
}

/**
 * At start-up, before anything is on screen: the new notes the last session
 * never came back to. Each goes only if it is still untouched — another device
 * may have written in it since, through sync.
 *
 * The main window only. A pop-out opening would otherwise take away the note
 * the window it came from is in the middle of making.
 */
export async function sweepProvisional(): Promise<number> {
  const list = (await getMeta<Record<string, string>>(KEY)) ?? {}
  let gone = 0
  for (const [path, hash] of Object.entries(list)) {
    if (held.has(path)) continue
    if (await discardUntouched(path, hash)) gone++
  }
  await store((stored) => {
    for (const path of Object.keys(list)) if (!held.has(path)) delete stored[path]
  })
  return gone
}

/*
 * Renamed or moved, it was given a name or a place — that is not a note nobody
 * wanted. And one moved to Deleted has gone already, the ordinary way.
 */
onPathMoved((from) => release(from))
