/**
 * The vault: the single in-memory source of truth for the UI, backed by
 * IndexedDB, reconciled against a remote by the sync engine.
 *
 * Every mutation here follows the same order:
 *   1. persist to IndexedDB (survives a crash or a closed tab)
 *   2. adopt it in memory and mark it dirty (the sync engine pushes it later)
 *   3. reindex and bump the revision, which redraws the UI
 *
 * Durable first, and only then believed. The other way round is a fraction of a
 * millisecond faster to the screen and turns a refused write — a full quota is
 * the realistic one — into an edit that looks saved, is not, and cannot be
 * retried because memory already claims to hold it. See `writeFile`.
 *
 * Nothing waits on the network. That is the whole performance story: typing a
 * note is a memory write plus an IndexedDB put, and sync happens later.
 */

import { signal, computed } from '@preact/signals'
import { isIgnoredPath } from './ignore'
import { candidatesFor, cannotEncryptIn, isWithin, nameWithin, sharedHolding } from './shared'
import { LEGACY_BACKSTAGE, isLegacyBackstage, legacyFor } from './legacy'
import {
  BACKSTAGE,
  SHARED_RECORD,
  TRASH,
  type NoteIndexEntry,
  type SyncMeta,
  type SyncSlot,
  type TaskItem,
  type VaultFile,
} from './types'
import {
  allFiles,
  deleteFileRow as dbDeleteFileRow,
  deleteVersions,
  getFile,
  getFiles,
  putFile as dbPutFile,
  putFiles as dbPutFiles,
  pushVersion,
  renameVersions,
} from './db'
import {
  calendarDateFor,
  eventFor,
  codeRegions,
  excerptOf,
  externalSource,
  isWriteProtected,
  isTaskLine,
  noteLevelTags,
  parseFrontmatter,
  resolveTarget,
  scanMdLinks,
  scanTags,
  scanTasks,
  tasksHidden,
  scanWikiLinks,
  splitSizeFragment,
  SECRET_MARK,
  stripInline,
  withDue,
} from './markdown'
import type { WikiLink } from './markdown'
import { formatWikiLink } from './wikilink'
import { noteScope, noteScopeRule, quoteRule } from './ask'
import { nameAfterCollision } from './eventname'
import { removeProperty } from './properties'
import {
  loadDeviceRecords,
  localDeviceName,
  pendingDeviceRecord,
  writerFor,
} from './devices'
import {
  connectVault,
  failureFor,
  forget as forgetPlain,
  hasInlineSecrets,
  isSealed,
  isSealedText,
  lockedError,
  openInline,
  openNow,
  pendingInline,
  plainFor,
  remember as rememberPlain,
  requestOpen,
  sealSecret,
  sealText,
  type SecretRange,
  searchView,
  vaultKeys,
  viewOf,
} from './sealed'
import { EncryptionError } from './crypto/errors'
import { encryptNote, findEncryptedBody, findInlineTokens } from './crypto/note'
import {
  buildSearchIndexSlice,
  dropNote as dropFromSearchIndex,
  indexNote as addToSearchIndex,
  resetSearchIndex,
  searchCandidates,
  searchIndexBuilding,
  searchIndexReady,
  startSearchIndex,
} from './searchindex'
import {
  addDays,
  basename,
  decodeLinkPath,
  dirname,
  encodeLinkPath,
  extname,
  hashBlob,
  hashText,
  isNotePath,
  joinPath,
  mimeForPath,
  normPath,
  numberedFile,
  numberedSegment,
  safeSegment,
  startOfDay,
  titleFromPath,
  utf8Length,
} from './util'

/* ------------------------------------------------------------------- state */

/** path -> file. The authoritative in-memory copy. */
const files = new Map<string, VaultFile>()

/** Bumped on every structural change so computed signals recalculate. */
export const revision = signal(0)
export const ready = signal(false)

const indexMap = new Map<string, NoteIndexEntry>()

function bump() {
  clearTimeout(bumpTimer)
  bumpTimer = undefined
  revision.value = revision.value + 1
}

/**
 * How long newly arrived files may wait to be drawn together.
 *
 * Every bump recomputes each list, count and link map over the whole vault. One
 * per downloaded file made a first sync quadratic: at fifteen hundred notes most
 * of the time went on redrawing a list nobody could have read.
 */
const ARRIVALS_WAIT_MS = 500
let bumpTimer: ReturnType<typeof setTimeout> | undefined

/** Bump shortly, once for everything that arrives until then. */
function bumpSoon() {
  bumpTimer ??= setTimeout(bump, ARRIVALS_WAIT_MS)
}

/**
 * Bring the derived signals up to date now, if files that arrived are waiting.
 *
 * For code about to *act* on one of them: "is there a daily note yet?" answered
 * from a list half a second old makes a second one. Never from inside a
 * computed, which may not write a signal.
 */
export function settleVault(): void {
  if (bumpTimer !== undefined) bump()
}

/*
 * Encrypted notes decrypted in the background are indexed again from what they
 * say, the way a note pulled in by sync would be. See core/sealed.ts.
 */
connectVault(
  (path) => files.get(path),
  (paths) => {
    for (const p of paths) reindex(p)
    bump()
  },
)

/*
 * How many files are waiting to be pushed, kept as a running total.
 *
 * The sync engine asks for this on every progress tick — several hundred times
 * in a run over a large vault — and answering by copying the whole file map and
 * filtering it turned the status line into a measurable share of the run. It is
 * one number and it only ever changes when a file does, so it is counted where
 * that happens instead.
 *
 * Which is why every write to `files` goes through the two helpers below rather
 * than touching the map: a `files.set` that skipped them would leave the count
 * quietly wrong, and a wrong count is a "0 pending" beside unsaved work.
 */
let dirtyFiles = 0
/** The same running total for the connected folder. See `pendingFor`. */
let folderPendingFiles = 0

/**
 * Whether a path counts towards "pending" at all.
 *
 * Not one the sync engine skips (core/ignore.ts): an Office lock file that
 * found its way into the vault is never going anywhere, and counting it would
 * leave "1 pending" in the status bar for good.
 */
const counted = (path: string) => !isIgnoredPath(path) && path !== SHARED_RECORD

/**
 * Hold a note's text once, not once more per target it has synced with.
 *
 * `baseText` is what a target last agreed to, and on a settled note that is the
 * note. Read back from the database they are equal strings in separate memory,
 * which was half of what a large vault took. Assigning one to the other changes
 * nothing about the record; it lets the copy go.
 */
function shareText(f: VaultFile): void {
  for (const m of [f.sync, f.folder]) if (m?.baseText !== undefined && m.baseText === f.text) m.baseText = f.text
}

function setFile(path: string, f: VaultFile): void {
  mustHold(path)
  shareText(f)
  const prev = files.get(path)
  if (counted(path)) {
    if (prev && pendingFor(prev, 'cloud')) dirtyFiles--
    if (prev && pendingFor(prev, 'folder')) folderPendingFiles--
    if (pendingFor(f, 'cloud')) dirtyFiles++
    if (pendingFor(f, 'folder')) folderPendingFiles++
  }
  files.set(path, f)
  // A file gone from a path takes its identity with it; see `noteId`.
  if (f.deleted) dropId(path)
}

function dropFile(path: string): void {
  mustHold(path)
  const prev = files.get(path)
  if (counted(path)) {
    if (prev && pendingFor(prev, 'cloud')) dirtyFiles--
    if (prev && pendingFor(prev, 'folder')) folderPendingFiles--
  }
  files.delete(path)
  dropId(path)
}

/** Files with local content the remote has not confirmed. Drives the status pill. */
export function dirtyCount(): number {
  return dirtyFiles
}

/* --------------------------------------------------------- sync bookkeeping */

/** What the given target last agreed with about this file. */
export function metaFor(f: VaultFile, slot: SyncSlot): SyncMeta {
  return (slot === 'folder' ? f.folder : f.sync) ?? {}
}

/**
 * Is there anything for this target to do about this file?
 *
 * The folder slot derives it, which is correct by construction: "pending"
 * means the bytes here are not the bytes that target last confirmed, and
 * comparing the two hashes *is* that sentence.
 *
 * The cloud slot keeps a stored flag, because it has always had one — and that
 * flag alone used to be the whole answer. A row whose flag was wrong (written
 * by an older build, or by a window that had not yet heard about an edit made
 * in another) then held content the server had never seen while every part of
 * the app agreed there was nothing to send: the status bar at zero, every run
 * passing over it, and nothing that would ever look again. So the hashes are
 * asked here too. The flag still counts — a fresh write that the cloud has
 * already been told about is pending by it alone — but a live file whose bytes
 * are not the ones the cloud last confirmed is pending whatever the flag says.
 *
 * A tombstone has no bytes to compare, so for one the flag is still the answer.
 *
 * A tombstone is the one case where content cannot answer, since a deleted file
 * has no bytes to compare. There, what is owed is the deletion itself, and it is
 * owed to any target that has ever seen the file: an empty record means the
 * folder never held it, so there is nothing there to remove.
 */
export function pendingFor(f: VaultFile, slot: SyncSlot): boolean {
  if (slot === 'cloud') return f.dirty || (!f.deleted && f.hash !== f.sync?.baseHash)
  const m = f.folder
  if (f.deleted) return !!m && (m.baseHash !== undefined || m.remoteRev !== undefined)
  return f.hash !== m?.baseHash
}

/** Files the connected folder has not confirmed. The folder's own status pill. */
export function folderPendingCount(): number {
  return folderPendingFiles
}

/**
 * Forget everything a folder ever told us, without touching the files.
 *
 * Run on disconnect. What is dropped is only this device's memory of what the
 * folder held — the folder itself is left exactly as it is, which is the whole
 * promise of disconnecting, and the vault keeps every note. Reconnecting then
 * starts from nothing rather than from a record of a directory that may since
 * have been moved, restored from a backup, or replaced by a different one.
 *
 * A tombstone whose only remaining business was with the folder has none left,
 * so it goes too — otherwise a note deleted while a folder was attached would
 * sit in the database forever waiting for a folder that is never coming back.
 */
export async function clearCloudMeta(
  /** Files whose record the new store has just confirmed, and which keep it. */
  keep: (f: VaultFile) => boolean = () => false,
): Promise<number> {
  /*
   * The cloud's half of what `clearFolderMeta` below does for a folder, run
   * when the backend this vault syncs with is a different store from the one
   * these records were made against — a new server, a different folder on the
   * same one. See `adoptTarget` in core/engine.ts.
   *
   * Read against the new store those records are wrong in the most dangerous
   * way. A file the new server lacks read as one some device had deleted, so
   * switching to an empty server deleted the notes; a copy of the old server
   * taken before the last edit read as a newer version from somewhere else,
   * so the edit was quietly replaced by the older text.
   *
   * With no record, every file is new to the store. One only here is sent;
   * one only there is fetched; one on both sides is compared — the same bytes
   * settle, and different ones keep both, as a conflict copy, since nothing
   * can say which is newer. Nothing is deleted on the strength of an absence.
   *
   * A tombstone keeps its claim on the cloud, so a file deleted here and still
   * on the new server comes back rather than being removed from a store that
   * may hold a version nobody here has seen: an edit beats a delete.
   */
  const paths = [...files.values()]
    .filter((f) => (Object.keys(f.sync ?? {}).length > 0 || !f.dirty) && !keep(f))
    .map((f) => f.path)
    .sort()
  if (!paths.length) return 0
  await withPathLocks(paths, async () => {
    const next: VaultFile[] = []
    for (const path of paths) {
      const f = files.get(path)
      if (!f) continue
      // A tombstone the cloud had already honoured is only being kept for the
      // folder; the new store never held it, so it owes the cloud nothing.
      if (f.deleted && !f.dirty) next.push({ ...f, sync: {} })
      else next.push({ ...f, dirty: true, sync: {} })
    }
    // Durable before adopted, for the reason spelled out over `writeFile`.
    await putFiles(next)
    for (const f of next) setFile(f.path, f)
  })
  bump()
  return paths.length
}

export async function clearFolderMeta(): Promise<void> {
  const doomed: string[] = []
  const paths = [...files.values()].filter((f) => f.folder !== undefined).map((f) => f.path)
  for (const path of paths) {
    // Each from the file as it is under its lock, so no edit in between is undone.
    await withPathLock(path, async () => {
      const f = files.get(path)
      if (!f || f.folder === undefined) return
      if (f.deleted && !f.dirty) return void doomed.push(path)
      // Durable before adopted, for the reason spelled out over `writeFile`: a
      // forgetting that only happened in memory is a folder this device still
      // believes it agreed with after the next reload — and if the next folder
      // connected is a different one, believing that is how it would skip files.
      const next = { ...f, folder: undefined }
      await putFile(next)
      setFile(path, next)
    })
  }
  for (const p of doomed) await forget(p, 'folder')
  if (paths.length) bump()
}

/* ------------------------------------------------------------ other windows */

/**
 * Told which paths were just written, when anything is listening.
 *
 * A second tab of the app — or a note popped out into a window of its own — is
 * a *second copy of this module*, in a second JS context, over the same
 * IndexedDB. Each window's `files` map is its own, so without a word between
 * them the two drift: one window's list, search index and — worse — its sync
 * engine would go on working from the copy it was holding when the other
 * window started typing.
 *
 * `ui/popout.ts` installs a listener that broadcasts these paths to the other
 * windows, and `adoptFromStorage` below is the far end of it. It is installed
 * wherever the app boots; a window with nobody to talk to pays for one
 * BroadcastChannel and nothing else.
 */
let onWrite: ((paths: string[]) => void) | undefined

export function onVaultWrite(fn: (paths: string[]) => void): void {
  onWrite = fn
}

/**
 * Told when a file moves, for the same windows. A move reaches them as a new
 * file and a deleted one, and the note's identity (`noteId`) cannot be read off
 * either: it has to be told, before the deleted one is adopted.
 */
let onMove: ((from: string, to: string) => void) | undefined

export function onVaultMove(fn: (from: string, to: string) => void): void {
  onMove = fn
}

/** Another window moved a file: its identity here goes with it. */
export function adoptMove(from: string, to: string): void {
  carryId(from, to)
}

/*
 * The three durable writes, wrapped so every mutation below announces itself
 * without having to remember to. They shadow the imports of the same name, so
 * the call sites read exactly as they did before.
 */

async function putFile(f: VaultFile): Promise<void> {
  await dbPutFile(f)
  onWrite?.([f.path])
}

async function putFiles(list: VaultFile[]): Promise<void> {
  await dbPutFiles(list)
  onWrite?.(list.map((f) => f.path))
}

async function deleteFileRow(path: string): Promise<void> {
  await dbDeleteFileRow(path)
  onWrite?.([path])
}

/**
 * Take IndexedDB's current rows for these paths as this window's copy of them.
 *
 * The other end of the hook above: another window has written, and this one is
 * told which paths so it can refresh exactly those rather than reloading the
 * whole vault on every keystroke someone types next door. Nothing is written
 * back and no version is recorded — the window that made the edit did both —
 * which is also what stops two windows from echoing each other forever.
 *
 * A note open in the editor here picks the change up through the same rebase
 * the sync engine's pulls go through: `revision` moves, and the editor folds
 * the new text into whatever is in the buffer.
 */
export function adoptFromStorage(paths: readonly string[]): Promise<void> {
  if (!paths.length) return Promise.resolve()
  if (!queuedPaths) queuedPaths = new Set()
  for (const p of paths) queuedPaths.add(p)
  if (!queuedRun) {
    queuedRun = Promise.resolve().then(() => {
      // Claimed before the read starts, so anything announced *during* it opens
      // the next batch rather than joining one that has already been taken.
      const batch = [...queuedPaths!]
      queuedPaths = undefined
      queuedRun = undefined
      return adoptBatch(batch)
    })
  }
  return queuedRun
}

/**
 * Another window's writes, noted now and read later.
 *
 * For a window in the background. Reading them as they are announced opens a
 * transaction on the shared database for every batch the other window writes,
 * and a background tab that the system freezes halfway through one holds it
 * until it is next woken — on Android about a minute later — while every write
 * the window on screen makes waits behind it. That is how a vault the iPhone
 * pulled in seconds still crawled with the sync in the right window.
 *
 * So they are only remembered, and read in one pass by `adoptDeferred`: when
 * the window comes back on screen, and before any run of its own sync engine,
 * which must never reconcile from a copy older than the database.
 */
let deferredPaths = new Set<string>()

export function deferAdoption(paths: readonly string[]): void {
  for (const p of paths) deferredPaths.add(p)
}

