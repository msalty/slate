/**
 * The pictures and files a note uses, when the note goes into a shared folder
 * or comes out of one.
 *
 * They live apart from the note, in the vault's own attachments folder. Left
 * there, every other member would see a gap where the picture was; and a note
 * taken out would lose its pictures the day its owner left the folder. So the
 * note gets a copy of each on the side it is going to. A copy and not a move,
 * because other notes may use the same file.
 */

import { settings } from './settings'
import { attachmentsIn, isWithin, nameWithin, sharedHolding, type SharedFolder } from './shared'
import { decodeLinkPath, joinPath } from './util'
import { addAttachment, getRaw, getText, isAttachment, resolveAttachment, resolveEmbed } from './vault'
import { codeRegions, scanMdLinks, scanWikiLinks, splitSizeFragment } from './markdown'

/** Whether the file is already where notes of `shared`, or of no shared folder, keep theirs. */
const isAtHome = (path: string, shared: SharedFolder | undefined) =>
  shared ? isWithin(path, shared.path) : !sharedHolding(path)

/** Copy one file to `shared`, or out to the vault's own, and say what to call it there. */
async function copyFile(path: string, shared: SharedFolder | undefined): Promise<string | undefined> {
  const f = getRaw(path)
  if (!f?.blob) return undefined
  const from = sharedHolding(path)
  const base = from ? attachmentsIn(from) : settings.value.attachmentFolder
  const home = shared ? attachmentsIn(shared) : settings.value.attachmentFolder
  // `attachments/2026/12/a.webp` keeps its dated folder.
  const tail = base && isWithin(path, base) ? path.slice(base.length + 1) : path.slice(path.lastIndexOf('/') + 1)
  const want = joinPath(home, tail)
  // Moved in and out and in again is one copy, not three.
  const there = getRaw(want)
  const at = there && !there.deleted && there.hash === f.hash ? want : await addAttachment(f.blob, want)
  return shared ? nameWithin(shared, at) : at
}

/** Every file the note at `path` names, as vault paths. */
function filesNamedIn(path: string): Set<string> {
  const text = getText(path) ?? ''
  const regions = codeRegions(text)
  const out = new Set<string>()
  const add = (p: string | undefined) => {
    if (p && isAttachment(p)) out.add(p)
  }
  for (const l of scanWikiLinks(text, regions))
    add(l.embed ? resolveEmbed(l.target, path) : resolveAttachment(l.target, path))
  for (const l of scanMdLinks(text, regions)) {
    const url = l.url.trim()
    if (url && !/^[a-z]+:/i.test(url)) add(resolveEmbed(splitSizeFragment(decodeLinkPath(url))[0], path))
  }
  return out
}

/**
 * Before the note at `from` moves to `to`: copy what it uses to that side.
 * Answers what each file is to be called in the moved note.
 */
export async function copyFilesFor(from: string, to: string): Promise<Map<string, string>> {
  const shared = sharedHolding(to)
  const out = new Map<string, string>()
  for (const path of filesNamedIn(from)) {
    if (isAtHome(path, shared)) continue
    const name = await copyFile(path, shared)
    if (name) out.set(path, name)
  }
  return out
}

/** The name to embed a file of the vault by in the note at `notePath`, copied into its shared folder if need be. */
export async function fileForNote(path: string, notePath: string): Promise<string> {
  const shared = sharedHolding(notePath)
  if (!shared) return path
  if (isWithin(path, shared.path)) return nameWithin(shared, path)
  return (await copyFile(path, shared)) ?? path
}