/** Read whatever `deferAdoption` set aside, and wait for any read already under way. */
export function adoptDeferred(): Promise<void> {
  if (deferredPaths.size) {
    const paths = [...deferredPaths]
    deferredPaths = new Set()
    return adoptFromStorage(paths)
  }
  return queuedRun ?? Promise.resolve()
}

/**
 * A burst of announcements is one read.
 *
 * A sync that installs three hundred files broadcasts them as they land, and
 * the far end used to answer each announcement on its own. Held to the end of
 * the tick they collapse into a single pass over a single transaction, which is
 * the difference between one redraw and a few hundred.
 */
let queuedPaths: Set<string> | undefined
let queuedRun: Promise<void> | undefined

async function adoptBatch(paths: string[]): Promise<void> {
  /*
   * Read and adopted holding every path's lock. Read first, a save made here
   * between the read and the adopting was replaced on screen by the row from
   * before it; the save was durable, but the editor and the sync engine were
   * then working from the old text. Anything written elsewhere after this read
   * announces itself again.
   */
  const sorted = [...new Set(paths)].sort()
  const changed = await withPathLocks(sorted, () => adoptRows(sorted))
  if (changed) bump()
}

async function adoptRows(paths: string[]): Promise<boolean> {
  // One transaction for the lot. Per-path reads were the whole cost here: a
  // round trip to IndexedDB is mostly the trip.
  const rows = await getFiles(paths)
  let changed = false
  for (const path of paths) {
    const row = rows.get(path)
    const held = files.get(path)
    if (!row) {
      if (!held) continue
      dropFile(path)
      dropEntry(path)
      dropFromSearchIndex(path)
      releaseUrl(path)
      changed = true
      continue
    }
    // Sync bookkeeping (dirty, base hash) is taken either way; only a change to
    // what is *in* the file is worth reindexing and redrawing for.
    const same =
      !!held &&
      held.hash === row.hash &&
      held.mtime === row.mtime &&
      !!held.deleted === !!row.deleted
    setFile(path, row)
    if (same) continue
    reindex(path)
    changed = true
  }
  return changed
}

/**
 * True for anything in the vault's own folder — hidden from every UI surface.
 * Slate's files still at the folder's old address count too, until they are
 * moved (core/legacy.ts).
 */
export function isHidden(path: string): boolean {
  return path === BACKSTAGE || path.startsWith(`${BACKSTAGE}/`) || isLegacyBackstage(path)
}

/**
 * The folder templates are read from. Defined here rather than in
 * templates.ts, which imports this module: the roll-ups below need to know a
 * template when they see one, and a path predicate is all that takes.
 */
export const TEMPLATES_FOLDER = 'Templates'

export function isTemplatePath(path: string): boolean {
  return path === TEMPLATES_FOLDER || path.startsWith(`${TEMPLATES_FOLDER}/`)
}

/** Whether a program outside Slate owns this note. See `NoteIndexEntry.source`. */
export function isExternal(entry: Pick<NoteIndexEntry, 'source'>): boolean {
  return entry.source !== undefined
}

/**
 * Whether a note is your own material — neither a template nor an import.
 *
 * The one predicate `contentNotes` is, exported for the places that filter a
 * list of their own the same way: a search ranked over every note and then
 * narrowed by a rule has to narrow it to what the rule alone would have found.
 */
export function isContent(entry: Pick<NoteIndexEntry, 'path' | 'source'>): boolean {
  return !isTemplatePath(entry.path) && !isExternal(entry)
}

/* ------------------------------------------------------------------- index */

/**
 * Other names a note answers to. Read the same way tags are — a bare string is
 * one alias, a list is several — because frontmatter somebody typed by hand is
 * written both ways and neither is wrong.
 */
function aliasesIn(value: unknown): string[] {
  const aliases: string[] = []
  if (Array.isArray(value)) {
    for (const a of value) {
      const s = String(a).trim()
      if (s) aliases.push(s)
    }
  } else if (typeof value === 'string' && value.trim()) {
    aliases.push(value.trim())
  }
  return aliases
}

/** Who owns a note and under what key: both or neither, as `externalSource` decides. */
function owner(
  data: Parameters<typeof externalSource>[0],
): Pick<NoteIndexEntry, 'source' | 'uid'> {
  const source = externalSource(data)
  return source === undefined ? {} : { source, uid: String(data.uid).trim() }
}

function buildEntry(f: VaultFile): NoteIndexEntry | undefined {
  if (f.kind !== 'note' || f.deleted) return undefined
  /*
   * An encrypted note is indexed from its view: what its body says while that
   * is known, and its front matter alone otherwise (docs/encryption.md §5.1).
   */
  const sealed = isSealed(f)
  const text = sealed ? viewOf(f) : (f.text ?? '')
  const fm = parseFrontmatter(text)
  const tags = new Set(scanTags(text))
  const fmTags = fm.data.tags
  if (Array.isArray(fmTags)) for (const t of fmTags) tags.add(String(t).replace(/^#/, ''))
  else if (typeof fmTags === 'string' && fmTags) tags.add(fmTags.replace(/^#/, ''))

  const aliases = aliasesIn(fm.data.aliases)

  const links: string[] = []
  const embeds: string[] = []
  for (const l of scanWikiLinks(text)) {
    /*
     * `[[#Costs]]` points into the note it is written in, so it is not a link
     * *between* notes and has no business in this index: it would be a
     * backlink from a note to itself, an unresolved link with no name, and an
     * empty row in the Unlinked list. One guard rather than three, because the
     * index is the one place all three read from.
     */
    if (!l.target) continue
    if (l.embed) embeds.push(l.target)
    else links.push(l.target)
  }
  for (const l of scanMdLinks(text)) {
    if (!l.embed) continue
    const [clean] = splitSizeFragment(l.url)
    if (!/^[a-z]+:/i.test(clean)) embeds.push(decodeLinkPath(clean))
  }

  const title = titleFromPath(f.path)
  const folder = dirname(f.path)
  const event = eventFor(fm.data)
  const raw = scanTasks(text)
  /*
   * What the note says about itself, which every task on it inherits.
   *
   * Read once here rather than once per roll-up, which is the whole point of
   * parsing tasks at index time: this used to be a second full pass over every
   * note's text on every recompute, next to the task scan itself.
   */
  const inherited = raw.length ? noteLevelTags(text) : []

  return {
    path: f.path,
    title,
    folder,
    excerpt: excerptOf(text, fm.bodyStart, fm.data),
    mtime: f.mtime,
    ctime: f.ctime,
    /*
     * An event is filed on the day it happens, whatever its name or when the
     * file was made. `calendarDateFor` reads the name and the `date:` key and
     * falls back to the file's own age, which is right for an ordinary note and
     * wrong for a meeting: one written up on Saturday about Thursday belongs to
     * Thursday, and its `start:` is the only thing that knows that.
     *
     * Taken off the parsed event rather than off the text, so the day the
     * calendar marks is the same day the agenda lists it under — including for
     * a zoned event, where the wall clock in its own zone and the day it lands
     * on here are not always the same date.
     */
    calendarDate: event ? startOfDay(event.start) : calendarDateFor(f.path, fm.data, f.ctime),
    tags: [...tags],
    links,
    embeds,
    pinned: fm.data.pinned === true,
    event,
    aliases,
    ...owner(fm.data),
    hasTasks: raw.length > 0,
    ...(tasksHidden(fm.data) ? { hideTasks: true } : {}),
    ...(sealed ? { encrypted: plainFor(f) === undefined ? ('sealed' as const) : ('open' as const) } : {}),
    tasks: raw.map((t) => ({
      id: `${f.path}:${t.line}`,
      path: f.path,
      noteTitle: title,
      folder,
      line: t.line,
      text: stripInline(t.text),
      done: t.done,
      due: t.due,
      tags: [...new Set([...t.tags, ...inherited])],
      ownTags: t.tags,
    })),
    // Counted from the text rather than taken from `f.size`, which for a note is its length in characters.
    size: utf8Length(f.text ?? ''),
  }
}

/**
 * Every name a visible note answers to, and the notes that do.
 *
 * What `titleIndex` is derived from, kept as each note changes instead of
 * worked out over all of them, so that `planChange` can tell that a name is
 * nobody else's without asking the index — which on the path of every pulled
 * file meant rebuilding it for every pulled file.
 */
const holders = new Map<string, Set<string>>()

function setEntry(e: NoteIndexEntry): void {
  dropEntry(e.path)
  indexMap.set(e.path, e)
  if (isHidden(e.path)) return
  for (const k of namesOf(e.path, e.aliases)) {
    const at = holders.get(k)
    if (at) at.add(e.path)
    else holders.set(k, new Set([e.path]))
  }
}

function dropEntry(path: string): void {
  const e = indexMap.get(path)
  if (!e) return
  indexMap.delete(path)
  for (const k of namesOf(path, e.aliases)) {
    const at = holders.get(k)
    if (at?.delete(path) && !at.size) holders.delete(k)
  }
}

/** Whether any note but the one at `path` answers to one of these names. */
function heldElsewhere(names: Iterable<string>, path: string): boolean {
  for (const k of names) for (const p of holders.get(k) ?? []) if (p !== path) return true
  return false
}

function reindex(path: string) {
  const f = files.get(path)
  const e = f ? buildEntry(f) : undefined
  if (e && needsOpening(e, f!)) requestOpen(path)
  if (e) {
    setEntry(e)
    // The search index follows the note index exactly, so that every path one
    // of them knows about is one the other can answer for. It only does the
    // work once something has actually searched; see core/searchindex.ts.
    addToSearchIndex(path, searchableText(e, f))
  } else {
    dropEntry(path)
    dropFromSearchIndex(path)
  }
}

function reindexAll() {
  indexMap.clear()
  holders.clear()
  for (const f of files.values()) {
    const e = buildEntry(f)
    if (e) setEntry(e)
    if (e && needsOpening(e, f)) requestOpen(f.path)
  }
  // A whole vault arriving at once is cheaper to index again from nothing than
  // to fold in a note at a time — and cheapest of all not to, until asked.
  resetSearchIndex()
}

/**
 * Whether a note has something to decrypt: its body, or an inline secret
 * (docs/encryption.md §5.1). Only acted on while unlocked.
 */
function needsOpening(e: NoteIndexEntry, f: VaultFile): boolean {
  if (e.encrypted === 'sealed') return !failureFor(f)
  return pendingInline(viewOf(f))
}

/**
 * What a note is searched over: its title and its text, with any inline
 * secret that has been decrypted in place of its token.
 *
 * The title is not in the file — it is the name of the file — and searching
 * finds notes by it, so it has to be indexed alongside the body it isn't in.
 */
function searchableText(entry: NoteIndexEntry, f: VaultFile | undefined): string {
  return `${entry.title}\n${f ? searchView(f).text : ''}`
}

/**
 * The vault a linear scan stops being free on.
 *
 * Under this, reading every note is a millisecond or two and an index is worse
 * than nothing: it would cost a fresh build of CPU at every cold start, and
 * memory for the whole session, to save time that was never being spent. Two
 * gates because either can be the expensive one — a thousand ordinary notes,
 * or a few hundred very long ones.
 */
const INDEX_FROM_NOTES = 1000
const INDEX_FROM_BYTES = 4_000_000

/**
 * Both overridable, the same way `db.ts` takes its database name from a
 * global: a browser test cannot conjure a thousand notes to prove the index
 * works in a browser, and asserting it against a vault too small to have one
 * is asserting nothing.
 */
const indexFrom = () => {
  const g = globalThis as { __SLATE_INDEX_FROM__?: { notes?: number; bytes?: number } }
  return {
    notes: g.__SLATE_INDEX_FROM__?.notes ?? INDEX_FROM_NOTES,
    bytes: g.__SLATE_INDEX_FROM__?.bytes ?? INDEX_FROM_BYTES,
  }
}

/** Big enough that reading every note on every keystroke is worth avoiding. */
function worthIndexing(): boolean {
  const min = indexFrom()
  if (indexMap.size >= min.notes) return true
  let bytes = 0
  for (const e of indexMap.values()) {
    bytes += e.size
    if (bytes >= min.bytes) return true
  }
  return false
}

/**
 * Start building the search index, in the time the app is not using.
 *
 * Called after boot and again by every search, and a no-op once one of them has
 * done it — or for a vault small enough not to want it at all, which is most
 * of them. Nothing waits for the result: until it is ready, searching reads
 * every note exactly as it always did, which is why this can afford to take its
 * time. `immediate` builds it here and now, for tests.
 */
export function warmSearchIndex(immediate = false): void {
  if (searchIndexReady() || searchIndexBuilding()) return
  if (!immediate && !worthIndexing()) return
  const snapshot = new Map<string, string>()
  for (const e of indexMap.values()) snapshot.set(e.path, searchableText(e, files.get(e.path)))
  startSearchIndex(snapshot)
  if (immediate) {
    while (!buildSearchIndexSlice(Number.POSITIVE_INFINITY));
    return
  }
  const step = () => {
    if (!buildSearchIndexSlice()) soon(step)
  }
  soon(step)
}

/** The next moment nobody is waiting on, or failing that the next tick. */
function soon(fn: () => void): void {
  const idle = (globalThis as { requestIdleCallback?: (cb: () => void, o?: object) => void })
    .requestIdleCallback
  if (idle) idle(() => fn(), { timeout: 1000 })
  else setTimeout(fn, 0)
}

/* --------------------------------------------------------- derived signals */

/** Every visible note, newest first. Backstage is excluded. */
export const notes = computed<NoteIndexEntry[]>(() => {
  revision.value
  const out: NoteIndexEntry[] = []
  for (const e of indexMap.values()) if (!isHidden(e.path)) out.push(e)
  return out.sort((a, b) => b.mtime - a.mtime)
})

/**
 * Every note that stands for itself — `notes` without the templates.
 *
 * A template is boilerplate for a note that does not exist yet, so counting it
 * as one makes the app answer questions about your work with data from a form:
 * a `- [ ]` waiting to be filled in becomes a task you owe somebody, a `#work`
 * describing future notes inflates the tag it is written in, and a Tag Folder
 * of everything tagged `#work` contains the template that says so. A `start:`
 * in one would put a meeting that is not happening on the agenda.
 *
 * Things that look at one named thing keep using `notes` — searching for
 * `#meeting` and not finding the template that defines it would be worse than
 * finding it, browsing `Templates/` has to show them, wikilink autocomplete may
 * legitimately target one, and the orphan scan and rename repointing MUST see
 * them or an image only a template uses is reported unused and a template's
 * links break on a rename.
 *
 * The same array comes back when there are no templates, so a vault that never
 * made the folder pays nothing and every downstream memo keeps its identity.
 */
export const linkableNotes = computed<NoteIndexEntry[]>(() => {
  const all = notes.value
  const out = all.filter((e) => !isTemplatePath(e.path))
  return out.length === all.length ? all : out
})

/**
 * The notes that are *your own material*.
 *
 * Every roll-up reads this: the note list, tag counts, Tag Folders, tasks, the
 * calendar's dots, related notes. It is `linkableNotes` without the notes a
 * program keeps up to date on your behalf (`source:`) — a note you can link to
 * and search for, and not work you did. Six hundred imported meetings in the
 * note list would bury everything you wrote, and every `- [ ]` in an invite
 * would be a task you owed.
 *
 * Browsing a folder still shows them (see `visibleNotes`): that is a look at
 * one named place, not a count of your work, and the only way to find an
 * import that is not linked from anywhere. Backlinks and the agenda read
 * `linkableNotes`, which is the reason that tier exists.
 *
 * The same array comes back when nothing is imported, as above.
 */
export const contentNotes = computed<NoteIndexEntry[]>(() => {
  const all = linkableNotes.value
  const out = all.filter((e) => !isExternal(e))
  return out.length === all.length ? all : out
})

/** Non-note files the user can link to: images, PDFs, video, audio, etc. */
export const attachments = computed(() => {
  revision.value
  const out: VaultFile[] = []
  for (const f of files.values())
    if (f.kind === 'attachment' && !f.deleted && !isHidden(f.path)) out.push(f)
  return out.sort((a, b) => b.mtime - a.mtime)
})

export const allTags = computed<Array<{ tag: string; count: number }>>(() => {
  const counts = new Map<string, number>()
  for (const e of contentNotes.value) for (const t of e.tags) counts.set(t, (counts.get(t) ?? 0) + 1)
  return [...counts].map(([tag, count]) => ({ tag, count })).sort((a, b) => a.tag.localeCompare(b.tag))
})

/** title (lowercased) -> path, for wikilink resolution. */
/** What a name index is built from: where a note is, and what it answers to. */
interface Named {
  path: string
  title: string
  aliases: readonly string[]
}

/**
 * Which of two notes a name means, when both have it: the one first by path.
 *
 * The list this was chosen from was once sorted by when each note was last
 * *edited*, under a comment promising that the first writer won so link targets
 * stayed stable — so `[[Name]]` meant whichever of `Work/Name` and `Home/Name`
 * had been touched most recently, and editing either moved every such link in
 * the vault to it.
 *
 * Creation time was tried next, and is the wrong clock for a synced vault: it
 * is local. A note arriving by sync is dated by the remote's modified time on
 * the day a device first sees it, so two devices could each be sure a
 * different note was the older, and one link meant two notes. A path is the one
 * thing every device already agrees on, compared as plain code units so no
 * locale can reorder it.
 *
 * What a path costs is that a move, or a new note that sorts earlier, would
 * change the answer. That is paid where it happens: `relocate` and `createNote`
 * work out what every bare link would mean afterwards and write the path into
 * any whose meaning would change — so which note a name means is decided the
 * same way everywhere, and nothing done on one device quietly moves a link.
 */
function preferred(a: Named, b: Named): boolean {
  return a.path < b.path
}

/**
 * The name → note map, for any set of notes — the vault as it is, or as it
 * will be once some files have moved.
 */
function buildTitleIndex(entries: Iterable<Named>): Map<string, string> {
  const list = [...entries]
  const held = new Map<string, Named>()
  for (const e of list) {
    const k = e.title.toLowerCase()
    const other = held.get(k)
    if (!other || preferred(e, other)) held.set(k, e)
  }
  /*
   * Aliases afterwards, in a pass of their own, so that every note's real name
   * is already claimed before any of them are offered.
   *
   * One pass would let a note whose `aliases:` happens to name *another* note
   * take that name, purely by being the one the walk reached first — and the
   * note it stole it from is the one with it written on the file. A name on
   * disk beats a name in a list, always; among aliases the same order decides.
   */
  const byAlias = new Map<string, Named>()
  for (const e of list) {
    for (const a of e.aliases) {
      const k = a.trim().toLowerCase()
      if (!k || held.has(k)) continue
      const other = byAlias.get(k)
      if (!other || preferred(e, other)) byAlias.set(k, e)
    }
  }
  const m = new Map<string, string>()
  for (const [k, e] of held) m.set(k, e.path)
  for (const [k, e] of byAlias) m.set(k, e.path)
  return m
}

export const titleIndex = computed(() => buildTitleIndex(notes.value))

/** Titles more than one note has, lowercased. */
export const sharedTitles = computed(() => {
  const seen = new Set<string>()
  const shared = new Set<string>()
  for (const e of notes.value) {
    const k = e.title.toLowerCase()
    if (seen.has(k)) shared.add(k)
    else seen.add(k)
  }
  return shared
})

/**
 * What a new link to the note at `path` should say: its title, or — when
 * another note has that title too — its path.
 *
 * A bare title two notes share means one of them by a rule (see `preferred`),
 * and a link written by *picking* a note should mean that note whatever the
 * rule says. `[[Work/Name]]` does, on every device and after any move.
 */
export function linkNameFor(path: string): string {
  const title = titleFromPath(path)
  /*
   * A note in backstage — an imported meeting — is not in the name index at
   * all, so its bare name resolves to nothing; only its path reaches it.
   */
  if (isHidden(path) || sharedTitles.value.has(title.toLowerCase())) {
    return path.replace(/\.md$/i, '')
  }
  return title
}

export const pathSet = computed(() => {
  revision.value
  const s = new Set<string>()
  for (const f of files.values()) if (!f.deleted) s.add(f.path)
  return s
})

/**
 * Every task in the vault, from every note that is your own material and has
 * not asked to keep its checkboxes to itself (`hide-tasks`).
 *
 * A merge of what the index already holds, not a scan: the parsing happened in
 * `buildEntry` when the note was last written. All this decides is which notes
 * count and what order the rows come out in.
 */
export const tasks = computed<TaskItem[]>(() => {
  const out: TaskItem[] = []
  for (const e of contentNotes.value) if (!e.hideTasks) for (const t of e.tasks) out.push(t)
  return out.sort((a, b) => {
    if (a.done !== b.done) return a.done ? 1 : -1
    if (a.due && b.due) return a.due - b.due
    if (a.due) return -1
    if (b.due) return 1
    return a.noteTitle.localeCompare(b.noteTitle)
  })
})

/** date (local midnight ms) -> note paths filed under that day. */
export const notesByDay = computed(() => {
  const m = new Map<number, string[]>()
  for (const e of contentNotes.value) {
    const arr = m.get(e.calendarDate)
    if (arr) arr.push(e.path)
    else m.set(e.calendarDate, [e.path])
  }
  return m
})

/**
 * How many days an event is allowed to cover.
 *
 * A guard on the walk below rather than a rule about calendars. An `end:` typed
 * with the wrong year is one file asking for four hundred thousand map entries,
 * and a rail that never paints again; past this the event is filed on the day
 * it starts and left alone.
 */
const MAX_EVENT_DAYS = 400

/**
 * date (local midnight ms) -> the events on that day, in the order they read.
 *
 * An event is on every day it covers, so a conference files under all four of
 * its days rather than only the morning it opened. A timed event that ends
 * exactly at midnight stops the night before: 21:00 to 00:00 is an evening, and
 * putting it on tomorrow as well would be a meeting nobody is at.
 *
 * All-day first and then by start, which is the order a day is read in — the
 * things that are true of the whole day, and then the day itself.
 */
/**
 * Imported events kept in backstage — the one thing from there the agenda
 * shows.
 *
 * A meeting a program keeps up to date is not your material, and was not
 * wanted in search, folder listings, ⌘K or a contact's mentions — which is
 * exactly the list backstage already stays out of, by one rule. So the helper
 * writes events there (docs/calendar-contacts.md §1.1), and the agenda, which
 * is the way in to them, reads them back here.
 *
 * Imported and an event, both, and never the trash: a meeting deleted in Slate
 * sits in `.backstage/trash/` with its keys still on it, and is not on anyone's
 * day. Decided by what the note says rather than which folder it is in, so the
 * helper's folder names stay its own.
 */
export const backstageEvents = computed<NoteIndexEntry[]>(() => {
  revision.value
  const out: NoteIndexEntry[] = []
  for (const e of indexMap.values()) {
    if (!e.event || e.source === undefined || !isHidden(e.path)) continue
    if (isTrashed(e.path)) continue
    out.push(e)
  }
  return out
})

/**
 * One note per imported record. Two files can carry the same `source:` and
 * `uid:` — a trashed meeting restored beside the copy the importer wrote
 * afresh, a sync conflict copy — and each was a row on the agenda, the same
 * meeting twice. The importer's own (the one in backstage) is kept, or failing
 * that the first by path, so every device keeps the same one.
 */
function oneEachRecord(entries: NoteIndexEntry[]): NoteIndexEntry[] {
  const kept = new Map<string, NoteIndexEntry>()
  const out: NoteIndexEntry[] = []
  for (const e of entries) {
    if (e.source === undefined) {
      out.push(e)
      continue
    }
    const key = `${e.source}\u0000${e.uid}`
    const other = kept.get(key)
    const better =
      !other ||
      (isHidden(e.path) !== isHidden(other.path) ? isHidden(e.path) : e.path < other.path)
    if (better) kept.set(key, e)
  }
  return [...out, ...kept.values()]
}

export const eventsByDay = computed(() => {
  const m = new Map<number, NoteIndexEntry[]>()
  for (const e of oneEachRecord([...linkableNotes.value, ...backstageEvents.value])) {
    const ev = e.event
    if (!ev) continue
    const first = startOfDay(ev.start)
    let last = startOfDay(ev.end)
    // Midnight closes the day before it, unless that is the day it opened.
    if (!ev.allDay && ev.end === last && last > first) last = addDays(last, -1)
    for (let day = first, n = 0; day <= last && n < MAX_EVENT_DAYS; day = addDays(day, 1), n++) {
      const arr = m.get(day)
      if (arr) arr.push(e)
      else m.set(day, [e])
    }
  }
  for (const arr of m.values()) {
    arr.sort((a, b) => {
      const x = a.event!
      const y = b.event!
      if (x.allDay !== y.allDay) return x.allDay ? -1 : 1
      if (x.start !== y.start) return x.start - y.start
      return a.title.localeCompare(b.title)
    })
  }
  return m
})

/**
 * date (local midnight ms) -> how many *open* tasks are due that day.
 *
 * What the calendar draws its second signal from. Open only, whatever the
 * "show completed" switch says: the mark means work this day is still going to
 * ask of you, and a day whose jobs are all done has nothing to say.
 */
export const openTasksByDueDay = computed(() => {
  const m = new Map<number, number>()
  for (const t of tasks.value) {
    if (t.done || t.due === undefined) continue
    m.set(t.due, (m.get(t.due) ?? 0) + 1)
  }
  return m
})

/**
 * Reverse link map: path -> paths that link to it.
 *
 * Sources are `linkableNotes` rather than `contentNotes`, which is the one
 * roll-up where that distinction matters. A note kept up to date by a program
 * is not your material and has no business in a tag count or a task list — but
 * the links *written in* it are still links, and dropping them would empty the
 * mentions panel of exactly the note you wanted them on.
 */
export const backlinkMap = computed(() => {
  const titles = titleIndex.value
  const paths = pathSet.value
  const m = new Map<string, string[]>()
  for (const e of linkableNotes.value) {
    for (const target of e.links) {
      const resolved = resolveTarget(target, titles, paths)
      if (!resolved || resolved === e.path) continue
      const arr = m.get(resolved)
      if (arr) {
        if (!arr.includes(e.path)) arr.push(e.path)
      } else m.set(resolved, [e.path])
    }
  }
  return m
})

/**
 * Wikilink targets that don't resolve to anything — offered as "create".
 *
 * Reads the targets off the index rather than rescanning every note's text, for
 * the reason spelled out over `NoteIndexEntry.tasks`: this is read by
 * always-visible chrome, so it recomputed on every keystroke's autosave and a
 * fresh scan of the whole vault was most of what that cost.
 */
export const unresolvedLinks = computed(() => {
  const titles = titleIndex.value
  const paths = pathSet.value
  const m = new Map<string, string[]>()
  for (const e of contentNotes.value) {
    for (const target of e.links) {
      if (resolveTarget(target, titles, paths)) continue
      const arr = m.get(target)
      if (arr) {
        if (!arr.includes(e.path)) arr.push(e.path)
      } else m.set(target, [e.path])
    }
  }
  return m
})

/**
 * Which notes use each attachment: its path, to the paths of the notes that
 * embed or link it. A file nothing uses is not in the map.
 *
 * References resolve the way `resolveEmbed` resolves them — exact path, then
 * relative to the linking note, then by bare filename — but against a prepared
 * index instead, because the shared-name fallback is a scan of the whole vault
 * and this runs over every link in every note. A bare name that several files
 * share counts as a use of each of them: this is what decides whether a file is
 * safe to delete, so it errs towards "used".
 *
 * Reads what a note says (`viewOf`), not what is stored, or a picture used only
 * in an encrypted note would look unused even while the vault is unlocked.
 * While it is locked those notes cannot be read at all: see `unreadableNotes`.
 */
export const fileUses = computed<Map<string, string[]>>(() => {
  const uses = new Map<string, string[]>()
  const byName = new Map<string, string[]>()
  for (const f of attachments.value) {
    const key = basename(f.path).toLowerCase()
    const same = byName.get(key)
    if (same) same.push(f.path)
    else byName.set(key, [f.path])
  }
  if (!byName.size) return uses

  const use = (file: string, from: string) => {
    const by = uses.get(file)
    if (!by) uses.set(file, [from])
    else if (!by.includes(from)) by.push(from)
  }
  const claim = (ref: string, from: string) => {
    let clean = ref.trim()
    if (!clean || /^[a-z]+:/i.test(clean)) return
    clean = decodeLinkPath(clean)
    ;[clean] = splitSizeFragment(clean)
    for (const c of candidatesFor(clean, from)) {
      if (!exists(c)) continue
      // Resolved, whether to a file or to a note: the filename fallback below
      // must not fire as well and claim a different file.
      if (files.get(c)!.kind === 'attachment') use(c, from)
      return
    }
    for (const p of byName.get(basename(clean).toLowerCase()) ?? []) use(p, from)
  }

  for (const e of notes.value) {
    const f = files.get(e.path)
    const text = f && viewOf(f)
    if (!text) continue
    const regions = codeRegions(text)
    // Embeds and plain links alike: `[[logo.png]]` and `[the spec](spec.pdf)`
    // are both a note using a file, whether or not it renders inline.
    for (const l of scanWikiLinks(text, regions)) claim(l.target, e.path)
    for (const l of scanMdLinks(text, regions)) claim(l.url, e.path)
  }
  return uses
})

/**
 * How many encrypted notes cannot be read now, so nobody can say which files
 * they use: all of them while the vault is locked.
 */
export const unreadableNotes = computed(
  () => notes.value.filter((e) => e.encrypted === 'sealed').length,
)

/**
 * Attachments no note points at.
 *
 * A file nothing references is dead weight: it syncs to every device, it takes
 * space, and no screen will ever show it again — and it is invisible, because
 * the only way to notice is to check every note by hand. So the Files browser
 * marks them, and the vault stays something you could hand to someone else and
 * have it all make sense.
 */
export const orphanFiles = computed<Set<string>>(() => {
  const uses = fileUses.value
  return new Set(attachments.value.filter((f) => !uses.has(f.path)).map((f) => f.path))
})

/* ------------------------------------------------------------------ lookup */

export function getEntry(path: string): NoteIndexEntry | undefined {
  return indexMap.get(path)
}

export function getRaw(path: string): VaultFile | undefined {
  return files.get(path)
}

/**
 * Whether a file that is actually there has `path` — what every "is this name
 * taken" means.
 *
 * Not merely whether the path is in the map. Deleting or moving a file leaves a
 * tombstone at the path it came from, the row that tells sync the remote copy
 * has to go, and counting that as occupied gave a phantom counter everywhere a
 * name was reused: a note dragged into a folder and straight back came home as
 * `Retro 2`, renaming a note away and back did the same, and so did making a
 * note again after deleting one of that name. Nothing called `Retro` was
 * anywhere for it to have collided with. `restoreFromTrash` found this first
 * and wrote the rule inline; it lives here now so every caller asks the same
 * question.
 */
export function occupied(path: string): boolean {
  const f = files.get(path)
  return !!f && !f.deleted
}

/**
 * Whether a move could land at `path` now: nothing lives there, and no move in
 * progress is on its way there. `relocate` refuses both, so a caller choosing
 * a name by `occupied` alone could pick one it was then refused.
 */
export function isFree(path: string): boolean {
  return !occupied(path) && !reservedPaths.has(path)
}

/**
 * The sync record a new file at `path` takes over from the tombstone there.
 *
 * Reusing a freed name writes a live file where a tombstone was, and the
 * tombstone was not only "a file was here": it held what each remote last
 * confirmed about this path — the base three-way merge starts from. A file
 * written over it with no record looked, to the next sync, like one that had
 * never been synced sitting beside a remote copy with different text — which is
 * a conflict — so deleting a note and making another of the same name raised a
 * conflict copy nobody had caused. With the record carried across, the new text
 * is simply this path's next edit. A remote that really did change in the
 * meantime still differs from the base, and still conflicts, as it should.
 */
/**
 * The filename to try on the `n`th attempt when the file at `path` is going
 * somewhere its name is taken — into another folder, or back out of the trash.
 *
 * An event's is made again rather than cut short — `nameAfterCollision` says
 * why — reading the record from the file itself, since a note in the trash is
 * not one the index lists. `file` is the name it is going by, which for a
 * trashed file is not the one it is stored under.
 */
export function collisionNamesFor(path: string, file = basename(path)): (n: number) => string {
  if (!/\.md$/i.test(file)) return (n) => numberedFile(file, n)
  const text = files.get(path)?.text
  const recorded = text ? eventFor(parseFrontmatter(text).data)?.title : undefined
  const next = nameAfterCollision(file.slice(0, -'.md'.length), recorded)
  return (n) => `${next(n)}.md`
}

function inheritedSync(path: string): Pick<VaultFile, 'sync' | 'folder'> {
  const was = files.get(path)
  if (!was?.deleted) return { sync: {}, folder: undefined }
  return { sync: was.sync, folder: was.folder }
}

/**
 * A note's text as it reads: for an encrypted note, the decrypted text while
 * the vault is unlocked and its front matter alone while it is locked. What is
 * stored is `getRaw(path).text`.
 */
export function getText(path: string): string | undefined {
  const f = files.get(path)
  return f && f.text !== undefined ? viewOf(f) : undefined
}

export function exists(path: string): boolean {
  const f = files.get(path)
  return !!f && !f.deleted
}

export function resolveLink(target: string): string | undefined {
  return resolveTarget(target, titleIndex.value, pathSet.value)
}

/** Resolve an embed reference relative to the note that contains it. */
export function resolveEmbed(ref: string, fromPath: string): string | undefined {
  const clean = decodeLinkPath(ref.trim())
  if (!clean || /^[a-z]+:/i.test(clean)) return undefined
  for (const c of candidatesFor(clean, fromPath)) if (files.has(c) && !files.get(c)!.deleted) return c
  // Fall back to a basename match anywhere in the vault (Obsidian's shortest-path rule),
  // from a shared folder's note one in the folder first.
  const base = basename(clean).toLowerCase()
  const shared = sharedHolding(fromPath)
  let found: string | undefined
  for (const f of files.values()) {
    if (f.deleted || basename(f.path).toLowerCase() !== base) continue
    if (!shared || isWithin(f.path, shared.path)) return f.path
    found ??= f.path
  }
  return found
}

/** Attachments by lowercased filename, newest first, for `resolveAttachment`. */
const attachmentsByName = computed(() => {
  const m = new Map<string, string[]>()
  for (const f of attachments.value) {
    const key = basename(f.path).toLowerCase()
    const same = m.get(key)
    if (same) same.push(f.path)
    else m.set(key, [f.path])
  }
  return m
})

/**
 * The attachment a wikilink written in `fromPath` names, if it names one.
 *
 * Resolved the way an embed is: exact path, then relative to the linking note,
 * then by bare filename. A path that turns out to be a note answers nothing,
 * so the caller's note lookup decides what it means. The filename fallback
 * reads a prepared index rather than scanning the vault, because live preview
 * asks this for every link on screen.
 */
export function resolveAttachment(ref: string, fromPath: string): string | undefined {
  const clean = decodeLinkPath(ref.trim())
  if (!clean || /^[a-z]+:/i.test(clean)) return undefined
  for (const c of candidatesFor(clean, fromPath)) {
    const f = files.get(c)
    if (f && !f.deleted) return f.kind === 'attachment' ? c : undefined
  }
  const named = attachmentsByName.value.get(basename(clean).toLowerCase())
  const shared = named && sharedHolding(fromPath)
  return (shared && named.find((p) => isWithin(p, shared.path))) ?? named?.[0]
}

/**
 * Where a plain `[[link]]` written in `fromPath` goes: a file in the vault
 * first, then a note.
 *
 * `[[spec.pdf]]` is the vault's `spec.pdf` even when a note that happens to be
 * called `spec.pdf` exists too, which is the same reading an embed gives it.
 * Without this a link to an attachment was a link to a note that was not
 * there: by full path it opened the PDF as if it were a note, an empty editor,
 * and by bare filename it offered to create a note of that name.
 */
export function resolveLinkFrom(target: string, fromPath: string): string | undefined {
  return resolveAttachment(target, fromPath) ?? resolveLink(target)
}

/** True for a file in the vault that is not a note: what the lightbox shows. */
export function isAttachment(path: string): boolean {
  const f = files.get(path)
  return !!f && !f.deleted && f.kind === 'attachment'
}

/* ---------------------------------------------------------------- lifecycle */

export async function initVault(): Promise<void> {
  const rows = await allFiles()
  files.clear()
  dirtyFiles = 0
  folderPendingFiles = 0
  loading = true
  try {
    for (const f of rows) setFile(f.path, f)
  } finally {
    loading = false
  }
  loadDeviceRecords(rows)
  reindexAll()
  ready.value = true
  bump()
}

/**
 * Install files that came from a sync target. Used by the sync engine only.
 *
 * The caller has already decided what each row's bookkeeping should say —
 * which is the whole of the difference between the two targets, and is why
 * this takes finished rows rather than content. Content pulled off the cloud
 * arrives clean for the cloud and unseen by the folder, so the next folder run
 * writes it to disk; content read out of the folder arrives clean for the
 * folder and dirty for the cloud, so the next cloud run sends it to your other
 * devices. That is the whole mechanism by which an edit made in Obsidian
 * reaches a phone.
 */
export async function installFromRemote(
  list: VaultFile[],
  /**
   * Asked once more of each path, under its lock, immediately before anything is
   * written: true means something has happened here since the rows were made —
   * an edit saved while they were being downloaded, say — and nothing is
   * installed. The engine checked before; this is the check that nothing can
   * slip in behind.
   */
  changedSince?: (path: string) => boolean,
): Promise<boolean> {
  const paths = [...new Set(list.map((f) => f.path))].sort()
  const plan = await withPathLocks(paths, async () => {
    if (changedSince && paths.some(changedSince)) return false
    return install(list)
  })
  if (plan === false) return false
  if (plan) {
    const incoming = new Set(paths)
    await writePlanned(plan, (p) => !incoming.has(p), (p) => p)
  }
  return true
}

async function install(list: VaultFile[]): Promise<Plan | undefined> {
  // Device files first: a note pulled in the same batch can then be credited to
  // whoever pushed it, rather than to "somewhere else".
  loadDeviceRecords(list)
  /*
   * A note pulled in can take a name, or give one up — see `planChange`. One
   * made or deleted here always pinned the links it would move; one made on
   * another device did not, here: `[[Name]]` meant `Work/Name` until
   * `Archive/Name` was pulled. Written after, and never to the pulled notes
   * themselves, whose links were written by whoever wrote them, against a vault
   * that already had them.
   */
  /*
   * Files this device has never held can be drawn a moment later, together.
   * Nothing is open on them and nothing here was said about them. Anything
   * already here is drawn at once: a note open in the editor has to take in the
   * new text before the next keystroke saves the old, and Slate's own files are
   * read by whoever is waiting for the bump.
   */
  const canWait = list.every((f) => !f.deleted && !files.has(f.path) && !isHidden(f.path))
  const plan = planChange({
    arrivals: list,
    departures: list.filter((f) => f.deleted).map((f) => f.path),
  })
  for (const f of list) {
    if (f.kind === 'note') {
      await pushVersion({
        path: f.path,
        at: f.mtime,
        text: f.text ?? '',
        hash: f.hash,
        reason: 'sync-pull',
        device: writerFor(f.path),
      })
    }
    setFile(f.path, f)
  }
  await putFiles(list)
  for (const f of list) reindex(f.path)
  if (canWait) bumpSoon()
  else bump()
  return plan
}

/**
 * Write this device's entry in the write registry, if it has anything new to
 * say, and return the path it wrote. Called by the sync engine either side of a
 * run: once so anything left over goes up with this run, once so this run's
 * writes are durable — and the second call hands the path back so the engine
 * can push it immediately rather than leaving attribution a run behind.
 */
export async function persistDeviceRegistry(): Promise<string | undefined> {
  const rec = pendingDeviceRecord()
  if (!rec) return undefined
  const name = `devices/${rec.id}.json`
  await writeBackstage(name, rec)
  return joinPath(BACKSTAGE, name)
}

/**
 * Sync-engine hook: record that a file is now in agreement with one target.
 *
 * Only that one. The other target's record is left exactly as it was, so a note
 * that has just gone up to WebDAV is still owed to the folder, and a note just
 * written to the folder is still owed to WebDAV.
 */
export async function markSynced(
  path: string,
  patch: {
    baseHash: string
    baseText?: string
    remoteRev?: string
    remoteMtime?: number
  },
  slot: SyncSlot = 'cloud',
): Promise<void> {
  /*
   * Under the file's lock, from the file as it is then, changing only the sync
   * record. Made from a copy taken before the write, this put the whole copy
   * back: an edit saved while the record was being written went, on screen and
   * on disk, and the note was its last uploaded text again.
   */
  const stale = await withPathLock(path, async () => {
    const f = files.get(path)
    if (!f) return false
    // Only clear `dirty` when the content that was pushed is still the current
    // content. Otherwise the user typed during the upload and we'd drop the edit.
    const stillCurrent = f.hash === patch.baseHash
    const meta: SyncMeta = {
      baseHash: patch.baseHash,
      baseText: f.kind === 'note' ? patch.baseText : undefined,
      remoteRev: patch.remoteRev,
      remoteMtime: patch.remoteMtime,
      lastSyncedAt: Date.now(),
    }
    const next: VaultFile =
      slot === 'folder'
        ? { ...f, folder: meta }
        : { ...f, dirty: stillCurrent ? false : f.dirty, sync: meta }
    // Durable before adopted, for the reason spelled out over `writeFile`.
    await putFile(next)
    setFile(path, next)
    return !stillCurrent
  })
  if (stale) bump()
}

export function listAll(): VaultFile[] {
  return [...files.values()]
}

/* ----------------------------------------------------------------- writing */

/**
 * Persist first, then adopt.
 *
 * The other order reads more naturally and quietly loses work. If IndexedDB
 * refuses the write — a full quota is the realistic case, and Safari's is
 * small — an in-memory copy that already holds the new text makes the failure
 * invisible: `saveNote` finds the text it was asked to save already in place
 * and returns early, so the retry that would have rescued the edit never
 * happens and the note reverts to the last durable version on the next reload.
 * This way the rejection propagates to the caller with memory and disk still
 * agreeing, and the next keystroke tries again.
 */
async function writeFile(f: VaultFile): Promise<void> {
  // Checked before the database write, not only when adopting after it.
  mustHold(f.path)
  await putFile(f)
  setFile(f.path, f)
}

/** Create a note. Returns its path. Guarantees a unique filename. */
/**
 * The name a note gets when it has not been given one.
 *
 * Worth a constant rather than a literal in six places, because it is not
 * really a title: it is the absence of one, and a template asked to fill in
 * `{{title}}` needs to be able to tell the difference.
 */
export const UNTITLED = 'Untitled'

export async function createNote(
  folder = '',
  title: string = UNTITLED,
  body = '',
  /**
   * The name to try on the `n`th attempt, for a caller whose names have to end
   * in something. The default is the title, then the title with ` 2`, ` 3` — cut
   * to leave room for the counter, which appending it to a name already at the
   * limit did not. An event passes its own, because its date has to survive a
   * collision too and a counter tacked on after this made it would cut it off.
   */
  nameFor: (n: number) => string = (n) => numberedSegment(safeSegment(title), n),
): Promise<string> {
  const dir = normPath(folder)
  const text = body
  const hash = await hashText(text)
  /*
   * A free name is chosen and taken in one step per folder. Two notes made at
   * once — two quick adds, a template and a paste — both found `Same.md` free
   * before either was written, and the second write replaced the first.
   */
  const { path, result: plan } = await claimPath(
    dir,
    (n) => joinPath(dir, `${nameFor(n)}.md`),
    occupied,
    async (path) => {
      const now = Date.now()
      const f: VaultFile = {
        path,
        kind: 'note',
        text,
        mime: 'text/markdown',
        size: text.length,
        hash,
        mtime: now,
        ctime: now,
        dirty: true,
        ...inheritedSync(path),
      }
      const plan = planChange({ arrivals: [f] })
      await writeFile(f)
      reindex(path)
      bump()
      return plan
    },
  )
  if (plan) await writePlanned(plan, (p) => p !== path, (p) => p)
  return path
}

/**
 * Choose a free path in `dir` — `candidate(1)`, then `candidate(2)`, … — and
 * write it, as one step.
 *
 * The folder's lock keeps two new files from choosing the same name; the path's
 * own lock, taken before looking again and writing, keeps out anything that
 * writes to that path without choosing one — a sync pull landing `Same.md`, say,
 * which a note made at that moment used to be written under and then replaced
 * by. Found taken on that second look, the next name is tried.
 */
async function claimPath<T>(
  dir: string,
  candidate: (n: number) => string,
  taken: (path: string) => boolean,
  write: (path: string) => Promise<T>,
): Promise<{ path: string; result: T }> {
  return withPathLock(folderKey(dir), async () => {
    for (let n = 1; ; n++) {
      const path = candidate(n)
      const busy = (p: string) => taken(p) || reservedPaths.has(p)
      if (busy(path)) continue
      const claimed = await withPathLock(path, async () =>
        busy(path) ? undefined : { path, result: await write(path) },
      )
      if (claimed) return claimed
    }
  })
}

/** The lock for choosing a name in `dir` — kept apart from every file path's. */
function folderKey(dir: string): string {
  return `\u0000folder:${dir}`
}

/**
 * Save note text. Called from the editor's debounced autosave.
 *
 * `sealed` says the text is an encrypted note's decrypted body, which the
 * editor knows and the vault, for a note deleted elsewhere in the meantime,
 * might not: it is then encrypted whatever is stored.
 */
export async function saveNote(path: string, text: string, opts: { sealed?: boolean } = {}): Promise<void> {
  await editNote(path, () => text, { revive: true, sealed: opts.sealed })
}

/* ------------------------------------------------------- encrypted notes */

/**
 * How a writer sees a note, and so how what it hands back is stored
 * (docs/encryption.md §5.3):
 *
 * - `plain`: not encrypted. Stored as handed back.
 * - `open`: encrypted, and decrypted for the writer. Encrypted again, with a
 *   fresh nonce under the current key, before it is stored.
 * - `sealed`: encrypted, and not readable now: the vault is locked, or the
 *   body will not decrypt. The writer is handed the stored text, and may change
 *   its front matter and nothing else.
 */
interface WriteView {
  mode: 'plain' | 'open' | 'sealed'
  text: string
}

async function writeView(f: VaultFile): Promise<WriteView> {
  const stored = f.text ?? ''
  /*
   * A deleted note that was encrypted, read as what it said. The editor saves
   * what it held for a note as it is renamed away (see `relocate`), and that
   * save brings the note back unless it matches the tombstone. A tombstone
   * keeps only the hash of what was stored, so an encrypted note's decrypted
   * buffer never matched it, and renaming one left a second copy under its
   * old name. Its decrypted text is still remembered, under the same hash.
   */
  if (f.deleted) {
    const said = f.kind === 'note' ? plainFor(f) : undefined
    return said === undefined ? { mode: 'plain', text: stored } : { mode: 'open', text: said }
  }
  if (!isSealed(f)) return { mode: 'plain', text: stored }
  if (vaultKeys.peek()) {
    try {
      return { mode: 'open', text: await openNow(f) }
    } catch {
      // Damaged: treated as locked, so its properties can still be edited.
    }
  }
  return { mode: 'sealed', text: stored }
}

/**
 * The body, for telling whether a locked write touched it. Whitespace around
 * it does not count: adding the first property puts a blank line after the
 * new front matter, and that is not a change to what is encrypted.
 */
function bodyOf(text: string): string {
  return text.slice(parseFrontmatter(text).bodyStart).trim()
}

/**
 * What to store for `text`, handed back by a writer that was shown `view`.
 * Throws `EncryptionError` for a change that would need the vault unlocked.
 */
async function toStore(view: WriteView, text: string, sealed = false): Promise<string> {
  switch (view.mode) {
    case 'plain':
      return sealed ? sealText(text) : text
    case 'open':
      // Text that is already encrypted (an old version restored) is kept as it is.
      return sealText(text)
    case 'sealed':
      if (bodyOf(text) !== bodyOf(view.text)) throw lockedError()
      return text
  }
}

/** The decrypted text to remember for what was stored, if it is an encrypted note. */
function plainOf(view: WriteView, text: string, stored: string, sealed = false): string | undefined {
  if (stored === text || !isSealedText(stored)) return undefined
  return view.mode === 'open' || sealed ? text : undefined
}

/**
 * Encrypt a note's body, or decrypt it for good. Resolves to whether anything
 * changed. Encrypting needs the vault unlocked; so does decrypting, which
 * throws `locked` otherwise.
 *
 * `dropPlainVersions` deletes the plain-text copies of the note kept in this
 * device's version history, which encrypting does not otherwise touch (§8.4).
 */
export async function setNoteEncrypted(
  path: string,
  on: boolean,
  opts: { dropPlainVersions?: boolean } = {},
): Promise<boolean> {
  const shared = on ? sharedHolding(path) : undefined
  if (shared) throw new Error(cannotEncryptIn(shared))
  const changed = await withPathLock(path, async () => {
    const f = files.get(path)
    if (!f || f.deleted || f.kind !== 'note') return false
    const stored = f.text ?? ''
    if (isSealed(f) === on) return false
    const keys = vaultKeys.peek()
    if (!keys) throw lockedError()
    const plainText = on ? stored : await openNow(f)
    const text = on ? await encryptNote(stored, keys) : plainText
    const hash = await hashText(text)
    await pushVersion({
      path,
      at: Date.now(),
      text: stored,
      hash: f.hash,
      reason: 'edit',
      device: localDeviceName(),
    })
    await writeFile({ ...f, text, hash, size: text.length, mtime: Date.now(), dirty: true })
    if (on) rememberPlain(path, hash, plainText)
    else forgetPlain(path)
    reindex(path)
    bump()
    return true
  })
  if (changed && on && opts.dropPlainVersions) {
    await deleteVersions(path, (v) => !isSealedText(v.text))
  }
  return changed
}

/* ------------------------------------------------------- key rotation */

/** The key a token was made with: `slate-enc:<v>:<kind>:<key id>:…`. */
const keyOf = (token: string) => token.split(':')[3]

/**
 * Notes holding something encrypted under a key other than the current one,
 * as far as can be seen. Backstage is left alone: the recovery kit only shows
 * the format, and deleted notes stay readable because old keys are kept.
 * What is looked at: a whole note's fence, its inline secrets, and the
 * inline secrets inside an encrypted body that has been decrypted. What a
 * locked body holds is found when it is re-encrypted.
 */
export function staleEncrypted(): string[] {
  const current = vaultKeys.peek()?.current
  if (!current) return []
  const out: string[] = []
  for (const f of files.values()) {
    if (f.kind !== 'note' || f.deleted || isHidden(f.path) || !f.text?.includes('slate-enc:')) continue
    const body = findEncryptedBody(f.text)
    const stale =
      (body !== undefined && keyOf(body.token) !== current) ||
      findInlineTokens(viewOf(f)).some((t) => keyOf(t.token) !== current)
    if (stale) out.push(f.path)
  }
  return out
}

/**
 * Encrypt a note again under the current key (§3.4): its body, and every
 * inline secret in it, whatever key each was made with. What it says does not
 * change, so no version is kept. Resolves to whether anything was written;
 * throws `locked`, or the error of a part that would not decrypt.
 */
export async function reencryptNote(path: string): Promise<boolean> {
  return withPathLock(path, async () => {
    const f = files.get(path)
    if (!f || f.deleted || f.kind !== 'note') return false
    const keys = vaultKeys.peek()
    if (!keys) throw lockedError()
    const stored = f.text ?? ''
    const sealed = isSealed(f)
    const view = sealed ? await openNow(f) : stored
    let next = ''
    let at = 0
    for (const t of findInlineTokens(view)) {
      next += view.slice(at, t.from)
      next +=
        keyOf(t.token) === keys.current ? view.slice(t.from, t.to) : await sealSecret(await openInline(t.token))
      at = t.to
    }
    next += view.slice(at)
    const bodyStale = sealed && keyOf(findEncryptedBody(stored)!.token) !== keys.current
    const text = sealed ? (bodyStale || next !== view ? await encryptNote(next, keys) : stored) : next
    if (text === stored) return false
    const hash = await hashText(text)
    await writeFile({ ...f, text, hash, size: text.length, mtime: Date.now(), dirty: true })
    if (sealed) rememberPlain(path, hash, next)
    reindex(path)
    bump()
    return true
  })
}

/**
 * Everything encrypted under an older key, encrypted again under the current
 * one. A note that will not decrypt is skipped and counted; one that changes
 * while this runs is simply done in its turn, under its lock. Stops if the
 * vault locks, and can be run again to finish.
 */
export async function reencryptVault(
  onProgress?: (done: number, total: number) => void,
): Promise<{ changed: number; failed: number }> {
  // Every note with anything encrypted in it, not only the ones known to be
  // stale: an encrypted body not yet decrypted may hide older inline secrets.
  // One already current costs a decryption and writes nothing.
  const paths = [...files.values()]
    .filter((f) => f.kind === 'note' && !f.deleted && !isHidden(f.path) && f.text?.includes('slate-enc:'))
    .map((f) => f.path)
  let changed = 0
  let failed = 0
  for (let i = 0; i < paths.length; i++) {
    onProgress?.(i, paths.length)
    if (!vaultKeys.peek()) throw lockedError()
    try {
      if (await reencryptNote(paths[i])) changed++
    } catch (e) {
      if (e instanceof EncryptionError && e.code === 'locked') throw e
      failed++
    }
  }
  onProgress?.(paths.length, paths.length)
  return { changed, failed }
}

/**
 * The decrypted text of an encrypted note, now: from memory if it has been
 * decrypted, otherwise decrypted here. Throws `locked` while locked, and the
 * decryption's own error for a body that will not decrypt.
 */
export async function openNote(path: string): Promise<string> {
  const f = files.get(path)
  if (!f || !isSealed(f)) return f?.text ?? ''
  const text = await openNow(f)
  // Indexed from it now, rather than when the background queue reaches it.
  if (indexMap.get(path)?.encrypted === 'sealed' && files.get(path) === f) {
    reindex(path)
    bump()
  }
  return text
}

/**
 * Decrypt now every encrypted note the background queue hasn't reached yet,
 * while unlocked, so what links to a file is known before it moves. Just
 * after an unlock (the rename dialog's “Unlock and rename”) most of them
 * still are. One that will not decrypt is left out, as it is while locked.
 */
async function openSealedNotes(): Promise<void> {
  if (!vaultKeys.peek()) return
  for (const e of indexMap.values()) {
    if (e.encrypted === 'sealed') await openNote(e.path).catch(() => undefined)
  }
}

/** Whether a note is stored encrypted. */
export function isEncrypted(path: string): boolean {
  return isSealed(files.get(path))
}

/** Why an encrypted note will not decrypt, while unlocked. */
export function encryptionFailure(path: string): EncryptionError | undefined {
  const f = files.get(path)
  return f ? failureFor(f) : undefined
}

/**
 * Index every note with anything encrypted in it again: called when the vault
 * locks or unlocks, so each is read from its locked view, or queued to be
 * decrypted. Notes with inline secrets are among them, so that what those say
 * leaves the search index on lock.
 */
export function reviewEncrypted(): void {
  let any = false
  for (const f of files.values()) {
    if (!isSealed(f) && !(f.kind === 'note' && !f.deleted && hasInlineSecrets(f.text))) continue
    reindex(f.path)
    any = true
  }
  if (any) bump()
}

/**
 * Change a note by what it says *now*: `edit` is handed the text as it stands
 * once this note's lock is held, and returns the new text, or undefined to
 * leave it alone. Resolves to whether it returned one.
 *
 * For every writer that is not the editor — a task ticked from a list, Quick
 * Add, a transcript, Detach. Each used to read the note, work out the new
 * text, and hand it to `saveNote`, which then waited for the lock: a sync pull
 * holding it at that moment landed first, and the edit wrote the text from
 * before the pull back over it. Only the editor's autosave, whose buffer *is*
 * the newer truth, may hand over text it worked out earlier.
 */
export async function editNote(
  path: string,
  edit: (text: string) => string | undefined,
  /**
   * Whether a deleted note may come back through this write. Only the editor
   * asks: its buffer is the note somebody is looking at, and a save of it is
   * the note arriving again. Everything else edits a note it *remembers* — a
   * task row, a pin, Quick Add's inbox — and a deletion that landed from
   * another device in the meantime is the newer truth; ticking a task on it
   * used to bring the note back, here and then everywhere.
   */
  opts: {
    revive?: boolean
    /** The text handed back is an encrypted note's: see `saveNote`. */
    sealed?: boolean
  } = {},
): Promise<boolean> {
  let edited = false
  const plan = await withPathLock(path, async () => {
    const f = files.get(path)
    if (!f || (f.deleted && !opts.revive)) return undefined
    // Decrypted for the writer, and encrypted again below: see `WriteView`.
    const view = await writeView(f)
    const handed = edit(view.text)
    if (handed === undefined) return undefined
    edited = true
    if (handed === view.text && !(opts.sealed && view.mode === 'plain' && !isSealedText(handed))) {
      return undefined
    }
    const text = await toStore(view, handed, opts.sealed)
    if (f.text === text) return undefined
    const hash = await hashText(text)
    if (hash === f.hash) return undefined
    await pushVersion({
      path,
      at: Date.now(),
      text: f.text ?? '',
      hash: f.hash,
      reason: 'edit',
      device: localDeviceName(),
    })
    const next: VaultFile = {
      ...files.get(path)!,
      text,
      hash,
      size: text.length,
      mtime: Date.now(),
      dirty: true,
      deleted: false,
    }
    /*
     * An edit to `aliases:` can take a name from another note, or give one up —
     * and so can a save that brings a deleted note back (the editor saving what
     * it held as the note went), which is a note arriving like any other.
     */
    const renames = f.deleted || mayRename(f.text, text)
    const plan = renames ? planChange({ arrivals: [next] }) : undefined
    await writeFile(next)
    const plain = plainOf(view, handed, text, opts.sealed)
    if (plain !== undefined) rememberPlain(path, hash, plain)
    reindex(path)
    bump()
    return plan
  })
  // Outside the lock: the plan takes other notes' locks, one at a time.
  if (plan) await writePlanned(plan, (p) => p !== path, (p) => p)
  return edited
}

/** Whether an edit could have changed the note's `aliases:` — cheaply, as this is every save. */
function mayRename(before: string | undefined, after: string): boolean {
  const fm = (t: string | undefined) => {
    const end = t?.startsWith('---') ? t.indexOf('\n---', 3) : -1
    return end < 0 ? '' : t!.slice(0, end)
  }
  return fm(before) !== fm(after)
}

/**
 * One writer at a time for each path.
 *
 * A save and a link rewrite for the same note each read it, work out the new
 * text, and write — and interleaved, the second wrote over the first. The
 * rewrite once held its results to persist as a batch at the end, so an edit
 * saved to one note while another was being hashed stayed on screen and then
 * went on reload, written over in the database by the batch's copy.
 */
const pathLocks = new Map<string, Promise<unknown>>()

/** The paths whose lock is held right now. */
const heldPaths = new Set<string>()

/**
 * Every change to a file's record is made holding that path's lock — `setFile`
 * and `dropFile` check, and refuse. Each writer that skipped the lock was a way
 * for two writes to one file to interleave, and each was found by losing an
 * edit to it: a move, the sync stamp, settings, a pull, another window. Loading
 * the vault at start-up is the one exception: nothing else is running.
 */
let loading = false

function mustHold(path: string): void {
  if (!loading && !heldPaths.has(path)) {
    throw new Error(`Slate bug: ${path} changed without holding its lock.`)
  }
}

/** Several paths' locks, taken in order so two holders can never wait on each other. */
async function withPathLocks<T>(paths: readonly string[], fn: () => Promise<T>): Promise<T> {
  if (!paths.length) return fn()
  const [first, ...rest] = paths
  return withPathLock(first, () => withPathLocks(rest, fn))
}

async function withPathLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const before = pathLocks.get(path) ?? Promise.resolve()
  const mine = before
    .catch(() => undefined)
    .then(async () => {
      heldPaths.add(path)
      try {
        return await fn()
      } finally {
        heldPaths.delete(path)
      }
    })
  pathLocks.set(path, mine)
  try {
    return await mine
  } finally {
    if (pathLocks.get(path) === mine) pathLocks.delete(path)
  }
}

/**
 * Rename a note and rewrite every [[wikilink]] that pointed at the old title.
 * Link rewriting is what makes renaming safe rather than destructive.
 */
export async function renameNote(path: string, newTitle: string): Promise<string> {
  const f = files.get(path)
  if (!f || f.kind !== 'note') return path
  const clean = safeSegment(newTitle)
  if (!clean || clean === titleFromPath(path)) return path
  let next = joinPath(dirname(path), `${clean}.md`)
  let n = 2
  while (occupied(next) && next !== path) {
    next = joinPath(dirname(path), `${numberedSegment(clean, n++)}.md`)
  }

  await relocateNote(path, next)
  return next
}

/**
 * Move files, taking every reference to them along — the one way anything in
 * the vault is renamed or moved: a note, an attachment, a note into a folder,
 * a whole folder.
 *
 * Built as one map of every move and one pass over every note, which a folder
 * needs: renaming `Projects/Alpha` moved its notes and rewrote nothing, so
 * `[[Projects/Alpha/Note]]` pointed at nothing while the note sat at
 * `Projects/Beta/Note.md`. Which references are affected is decided before
 * anything moves, against the vault as it stands — see `planReferences`.
 *
 * Nothing is rewritten until every move has been made. Rewritten first, a
 * rename onto a name something else took in the meantime — a new note, a sync
 * pull — failed at the move and left every `[[A]]` reading `[[B]]`, the other
 * note. So the destinations are held (`reservedPaths`) against new files for
 * the whole of it, a move that fails anyway puts back the ones already made,
 * and only then are references rewritten: those in notes that stayed at their
 * own paths, those in notes that moved at their new ones.
 *
 * Moved notes are rewritten *after* moving for a reason of their own. Rewritten
 * first, a note that linked to itself changed its text
 * on the way out, so the tombstone left behind recorded the rewritten text's
 * hash — and the editor, which saves the buffer it still holds for the old path
 * once more as a rename lands, saved text whose hash no longer matched. A save
 * that does not match a tombstone resurrects it: the note came back under its
 * old name, on this device and every other. Moved with its text untouched, the
 * tombstone matches that save and it does nothing.
 */
export async function relocate(
  moves: ReadonlyMap<string, string>,
  /**
   * `onServer` is for a move the server has already made: see `moveHeld`.
   * `rewrite` says whose references may be rewritten, and `copies` which files
   * the moving notes have a copy of where they are going, by the name to use.
   */
  opts: { onServer?: boolean; rewrite?: (path: string) => boolean; copies?: ReadonlyMap<string, string> } = {},
): Promise<void> {
  if (!moves.size) return
  checkMoves(moves)
  await openSealedNotes()
  const plan = planReferences({ moves, copies: opts.copies })
  const landing = [...moves].filter(([from, to]) => from !== to).map(([, to]) => to)
  for (const to of landing) reservedPaths.add(to)
  try {
    const made: Array<[string, string]> = []
    try {
      // Deepest first, so a parent's move cannot take a child's source out from under it.
      for (const [from, to] of [...moves].sort((a, b) => b[0].length - a[0].length)) {
        await movePath(from, to, opts.onServer)
        made.push([from, to])
      }
    } catch (e) {
      for (const [from, to] of made.reverse()) await movePath(to, from, opts.onServer).catch(() => undefined)
      throw e
    }
  } finally {
    for (const to of landing) reservedPaths.delete(to)
  }
  await writePlanned(plan, opts.rewrite ?? (() => true), (path) => moves.get(path) ?? path)
}

/** Folders nothing may be deleted or moved out of just now, and why: see core/sharedactions.ts. */
const frozen = new Map<string, string>()

export function freezeFolder(dir: string, why: string): () => void {
  frozen.set(dir, why)
  return () => void frozen.delete(dir)
}

/** Why this file cannot be deleted or moved just now, if it can't. */
export function frozenReason(path: string): string | undefined {
  for (const [dir, why] of frozen) if (isWithin(path, dir)) return why
  return undefined
}

function refuseFrozen(path: string): void {
  const why = frozenReason(path)
  if (why) throw new Error(why)
}

/**
 * Paths a move in progress is going to — not files yet, but not free either.
 * A new note or attachment choosing a name passes over them.
 */
const reservedPaths = new Set<string>()

/**
 * Refuse a set of moves that could not all land, before any of them is made.
 *
 * `movePath` refuses a taken path too, but one at a time: a folder moved onto
 * one that already held an attachment of the same name had its links rewritten
 * and some of its notes moved before the one that collided threw, and was left
 * half in each place. Checked here, as a whole, nothing is touched unless every
 * file has somewhere to go.
 */
function checkMoves(moves: ReadonlyMap<string, string>): void {
  const landing = new Set<string>()
  for (const [from, to] of moves) {
    if (from === to) continue
    if (landing.has(to) || occupied(to) || reservedPaths.has(to)) {
      throw new Error(`"${to}" already exists.`)
    }
    landing.add(to)
  }
}

/** Move one note to `to`, taking every reference to it along. */
export async function relocateNote(from: string, to: string): Promise<void> {
  await relocate(new Map([[from, to]]))
}

/**
 * Told whenever a file changes path — a rename, a move between folders, a trip
 * to the trash and back.
 *
 * Anything that *records* a path rather than holding the file itself has to
 * follow it or go quietly stale, and the two things that do — the folder
 * templates, and whatever comes after them — live in modules that import this
 * one. So the notification goes this way rather than the import: `movePath` is
 * the single funnel every rename and move goes through, and a listener here
 * cannot be forgotten at one of its call sites.
 */
const moveListeners = new Set<(from: string, to: string) => void | Promise<void>>()

export function onPathMoved(fn: (from: string, to: string) => void | Promise<void>): () => void {
  moveListeners.add(fn)
  return () => moveListeners.delete(fn)
}

/**
 * Which note is which, for this session — a number that goes where the note
 * goes, and is never given to another.
 *
 * For whatever holds on to a note across a wait: a question sent to a model
 * with `A.md` in it can come back after `A` was renamed `B` and a new `A` made.
 * A path cannot tell those apart; this can. Numbered on first asking, carried
 * by every move (the trash and back included), and dropped when the file goes.
 */
let nextNoteId = 1
const idAt = new Map<string, number>()
const pathOfId = new Map<number, string>()

/** The note at `path`, as something that stays that note. Nothing if there is none. */
export function noteId(path: string): number | undefined {
  const f = files.get(path)
  if (!f || f.deleted) return undefined
  let id = idAt.get(path)
  if (id === undefined) {
    id = nextNoteId++
    idAt.set(path, id)
    pathOfId.set(id, path)
  }
  return id
}

/** Where the note `noteId` gave `id` to is now — nothing if it has gone. */
export function notePath(id: number): string | undefined {
  const at = pathOfId.get(id)
  return at && getEntry(at) && !isHidden(at) ? at : undefined
}

function dropId(path: string): void {
  const id = idAt.get(path)
  if (id === undefined) return
  idAt.delete(path)
  pathOfId.delete(id)
}

function carryId(from: string, to: string): void {
  dropId(to)
  const id = idAt.get(from)
  if (id === undefined) return
  idAt.delete(from)
  idAt.set(to, id)
  pathOfId.set(id, to)
}

/** Move a file to a new path, preserving history and sync bookkeeping. */
export async function movePath(from: string, to: string, onServer = false): Promise<void> {
  if (from === to) return
  if (!onServer) refuseFrozen(from)
  /*
   * Both paths locked, in one order, and the source read under them: read
   * before, a save still being made to it finished after the copy was taken,
   * so the note arrived without it and the edited source was then deleted.
   */
  const moved = await withPathLocks([from, to].sort(), () => moveHeld(from, to, onServer))
  if (!moved) return
  dropEntry(from)
  dropFromSearchIndex(from)
  releaseUrl(from)
  reindex(to)
  bump()
  for (const fn of moveListeners) await fn(from, to)
}

/**
 * `onServer`: the server has made this move already, so the file is not owed to
 * it at the new path and its going from the old one is not a delete to send. The
 * mark left at the old path says so: no record of what the server held there,
 * so a file found there is somebody's new one and is pulled, never removed.
 */
async function moveHeld(from: string, to: string, onServer: boolean): Promise<boolean> {
  const f = files.get(from)
  if (!f) return false
  /*
   * Never onto a file that is there. This wrote the moved file over whatever
   * held the path, and `moveNoteToFolder` never looked first — so dragging
   * `Home/Foo` into a `Work/` that had a `Foo` of its own replaced it, and the
   * next sync carried the loss to every other device. Every caller now finds a
   * free name before it gets here; this is so the next one to forget fails
   * loudly instead of deleting a note. A tombstone is not in the way: it is the
   * record of a file that has gone, and `restoreFromTrash` writes over one on
   * purpose.
   */
  if (occupied(to)) throw new Error(`Cannot move ${from}: ${to} already exists.`)
  // A move is a delete + create as far as any target is concerned, so the old
  // path gets a tombstone and the new one is owed to both — starting from the
  // record of whatever was last at that path, if anything was.
  const now = Date.now()
  const moved: VaultFile = onServer
    ? { ...f, path: to, folder: inheritedSync(to).folder }
    : {
        ...f,
        path: to,
        mtime: now,
        dirty: true,
        ...inheritedSync(to),
      }
  /*
   * Everything durable first, and only then believed — see `writeFile`. The
   * destination was once adopted before it was written, so a write that failed
   * left a `B.md` in memory that was nowhere on disk, in the way of a retry.
   * Should a later step fail, what was written is put back as it was.
   */
  const was = files.get(to)
  const gone = onServer ? { ...tombstoneOf(f), dirty: false, sync: {} } : tombstoneOf(f)
  await putFile(moved)
  // Told before the source's tombstone is, so another window moves the note's
  // identity to the new path rather than dropping it with the old one.
  onMove?.(from, to)
  try {
    await renameVersions(from, to)
    await putFile(gone)
  } catch (e) {
    await renameVersions(to, from).catch(() => undefined)
    if (was) await putFile(was)
    else await deleteFileRow(to)
    onMove?.(to, from)
    throw e
  }
  setFile(to, moved)
  carryId(from, to)
  setFile(from, gone)
  return true
}

interface Rewrite {
  from: number
  to: number
  insert: string
}

interface Planned {
  /** The text the plan was made from — written over only if it still is. */
  was: string
  text: string
}

/**
 * Anything that changes which note a name or path leads to: files moving, notes
 * arriving or taking new names (an arrival at a path already held is that note
 * with its new `aliases:`), and notes going.
 */
interface Change {
  moves?: ReadonlyMap<string, string>
  arrivals?: readonly Named[]
  departures?: ReadonlySet<string>
  /** For the notes in `moves`: files they name, and what to name instead. */
  copies?: ReadonlyMap<string, string>
}

/** The vault as it will be after `change`: what each name will mean, which paths there will be. */
function afterState(change: Change) {
  settleVault()
  const moves = change.moves ?? new Map<string, string>()
  const moved = (path: string) => moves.get(path) ?? path
  const arrivals = change.arrivals ?? []
  const gone = change.departures ?? new Set<string>()
  const arriving = new Set(arrivals.map((a) => a.path))
  const later: Named[] = notes.value
    .filter((e) => !arriving.has(e.path) && !gone.has(e.path))
    .map((e) => ({ path: moved(e.path), title: titleFromPath(moved(e.path)), aliases: e.aliases }))
  later.push(...arrivals)
  const paths = new Set([...pathSet.value].filter((p) => !gone.has(p)).map(moved))
  for (const a of arrivals) paths.add(a.path)
  return { later, titles: buildTitleIndex(later), paths }
}

/** A note's names, lowercased: its title and its aliases. */
function namesOf(path: string, aliases: readonly string[]): Set<string> {
  return new Set([titleFromPath(path), ...aliases].map((n) => n.trim().toLowerCase()))
}

/** A note as the name index sees it. */
function named(f: VaultFile): Named {
  return {
    path: f.path,
    title: titleFromPath(f.path),
    aliases: aliasesIn(parseFrontmatter(f.text ?? '').data.aliases),
  }
}

/**
 * The plan that keeps every link meaning what it does through `change` — or
 * nothing, when no name would change hands.
 *
 * One rule for everything that is not a move (`relocate` plans those itself):
 * a link that leads to one note now and would lead to a *different* note
 * afterwards is written as the path of the note it leads to now. A note made
 * or pulled in that sorts first would take a shared name; one deleted would
 * hand its name to the next; an alias added would take links from a note
 * later by path, and an alias removed would hand its links to the next note
 * with it. A link that would lead nowhere afterwards is left as it is.
 *
 * Checked cheaply first, since this is on the path of every save, pull and
 * delete: only when some name the change touches is one the index hands out
 * is the vault's name index rebuilt to compare, and only when that shows a
 * name changing hands are the notes read.
 */
function planChange(change: {
  arrivals?: readonly VaultFile[]
  departures?: readonly string[]
}): Plan | undefined {
  const arrivals = (change.arrivals ?? [])
    .filter((f) => f.kind === 'note' && !f.deleted && !isHidden(f.path))
    .map(named)
  const departures = new Set(
    (change.departures ?? []).filter((p) => !isHidden(p) && getEntry(p) !== undefined),
  )
  /*
   * One note coming, changing or going, and nobody else with any of its names:
   * no link can come to mean another note. By far the usual case, and the only
   * one that does not need the name index up to date.
   */
  if (arrivals.length + departures.size === 0) return undefined
  if (arrivals.length + departures.size === 1) {
    const path = arrivals[0]?.path ?? [...departures][0]
    const names = [...(arrivals[0]?.aliases ?? []), ...(getEntry(path)?.aliases ?? [])]
    if (!heldElsewhere(namesOf(path, names), path)) return undefined
  }
  settleVault()
  const index = titleIndex.value
  let touches = false
  for (const a of arrivals) {
    const had = getEntry(a.path)
    const now = namesOf(a.path, a.aliases)
    const was = had ? namesOf(a.path, had.aliases) : new Set<string>()
    for (const k of now) if (!was.has(k) && index.has(k) && index.get(k) !== a.path) touches = true
    for (const k of was) if (!now.has(k) && index.get(k) === a.path) touches = true
  }
  for (const p of departures) {
    for (const k of namesOf(p, getEntry(p)!.aliases)) if (index.get(k) === p) touches = true
  }
  if (!touches) return undefined
  const full: Change = { arrivals, departures }
  const after = afterState(full)
  for (const [k, p] of index) {
    const q = after.titles.get(k)
    if (q !== undefined && q !== p) return planReferences(full, after)
  }
  return undefined
}

interface Plan {
  notes: Map<string, Planned>
  /**
   * The same rewrite, for a note's text as it is now — decided against the
   * vault as it was when the plan was made, so a note edited while the plan
   * was being written can be planned again rather than skipped or overwritten.
   */
  rewrite: (path: string, text: string) => string | undefined
}

/**
 * The text every note should have once `moves` has happened, for the notes in
 * which a reference changes. Decided before anything moves, against the vault
 * as it stands, which is the only time the old paths still resolve.
 *
 * Which references are affected is decided by *resolving* them, not by
 * comparing their text with the old name — which was once the whole of the
 * rule, and wrong both ways. Renaming a note onto a name already taken sends it
 * to `Foo 2.md` while its links were rewritten to `[[Foo]]`, the note that was
 * already there; and of two notes both called `A`, `[[A]]` can only mean one,
 * yet renaming the *other* rewrote it too.
 *
 * Each is rewritten in the shape it was written in, so a rename does not change
 * how somebody chose to link:
 *
 *  - **A path from the vault root** stays one, with or without its `.md`, and
 *    changes only if the file moved.
 *  - **A path relative to the note** stays relative — worked out again from
 *    wherever the note now is, so a note moved to another folder does not point
 *    its `![](img.png)` at a file that is not there. Nothing it could name from
 *    there, it becomes a path from the root.
 *  - **A name alone** — a note's title, a file's name — changes only if the name
 *    did. A new title another note already has is written as a path: `[[B]]`
 *    would mean whichever of the two the index prefers, and a path cannot land
 *    on the wrong note.
 *  - **A link that arrived through `aliases:`** is left as it is, since the alias
 *    is written in the note and goes where the note goes.
 *  - **Any link by name that would mean a different note afterwards** — a title
 *    two notes share goes to the first by path, so a move, or a note arriving
 *    in `arrivals`, can hand it over — is written as the path of the note it
 *    meant, whether or not that note is one of the ones moving.
 *
 * Headings, display text and embeds come through unchanged; a markdown link's
 * width suffix too.
 */
function planReferences(change: Change, after = afterState(change)): Plan {
  const titles = titleIndex.value
  const paths = pathSet.value
  const moves = change.moves ?? new Map<string, string>()
  const moved = (path: string) => moves.get(path) ?? path
  const { later, titles: titlesAfter, paths: pathsAfter } = after

  /* How many notes will have each title, once everything has moved. */
  const titleCount = new Map<string, number>()
  for (const e of later) {
    const t = e.title.toLowerCase()
    titleCount.set(t, (titleCount.get(t) ?? 0) + 1)
  }
  const nameFor = (to: string) =>
    (titleCount.get(titleFromPath(to).toLowerCase()) ?? 0) > 1
      ? to.replace(/\.md$/i, '')
      : titleFromPath(to)

  /**
   * A file whose name shared folders have a say in: one copied to the side the
   * note is moving to, or one in the shared folder the note is in, which goes
   * by its path in that folder. Nothing for any other.
   */
  const retargetShared = (ref: string, notePath: string): { to: string | undefined } | undefined => {
    const shared = sharedHolding(notePath)
    const copies = moves.has(notePath) && change.copies?.size ? change.copies : undefined
    if (!shared && !copies) return undefined
    const said = (name: string) => ({ to: name === ref ? undefined : name })
    const copy = copies?.get(resolveEmbed(ref, notePath) ?? '')
    if (copy !== undefined) return said(copy)
    const at = shared && joinPath(shared.path, decodeLinkPath(ref))
    if (!at || files.get(at)?.kind !== 'attachment' || files.get(at)!.deleted) return undefined
    const to = moved(at)
    const stays = isWithin(moved(notePath), shared.path) && isWithin(to, shared.path)
    return said(stays ? nameWithin(shared, to) : to)
  }

  /** A file named by its path, from the root or from the note, or by its name. */
  const retargetFile = (ref: string, notePath: string, newDir: string): string | undefined => {
    const bare = ref.trim()
    if (!bare) return undefined
    const inShared = retargetShared(bare, notePath)
    if (inShared) return inShared.to
    const fromRoot = normPath(bare)
    if (paths.has(fromRoot)) {
      const to = moved(fromRoot)
      return to === fromRoot ? undefined : to
    }
    const oldDir = dirname(notePath)
    const fromNote = joinPath(oldDir, bare)
    if (oldDir && paths.has(fromNote)) {
      const to = moved(fromNote)
      const again = newDir && to.startsWith(`${newDir}/`) ? to.slice(newDir.length + 1) : to
      return again === bare ? undefined : again
    }
    const found = resolveEmbed(bare, notePath)
    if (found && basename(bare).toLowerCase() === basename(found).toLowerCase()) {
      const to = moved(found)
      return basename(to) === basename(found) ? undefined : basename(to)
    }
    return undefined
  }

  /** Where a wikilink should point: a note by path or name, or a file. */
  const retargetWiki = (l: WikiLink, notePath: string, newDir: string): string | undefined => {
    const t = l.target.trim()
    // `[[#Heading]]` is this note, wherever it goes.
    if (!t) return undefined
    const inShared = retargetShared(t, notePath)
    if (inShared) return inShared.to
    const at = resolveTarget(t, titles, paths)
    if (!at) return retargetFile(t, notePath, newDir)
    return retargetNote(t, at)
  }

  /** Where a name or path that leads to the note at `at` should lead instead. */
  const retargetNote = (t: string, at: string): string | undefined => {
    const to = moved(at)
    const np = normPath(t)
    if (np === at) return to === at ? undefined : to
    // A path without `.md` — but at the root that is the title too, so it is read as one.
    if (`${np}.md` === at && np.includes('/')) {
      return to === at ? undefined : to.replace(/\.md$/i, '')
    }
    // Reached by name — the note's title, or one of its `aliases:`.
    const byTitle = t.toLowerCase() === titleFromPath(at).toLowerCase()
    if (byTitle && titleFromPath(to) !== titleFromPath(at)) return nameFor(to)
    /*
     * Still the same note afterwards, or pinned to it by its path. A name two
     * notes share means the first by path, so a move — of this note or another
     * — or a new note can hand it to a different one; wherever that would
     * happen the link is written as the path of the note it meant.
     */
    const then = resolveTarget(t, titlesAfter, pathsAfter)
    // Leading nowhere afterwards is not leading somewhere else: that is left be.
    if (then === undefined || then === to) return undefined
    /*
     * At the root a note's path without `.md` is its title, which leads to the
     * next note of that name once this one has gone; with it, only this one.
     */
    return to.includes('/') ? to.replace(/\.md$/i, '') : to
  }

  const rewrite = (path: string, was: string): string | undefined => {
    const newDir = dirname(moved(path))
    const regions = codeRegions(was)
    const edits: Rewrite[] = []
    for (const l of scanWikiLinks(was, regions)) {
      const target = retargetWiki(l, path, newDir)
      if (target === undefined) continue
      /*
       * Through the one writer the syntax has. Renamed to `C# Notes`, a link
       * written out by hand as `[[C# Notes]]` is the note `C` and its heading
       * `Notes`, so every link to the note pointed somewhere else afterwards.
       */
      const insert = formatWikiLink({ target, anchor: l.anchor, alias: l.alias, embed: l.embed })
      edits.push({ from: l.from, to: l.to, insert })
    }
    /*
     * A conversation's scope names a note too — `source: "links:Work/Name"` —
     * and is kept pointing at it the same way a link is.
     */
    const scope = /^source:.*$/m.exec(was.startsWith('---') ? was : '')
    const fm = scope ? parseFrontmatter(was) : undefined
    const rule = fm && typeof fm.data.source === 'string' ? noteScope(fm.data.source) : undefined
    if (scope && fm && rule && scope.index < fm.bodyStart) {
      const at = resolveTarget(rule.title, titles, paths)
      const target = at && retargetNote(rule.title, at)
      if (target) {
        const insert = `source: ${quoteRule(noteScopeRule(rule.kind, target))}`
        edits.push({ from: scope.index, to: scope.index + scope[0].length, insert })
      }
    }
    for (const l of scanMdLinks(was, regions)) {
      const url = l.url.trim()
      if (!url || /^[a-z]+:/i.test(url)) continue
      const [bare] = splitSizeFragment(decodeLinkPath(url))
      const [, width] = splitSizeFragment(l.url)
      const next = retargetFile(bare, path, newDir)
      if (next === undefined) continue
      // Encoded the way every address is — see `encodeLinkPath`.
      edits.push({
        from: l.urlFrom,
        to: l.urlTo,
        insert: encodeLinkPath(next) + (width ? `#w=${width}` : ''),
      })
    }
    if (!edits.length) return undefined
    // Right to left, so earlier offsets stay valid.
    let text = was
    for (const ed of edits.sort((a, b) => b.from - a.from)) {
      text = `${text.slice(0, ed.from)}${ed.insert}${text.slice(ed.to)}`
    }
    return text
  }

  const planned = new Map<string, Planned>()
  for (const f of files.values()) {
    if (f.kind !== 'note' || f.deleted || !f.text) continue
    // What the note says: an encrypted note's links are in its decrypted body.
    const was = viewOf(f)
    const text = rewrite(f.path, was)
    if (text !== undefined) planned.set(f.path, { was, text })
  }
  return { notes: planned, rewrite }
}

/**
 * Write the planned texts of the notes `which` picks, at the path `where` says
 * each now has — over the text the plan was made from, and nothing else.
 *
 * The check comes after the last `await` and before the write, with nothing in
 * between. It came before hashing once, so an edit saved while the hash was
 * being worked out was checked for too early and then written over: `see [[A]]
 * plus my edit` became `see [[B]]`. A note that has changed is planned again from
 * what it says now, so it keeps both the edit and the rewrite.
 */
async function writePlanned(
  plan: Plan,
  which: (path: string) => boolean,
  where: (path: string) => string,
): Promise<void> {
  let wrote = false
  for (const [path, first] of plan.notes) {
    if (!which(path)) continue
    const at = where(path)
    let { was, text } = first
    // Bounded, so a note being rewritten continuously cannot hold this forever.
    for (let tries = 0; tries < 8; tries++) {
      /*
       * Hashed before the lock, for a plain note, so the lock is held for as
       * short a time as it can be. An encrypted note is encrypted under the
       * lock instead: what it stores depends on its body as it is then.
       */
      const plainHash = isSealed(files.get(at)) ? undefined : await hashText(text)
      // Checked, written and made durable under the note's lock, one note at a time.
      const done = await withPathLock(at, async () => {
        const f = files.get(at)
        if (!f || f.deleted) return true
        /*
         * Not into a note an importer owns. It rewrites its links itself, from
         * the current names, every run (docs/calendar-contacts.md §6.4) — and a
         * file that no longer matches what it last wrote is one it takes to be
         * edited by hand and never updates again (§6.2). Renaming one contact
         * rewrote her name into every meeting she was in, and froze all of
         * them. Checked here, under the lock, because every rewrite — a
         * rename, a move, a pinned shared name, an attachment's new name —
         * comes through here; and off the index, which every write to the file
         * refreshes, rather than by parsing each note in the plan again.
         */
        if (indexMap.get(at)?.source !== undefined) return true
        if (viewOf(f) !== was) return false
        const open = plainFor(f) !== undefined
        let stored = text
        let hash = plainHash
        if (isSealed(f) || hash === undefined) {
          try {
            stored = await storedFromView(f, text)
          } catch {
            // Locked while this ran: the note keeps its links, as one locked throughout would.
            return true
          }
          hash = await hashText(stored)
        }
        await writeFile({ ...f, text: stored, hash, size: stored.length, mtime: Date.now(), dirty: true })
        if (open) rememberPlain(at, hash, text)
        reindex(at)
        wrote = true
        return true
      })
      if (done) break
      const now = files.get(at)
      was = now ? viewOf(now) : ''
      const again = plan.rewrite(path, was)
      if (again === undefined) break
      text = again
    }
  }
  if (wrote) bump()
}

/**
 * What to store for a note whose view (`viewOf`) is now `text`: encrypted
 * again if it was decrypted, and for one that is not, the new front matter
 * over the body as stored. Only ever called holding the note's lock.
 */
async function storedFromView(f: VaultFile, text: string): Promise<string> {
  if (!isSealed(f)) return text
  if (plainFor(f) !== undefined) return sealText(text)
  const stored = f.text ?? ''
  return text + stored.slice(viewOf(f).length)
}

/**
 * Rename an attachment, repointing every note that used it.
 *
 * A file's name is part of how a note reads — `![[receipt-2026-08.pdf]]` says
 * something `![[IMG_0421.pdf]]` does not — so renaming has to be as safe as
 * renaming a note is. Every reference is rewritten in the shape it was written
 * in: a bare filename stays a bare filename, a path relative to the note stays
 * relative, and a full vault path stays full. Anything else would work but
 * would quietly rewrite how someone had chosen to link.
 */
export async function renameAttachment(path: string, newName: string): Promise<string> {
  const f = files.get(path)
  if (!f || f.kind !== 'attachment') return path
  const dir = dirname(path)
  const ext = extname(path)
  let name = safeSegment(newName.trim())
  if (!name) return path
  // Typing a name without its extension is the normal case; keep the old one
  // rather than producing a file the OS no longer knows how to open.
  if (!extname(name) && ext) name = `${name}${ext}`

  let dest = joinPath(dir, name)
  let n = 2
  while (occupied(dest) && dest !== path) dest = joinPath(dir, numberedFile(name, n++))
  if (dest === path) return path

  await relocate(new Map([[path, dest]]))
  return dest
}

/**
 * Soft-delete. The file is moved to .backstage/trash rather than removed, so a
 * delete is always recoverable and never races a concurrent edit on another
 * device into data loss.
 */
export async function deleteNote(path: string): Promise<void> {
  const f = files.get(path)
  if (!f) return
  if (f.kind === 'note') {
    await pushVersion({
      path,
      at: Date.now(),
      text: f.text ?? '',
      hash: f.hash,
      reason: 'delete',
      device: localDeviceName(),
    })
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  let dest = joinPath(TRASH, `${stamp}--${basename(path)}`)
  let n = 2
  while (files.has(dest)) dest = joinPath(TRASH, `${stamp}--${n++}--${basename(path)}`)
  // Its links stay its own: a name it shared goes to the next note, and they must not.
  const plan = planChange({ departures: [path] })
  await movePath(path, dest)
  if (plan) await writePlanned(plan, () => true, (p) => p)
}

export async function restoreFromTrash(trashPath: string, to?: string): Promise<string> {
  const name = trashDisplayName(trashPath)
  const target = to ?? name
  let dest = target
  let n = 2
  // Counted in the folder it is going back to, which a counter built from the
  // bare name dropped — and inside the length budget, which it ran past.
  const nameFor = collisionNamesFor(trashPath, basename(target))
  /*
   * Only a file that is actually there counts as being in the way. Deleting
   * something leaves a tombstone at the path it came from — the row that tells
   * sync the remote copy has to go — and treating that as occupied meant a
   * note deleted and restored came back as "Note 2", every time, with nothing
   * called "Note" anywhere for it to have collided with.
   */
  while (occupied(dest)) dest = joinPath(dirname(target), nameFor(n++))
  const f = files.get(trashPath)
  // Back under a name another note may have now — see `planChange`.
  const plan = f && planChange({ arrivals: [{ ...f, path: dest }] })
  await movePath(trashPath, dest)
  if (plan) await writePlanned(plan, (p) => p !== dest, (p) => p)
  return dest
}

/**
 * Soft-delete any vault file. Attachments go the same way notes do — into
 * `.backstage/trash/`, recoverable, and only really gone once you say so.
 */
export async function deleteFile(path: string): Promise<void> {
  return deleteNote(path)
}

/** True for anything sitting in Deleted, at the trash's address or its old one. */
export function isTrashed(path: string): boolean {
  return path.startsWith(`${TRASH}/`) || path.startsWith(`${LEGACY_BACKSTAGE}/trash/`)
}

/**
 * What a trashed file was called. The timestamp that makes its trash path
 * unique is bookkeeping, not part of the name anyone gave it.
 */
export function trashDisplayName(path: string): string {
  return basename(path).replace(/^\d{4}-\d{2}-\d{2}T[\d-]+--(?:\d+--)?/, '')
}

/**
 * What a deleted thing is called on screen.
 *
 * A note goes by its title everywhere else in the app, so it goes by its title
 * here too — the `.md` is how the file is stored, not what the note is called,
 * and a list that shows one row as "Groceries" and the next as "Groceries.md"
 * is showing the same thing two ways. A deleted *file* keeps its extension,
 * which is its name and half of what says which file it was.
 */
export function trashTitle(path: string): string {
  return trashDisplayName(path).replace(/\.md$/i, '')
}

/**
 * Everything in Deleted, newest first.
 *
 * A computed rather than a plain function, and it reads `revision` like every
 * other derived signal here. As a bare function wrapped in a `computed()` by
 * its caller it had no dependencies at all, so the signal settled after its
 * first read and never recomputed: deleting something removed the file but
 * left the row on screen, which looked exactly like a delete that did nothing.
 */
export const trashFiles = computed<VaultFile[]>(() => {
  revision.value
  const out: VaultFile[] = []
  for (const f of files.values())
    if (!f.deleted && isTrashed(f.path)) out.push(f)
  return out.sort((a, b) => b.mtime - a.mtime)
})

export function trashItems(): VaultFile[] {
  return trashFiles.value
}

/**
 * Permanently delete one file out of Deleted.
 *
 * A tombstone, not a straight drop from the local database: the remote still
 * has the file, and forgetting it here would only mean the next sync pulled it
 * back down. The tombstone is what tells sync to remove the remote copy too,
 * and it disappears once that has happened — the same route a move takes for
 * the path it leaves behind.
 */
export async function purge(path: string): Promise<void> {
  if (!files.has(path)) return
  await tombstone(path)
}

/** Permanently delete everything in Deleted. Returns how many went. */
export async function emptyTrash(): Promise<number> {
  const doomed = trashFiles.value.map((f) => f.path)
  for (const p of doomed) await tombstone(p)
  return doomed.length
}

/**
 * Mark a path as deleted. The row stays until the sync engine confirms the
 * remote has dropped it too, which is what stops a delete from bouncing back.
 */
export async function tombstone(path: string): Promise<void> {
  refuseFrozen(path)
  const done = await withPathLock(path, () => tombstoneHeld(path))
  if (!done) return
  dropEntry(path)
  dropFromSearchIndex(path)
  releaseUrl(path)
  bump()
}

/**
 * Take back a note that was made and never written in — see core/provisional.ts.
 *
 * Not `deleteNote`: there is nothing in it to recover, so it does not go to
 * Deleted and leaves no version behind. A note nobody wrote in is a note that
 * was never really there, and a Deleted list that filled up with empty Untitleds
 * every time somebody changed their mind would be a list nobody reads.
 *
 * Only while it still holds exactly the bytes it was made with (`hash`), checked
 * under the note's lock: an edit that got in first — a save, a sync pull, a task
 * ticked from a list — means it is not untouched any more, and it stays.
 *
 * A tombstone rather than dropping the row, so a sync that already sent it up
 * takes it back down; one that never did just forgets it. Resolves to whether it
 * went.
 */
export async function discardUntouched(path: string, hash: string): Promise<boolean> {
  if (frozenReason(path)) return false
  // Its name goes back to whatever else may carry it, as it would on a delete.
  const plan = planChange({ departures: [path] })
  const done = await withPathLock(path, async () => {
    const f = files.get(path)
    if (!f || f.deleted || f.kind !== 'note' || f.hash !== hash) return false
    return tombstoneHeld(path)
  })
  if (!done) return false
  dropEntry(path)
  dropFromSearchIndex(path)
  releaseUrl(path)
  bump()
  if (plan) await writePlanned(plan, () => true, (p) => p)
  return true
}

/**
 * Sync-engine hook: forget that one target ever held these files, so that it is
 * sent them again. The answer "keep mine" to files that went missing there; see
 * `SyncEngine.answerMissing`.
 */
export async function forgetRecord(paths: readonly string[], slot: SyncSlot): Promise<void> {
  for (const path of paths) {
    await withPathLock(path, async () => {
      const f = files.get(path)
      if (!f || f.deleted) return
      const next: VaultFile =
        slot === 'folder' ? { ...f, folder: undefined } : { ...f, dirty: true, sync: {} }
      await putFile(next)
      setFile(path, next)
    })
  }
  bump()
}

/** `tombstone`, for a caller already holding the path's lock. */
async function tombstoneHeld(path: string): Promise<boolean> {
  const f = files.get(path)
  if (!f) return false
  const next = tombstoneOf(f)
  // Durable before adopted, for the reason spelled out over `writeFile`: a
  // tombstone only in memory is a note that comes back on the next reload.
  await putFile(next)
  setFile(path, next)
  return true
}

/** The record a file leaves behind at its path when it goes. */
function tombstoneOf(f: VaultFile): VaultFile {
  const now = Date.now()
  return {
    ...f,
    text: undefined,
    blob: undefined,
    size: 0,
    deleted: true,
    deletedAt: now,
    mtime: now,
    dirty: true,
  }
}

/**
 * Sync-engine hook: one target has honoured the tombstone.
 *
 * The row only goes when *nothing* still owes the deletion. With a folder
 * attached, a note deleted here has to disappear from two places, and they
 * finish at different times — dropping the row on the first would leave the
 * second with no record that the file was ever deleted, so the next run there
 * would read the file still sitting on disk as something a device had created
 * and pull it straight back into the vault.
 */
export async function forget(path: string, slot: SyncSlot = 'cloud'): Promise<void> {
  const plan = await withPathLock(path, async () => {
    const f = files.get(path)
    // An edit beats a delete: one saved since the engine decided is kept.
    if (f && !f.deleted && pendingFor(f, slot)) return undefined
    const plan = f && !f.deleted ? planChange({ departures: [path] }) : undefined
    const cleared: VaultFile | undefined = f
      ? slot === 'folder'
        ? { ...f, folder: undefined }
        : { ...f, dirty: false, sync: {} }
      : undefined

    if (cleared?.deleted && pendingFor(cleared, slot === 'folder' ? 'cloud' : 'folder')) {
      // Still owed elsewhere. Keep the tombstone; this target is simply done.
      await putFile(cleared)
      setFile(path, cleared)
      return undefined
    }

    dropFile(path)
    dropEntry(path)
    dropFromSearchIndex(path)
    await deleteFileRow(path)
    releaseUrl(path)
    bump()
    return plan
  })
  if (plan) await writePlanned(plan, () => true, (p) => p)
}

/**
 * Sync-engine hook: one target says this file was deleted somewhere else, and
 * we have nothing newer to argue with.
 *
 * With a single target that is simply `forget`. With two it is the moment a
 * deletion has to be *replicated*, and forgetting instead is how a delete comes
 * undone: delete a note on your phone, and the cloud run here accepts it while
 * the same note is still sitting in the connected folder on disk. Drop the row
 * and the next folder sweep reads that file as something new, pulls it back in,
 * and the next cloud run pushes it to the phone again — the note reappears
 * everywhere, and it keeps reappearing.
 *
 * So the deletion becomes a tombstone owed to the other target, which removes
 * its copy and finishes the job. Only when the other target never held the file
 * is there nothing left to say.
 */
export async function acceptDeletion(path: string, slot: SyncSlot): Promise<void> {
  const f = files.get(path)
  if (!f) return
  const other: SyncSlot = slot === 'folder' ? 'cloud' : 'folder'
  if (metaFor(f, other).baseHash === undefined) return forget(path, slot)

  const plan = await withPathLock(path, async () => {
    const f = files.get(path)
    // Gone already, or edited since the engine decided: an edit beats a delete.
    if (!f || (!f.deleted && pendingFor(f, slot))) return undefined
    const plan = f.deleted ? undefined : planChange({ departures: [path] })
    const now = Date.now()
    const next: VaultFile = {
      ...f,
      text: undefined,
      blob: undefined,
      size: 0,
      deleted: true,
      deletedAt: now,
      mtime: now,
      // Owed to `other`, and settled with `slot` — which has, after all, just
      // told us the file is already gone there.
      dirty: other === 'cloud',
      sync: other === 'cloud' ? f.sync : {},
      folder: other === 'folder' ? f.folder : undefined,
    }
    await putFile(next)
    setFile(path, next)
    dropEntry(path)
    dropFromSearchIndex(path)
    releaseUrl(path)
    bump()
    return plan
  })
  if (plan) await writePlanned(plan, () => true, (p) => p)
}

/* ------------------------------------------------------------- attachments */

export async function addAttachment(
  blob: Blob,
  path: string,
): Promise<string> {
  const wanted = normPath(path)
  const dot = wanted.lastIndexOf('.')
  const base = dot > 0 ? wanted.slice(0, dot) : wanted
  const ext = dot > 0 ? wanted.slice(dot) : ''
  /*
   * Hashed first, and the name chosen and written in one step after. Chosen
   * before the hash, two files pasted together with one name — two `image.png`s
   * from the clipboard, two camera shots in the same second — both got it, and
   * one replaced the other.
   */
  const hash = await hashBlob(blob)
  const { path: dest } = await claimPath(
    dirname(wanted),
    (n) => (n === 1 ? wanted : `${base}-${n}${ext}`),
    // Not over a deleted file's row either: that row is how sync removes it remotely.
    (p) => files.has(p),
    async (dest) => {
      const now = Date.now()
      await writeFile({
        path: dest,
        kind: 'attachment',
        blob,
        mime: blob.type || mimeForPath(dest),
        size: blob.size,
        hash,
        mtime: now,
        ctime: now,
        dirty: true,
        sync: {},
      })
    },
  )
  bump()
  return dest
}

/** Object URLs for attachments, created on demand and reused. */
const urlCache = new Map<string, string>()

export function attachmentUrl(path: string): string | undefined {
  const hit = urlCache.get(path)
  if (hit) return hit
  const f = files.get(path)
  if (!f?.blob) return undefined
  const url = URL.createObjectURL(f.blob)
  urlCache.set(path, url)
  return url
}

function releaseUrl(path: string) {
  const u = urlCache.get(path)
  if (u) {
    URL.revokeObjectURL(u)
    urlCache.delete(path)
  }
}

export function releaseAllUrls() {
  for (const u of urlCache.values()) URL.revokeObjectURL(u)
  urlCache.clear()
}

/* -------------------------------------------------------------- .backstage */

/**
 * Read a JSON file from the vault's folder. Returns undefined if absent or
 * corrupt. Until a vault from before the rename has been moved across, a file
 * that is only at the old address is read from there (core/legacy.ts).
 */
export async function readBackstage<T>(name: string): Promise<T | undefined> {
  const path = joinPath(BACKSTAGE, name)
  const live = async (p: string) => {
    const f = files.get(p) ?? (await getFile(p))
    return f && !f.deleted ? f : undefined
  }
  const old = legacyFor(path)
  const f = (await live(path)) ?? (old ? await live(old) : undefined)
  if (!f?.text) return undefined
  try {
    return JSON.parse(f.text) as T
  } catch {
    return undefined
  }
}

/** Write a JSON file into the vault's folder. Synced like any other file, hidden in UI. */
export async function writeBackstage(name: string, value: unknown): Promise<void> {
  await writeBackstageText(name, JSON.stringify(value, null, 2))
}

/**
 * Write a text file into the vault's folder, replacing whatever is there.
 *
 * Stored the way sync will bring it back on another device: markdown, plain
 * text and JSON as text, anything else (the recovery kit's `.py` and `.html`)
 * as bytes. Written as anything else, a pull would turn it into the other kind
 * and every device would see a change that was not one.
 */
export async function writeBackstageText(name: string, text: string): Promise<void> {
  const path = joinPath(BACKSTAGE, name)
  const asText = isNotePath(path) || path.endsWith('.json')
  const blob = asText ? undefined : new Blob([text], { type: mimeForPath(path) })
  const hash = blob ? await hashBlob(blob) : await hashText(text)
  // Compared and merged with the file as it is under its lock, like any other write.
  await withPathLock(path, async () => {
    const existing = files.get(path)
    if (existing && !existing.deleted && existing.hash === hash) return
    const now = Date.now()
    const common = {
      path,
      mtime: now,
      ctime: existing?.ctime ?? now,
      dirty: true,
      sync: existing?.sync ?? {},
      folder: existing?.folder,
    }
    await writeFile(
      blob
        ? { ...common, kind: 'attachment', blob, mime: blob.type, size: blob.size, hash }
        : { ...common, kind: 'note', text, mime: mimeForPath(path), size: text.length, hash },
    )
  })
}

/* ------------------------------------------------------------------ search */

export interface SearchHit {
  entry: NoteIndexEntry
  score: number
  /** A snippet with the match, for the result row. */
  snippet: string
}

/**
 * Substring search over titles and bodies. Deliberately not fuzzy: exact
 * substring matching is far more predictable to use than fuzzy ranking, and a
 * word you know is in a note is a word that finds it.
 *
 * The scan below is the whole of the behaviour — what matches, what it scores,
 * what the snippet says. The index only decides *which notes it runs over*, and
 * answers that question with exactly the notes the scan would have kept. See
 * `searchScope`.
 */
export function search(query: string, limit = 200): SearchHit[] {
  const q = query.trim().toLowerCase()
  if (!q) return []
  const terms = q.split(/\s+/).filter(Boolean)
  const hits: SearchHit[] = []
  for (const e of searchScope(terms)) {
    const f = files.get(e.path)
    const { text, secrets } = f ? searchView(f) : { text: '', secrets: [] }
    const body = text.toLowerCase()
    const title = e.title.toLowerCase()
    let score = 0
    let snipAt = -1
    let snipLen = 0
    let ok = true
    /** Computed at most once per note, and only when there is a snippet to cut. */
    let prose = -1
    for (const t of terms) {
      const inTitle = title.includes(t)
      const at = body.indexOf(t)
      if (!inTitle && at < 0) {
        ok = false
        break
      }
      if (inTitle) score += title === t ? 100 : title.startsWith(t) ? 40 : 20
      if (at >= 0) {
        score += 5
        if (snipAt < 0) {
          if (prose < 0) prose = proseStart(text)
          /*
           * Looked for again from where the note's own prose starts, because
           * the first hit is so often the `# Heading` the title was taken
           * from — and a snippet of the title is a snippet of the bold line
           * directly above it. Staying unset when the word appears nowhere
           * else is the point: the row falls back to its excerpt rather than
           * showing a snippet with nothing marked in it.
           */
          const pa = body.indexOf(t, prose)
          if (pa >= 0) {
            snipAt = pa
            // This term's length, not the first term's: the window is sized
            // for the word it is centred on.
            snipLen = t.length
          }
        }
      }
    }
    if (!ok) continue
    // Recency is a mild tiebreaker, never enough to outrank a title match.
    score += Math.max(0, 10 - (Date.now() - e.mtime) / (86_400_000 * 30))
    hits.push({
      entry: e,
      score,
      snippet: snippetAt(text, snipAt, snipLen, Math.max(prose, 0), secrets),
    })
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit)
}

/**
 * The notes a query has to be scored against.
 *
 * Every note, until the index can narrow it — which it can as soon as it has
 * been built, and it is built here, on the first search of a session. The order
 * is the one `notes` is already in, newest first, because the sort that ranks
 * the hits is stable and two notes scoring the same should come out in the
 * order they always did.
 */
function searchScope(terms: string[]): NoteIndexEntry[] {
  /*
   * Read even when the index answers without it.
   *
   * `search` is called from computed signals, and a computed only recomputes
   * when something it *read* has changed. The scan used to read `notes` — and
   * so `revision` — on every call; narrowing to a handful of paths would have
   * quietly cost the search box its dependency on the vault, and left results
   * frozen at whatever the first search of a session returned.
   */
  revision.value
  // Somebody is searching, so build the index if this vault is big enough to
  // want one. It will not be ready for this query and is not waited for; this
  // one reads everything.
  warmSearchIndex()
  /*
   * A term in a quarter of the vault is not a filter, and the index is told
   * not to bother building a set to prove it — the scan reads those notes
   * either way, and paying to enumerate them first is how an index makes a
   * search slower than no index at all.
   */
  const paths = searchCandidates(terms, Math.max(64, notes.value.length >> 2))
  if (!paths) return notes.value
  /*
   * Filtered out of `notes` rather than assembled from the paths, which costs
   * one set lookup per note and buys two things: backstage stays hidden and
   * newest stays first, both because they already are in the list this walks.
   * Sorting a rebuilt list would be the same answer for more work, and would
   * be a second place for "what order do results come in" to be decided.
   */
  return notes.value.filter((n) => paths.has(n.path))
}

/** Where a note's own prose starts: past frontmatter, and past its heading. */
function proseStart(text: string): number {
  const { bodyStart } = parseFrontmatter(text)
  // Only a heading that opens the note — a later one is prose you scrolled to.
  const m = /^[ \t]*#{1,6}[ \t]+[^\n]*\n?/.exec(text.slice(bodyStart))
  return bodyStart + (m ? m[0].length : 0)
}

/**
 * The bit of a note around the match, for the result row to show instead of
 * the opening line.
 *
 * Cleaned the way an excerpt is cleaned. The window is cut out of the raw
 * file, so without this it arrives carrying whatever markdown happened to be
 * around the word — `**`, backticks, a `#` from a heading, the brackets of a
 * wikilink — which is noise in a one-line preview and nothing the reader
 * typed. Empty when the match was in the title alone: there is no body
 * position to centre on, and the row falls back to its usual excerpt.
 *
 * `from` is the floor for the leading context. Without it the 40 characters
 * of run-up walk straight back out of the prose and into the frontmatter and
 * heading the match was deliberately found past.
 *
 * `secrets` are the stretches that came from inline secrets
 * (docs/encryption.md §5.2): a match inside one says only that, and one
 * passing through the window shows as a padlock.
 */
function snippetAt(text: string, at: number, len: number, from = 0, secrets: SecretRange[] = []): string {
  if (at < 0) return ''
  if (secrets.some(([a, b]) => a <= at && at < b)) return `${SECRET_MARK} Match in encrypted text`
  /*
   * A short run-up on purpose. The list pane is narrow — around forty
   * characters of preview before it ellipsises, shared with the date — so
   * every character spent ahead of the match is a character of risk that the
   * word you searched for is the one clipped off the end.
   */
  let start = Math.max(from, at - 20)
  // And never opening mid-word: "…e it is easier" reads as a typo.
  if (start > from) {
    const sp = text.indexOf(' ', start)
    if (sp >= 0 && sp < at) start = sp + 1
  }
  const end = Math.min(text.length, at + len + 80)
  let window = ''
  let p = start
  for (const [a, b] of secrets) {
    if (b < start || a > end) continue
    window += text.slice(p, Math.max(p, a)) + ` ${SECRET_MARK} `
    p = Math.max(p, Math.min(b, end))
  }
  window += text.slice(p, end)
  const clean = stripInline(window.replace(/^#{1,6}\s+/gm, ''))
  if (!clean) return ''
  return `${start > from ? '…' : ''}${clean}${end < text.length ? '…' : ''}`
}

/* ------------------------------------------------------------------ detach */

/**
 * Make an imported note yours: take out `source:` and `uid:`, and leave the
 * rest exactly as the importer wrote it. False when there was nothing to take.
 *
 * Both keys, not only the one that locks the note. `source:` is what the
 * importer checks before it touches a file again, so with it gone the file is
 * left alone for good — and a `uid:` left behind would be the importer's
 * identity for an event on a note it no longer owns, one careless match away
 * from being claimed back.
 *
 * Read and written under the note's lock, from the text as it is then: the
 * importer is the likeliest thing to be rewriting this file at the moment the
 * button is pressed, and the version that arrived is the one to detach.
 */
export async function detachNote(path: string): Promise<boolean> {
  return editNote(path, (text) => {
    const next = withoutOwner(text)
    return next === text ? undefined : next
  })
}

/**
 * The note's text with the importer's two keys taken out — what Detach writes,
 * and what an old version of a detached note is restored as: restored with
 * them, it would be the importer's again, and a second file claiming the
 * record the importer has since written afresh.
 *
 * Text nothing owns comes back as it was. `source:` alone is a conversation's
 * scope or a clipping's page (see `externalSource`), and is not the
 * importer's to take.
 */
export function withoutOwner(text: string): string {
  if (externalSource(parseFrontmatter(text).data) === undefined) return text
  let next = text
  for (const key of ['source', 'uid']) {
    // Every copy of the key: a block that says `source:` twice is still
    // owned by whichever one a reader believes.
    for (let prev = ''; prev !== next; ) {
      prev = next
      next = removeProperty(next, key)
    }
  }
  return next
}

/* ------------------------------------------------------------------- tasks */

/**
 * Tick a task from a list. False when the note it lives on will not have it —
 * a note whose own properties say it is read-only, or one an importer owns,
 * which the list has no other way to know.
 */
export async function toggleTask(path: string, line: number, expect?: string): Promise<boolean> {
  return editTaskLine(path, line, expect, (l) => {
    const m = /^(\s*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\].*)$/.exec(l)
    return m ? `${m[1]}${m[2] === ' ' ? 'x' : ' '}${m[3]}` : undefined
  })
}

/**
 * Give a task a due date, or take it away when `date` is undefined.
 *
 * The sibling of `toggleTask`, and for the same reason: the task list is a view
 * over other notes' source, so acting on a row here has to go back and edit the
 * line it came from. Nothing is written when the rewrite would be a no-op —
 * picking the date a task already has shouldn't cost a save, a sync and a
 * version-history snapshot.
 */
export async function setDue(
  path: string,
  line: number,
  date: number | undefined,
  expect?: string,
): Promise<boolean> {
  return editTaskLine(path, line, expect, (l) => {
    if (!isTaskLine(l)) return undefined
    const next = withDue(l, date)
    return next === l ? undefined : next
  })
}

/**
 * Rewrite one line of a note from a list row, under the note's lock.
 *
 * The row was drawn from the note as it was when the list last rendered, and
 * the note may have changed since — a sync pull, the other window. So the line
 * has to still be the task the row showed: a pull that added a line above it
 * moves the task down one, and ticking "line 4" regardless ticks whatever is
 * there now. Refused instead, and the list redraws from the new text.
 *
 * `expect` is the row's own task text, which is the only record of what was
 * on screen. Without it, the line as it is at the moment of the call stands in
 * — which still catches a change that lands while the write waits for the
 * lock, and not one that landed between the render and the click.
 */
async function editTaskLine(
  path: string,
  line: number,
  expect: string | undefined,
  change: (line: string) => string | undefined,
): Promise<boolean> {
  const shown = (l: string) => {
    const t = scanTasks(l)[0]
    return t && stripInline(t.text)
  }
  const f = files.get(path)
  const now = f?.text === undefined ? undefined : viewOf(f).split('\n')[line]
  if (now === undefined) return false
  if (expect !== undefined && shown(now) !== expect) return false
  return editNote(path, (text) => {
    if (isWriteProtected(parseFrontmatter(text).data)) return undefined
    const lines = text.split('\n')
    if (lines[line] !== now) return undefined
    const next = change(now)
    if (next === undefined) return undefined
    lines[line] = next
    return lines.join('\n')
  })
}

/** Notes whose calendar date is the given local day. */
export function notesOnDay(day: number): NoteIndexEntry[] {
  const paths = notesByDay.value.get(startOfDay(day)) ?? []
  return paths.map((p) => indexMap.get(p)!).filter(Boolean)
}
