/**
 * Core data model.
 *
 * The vault is a flat set of files addressed by POSIX-style relative path
 * ("Work/Meeting Notes.md", ".backstage/config.json"). Everything the app knows
 * lives in files inside the vault — there is no hidden application database that
 * a user could lose by moving their folder. IndexedDB is a *cache and journal*
 * of that file set, never the sole home of anything.
 */

import type { AiSettings } from './llm'
import type { NoteEvent } from './markdown'

export type FileKind = 'note' | 'attachment'

/**
 * Which target a piece of sync bookkeeping belongs to.
 *
 * A vault can be reconciled against two places at once, and they are not the
 * same kind of place:
 *
 *  - `cloud` is the backend in Settings — WebDAV or Google Drive — reached over
 *    the network and shared with your other devices, phones included.
 *  - `folder` is a directory on this machine, opened through the File System
 *    Access API, holding the vault as ordinary files that Obsidian, git, an
 *    editor or a backup tool can read and write directly.
 *
 * They run independently, on their own schedules, and each keeps its own record
 * of what it last agreed with. That is what makes the pair useful rather than
 * merely redundant: an edit made in Obsidian is pulled off the disk into the
 * vault by the folder run and pushed to WebDAV by the cloud run, so it reaches
 * a phone that cannot see the folder at all — and the reverse for a note
 * written on the phone, which lands in the folder for Obsidian to find.
 *
 * Two named slots rather than a keyed map: there is exactly one cloud backend
 * and at most one connected folder, and naming them keeps the bookkeeping
 * type-checked and the stored shape one a previous version of the app can still
 * read.
 */
export type SyncSlot = 'cloud' | 'folder'

/** Sync bookkeeping for one file. This is what makes conflict detection safe. */
export interface SyncMeta {
  /**
   * Hash of the content as it stood at the last successful sync with the remote.
   * This is the "base" in three-way merge. Undefined means the file has never
   * been synced (locally created, or remote never seen).
   */
  baseHash?: string
  /**
   * The note text as it stood at the last successful sync. Three-way merge is
   * impossible without the common ancestor, and reconstructing it from version
   * history is not guaranteed, so it is stored outright. Notes are small; this
   * roughly doubles their footprint on disk and is what buys clean merges. In
   * memory a settled note's is the same string as its text (`shareText`).
   * Not kept for attachments.
   */
  baseText?: string
  /**
   * Remote version identifier at last sync: an ETag (WebDAV), a headRevisionId
   * (Drive), or a modified-time-and-size stamp (a connected folder, which has
   * no version identifier of its own).
   */
  remoteRev?: string
  /** Remote-reported mtime in ms at last sync, for adapters without a usable rev. */
  remoteMtime?: number
  /** ms epoch of the last successful push/pull for this file. */
  lastSyncedAt?: number
}

export interface VaultFile {
  /** Primary key. Relative POSIX path within the vault, no leading slash. */
  path: string
  kind: FileKind
  /** Text content for notes. Always present for kind === 'note'. */
  text?: string
  /** Binary content for attachments. Always present for kind === 'attachment'. */
  blob?: Blob
  mime: string
  size: number
  /** Content hash of the current local bytes. Cheap change detection. */
  hash: string
  /** ms epoch when this file was last written locally. */
  mtime: number
  /** ms epoch when this file was first created locally (or first seen). */
  ctime: number
  /**
   * True when local content differs from what the *cloud* backend last
   * confirmed. The connected folder answers the same question from `folder`
   * below rather than from a second flag; see `pendingFor` in core/vault.ts.
   */
  dirty: boolean
  /**
   * Tombstone. Deleted files are never dropped from the index until the
   * deletion has been confirmed on the remote — otherwise a delete on one
   * device can silently resurrect on another, or worse, a resurrection can
   * overwrite newer content.
   */
  deleted?: boolean
  deletedAt?: number
  /** What the cloud backend last confirmed about this file. */
  sync: SyncMeta
  /**
   * What the connected folder last confirmed about this file.
   *
   * Absent means "no folder has ever reconciled this file", which is exactly
   * the state that makes a freshly-connected folder receive the whole vault:
   * every file looks like something the folder has never seen, because it is.
   * Disconnecting clears it back to absent for the same reason — reconnecting
   * later must not trust a record of a folder that may since have been moved,
   * restored from a backup, or replaced entirely.
   */
  folder?: SyncMeta
}

/** Lightweight projection used by the note list, search, calendar and graph. */
export interface NoteIndexEntry {
  path: string
  /** Note name without directory or ".md". This is the wikilink target. */
  title: string
  /** Directory portion, "" for vault root. */
  folder: string
  /** First non-empty, non-heading line, trimmed — the list subtitle. */
  excerpt: string
  mtime: number
  ctime: number
  /** The date this note is filed under in the calendar (ms epoch, local midnight). */
  calendarDate: number
  tags: string[]
  /** Wikilink targets this note points at, as written, embeds excluded. */
  links: string[]
  /** Relative paths of attachments embedded in this note. */
  embeds: string[]
  pinned: boolean
  /**
   * When this note happens, if it says it happens at all.
   *
   * Parsed here at index time rather than read by the agenda, for the same
   * reason tasks are: the agenda is recomputed on any change to the vault, and
   * re-reading every note's frontmatter each time is the expensive shape.
   */
  event?: NoteEvent
  /**
   * Other names this note answers to, from `aliases:` in its frontmatter.
   *
   * A note's real name is its filename, so a link written with any other name
   * for the same thing — a maiden name, an acronym, what a person is called
   * rather than what they are filed as — would resolve to nothing and offer to
   * create a second note. These are the extra keys `titleIndex` files it under.
   *
   * Kept as written rather than lowercased: the index lowercases its own keys,
   * and a name is worth being able to show back to somebody.
   */
  aliases: string[]
  /**
   * The provider slug from `source:`, when a program outside Slate owns this
   * note — an imported meeting or contact, which carries `uid:` beside it (see
   * `externalSource` for why the pair). Undefined on everything you wrote.
   *
   * Its presence is the whole signal: such a note can be searched, linked and
   * shown on the agenda, and is kept out of everything that counts your own
   * material. See `contentNotes`.
   */
  source?: string
  /** The importer's record key from `uid:`, set alongside `source`. */
  uid?: string
  hasTasks: boolean
  /**
   * Set when the note asks for its tasks to be left out of the roll-ups
   * (`hide-tasks: true`, see `tasksHidden`). `tasks` is still filled in; the
   * roll-ups are what skip it.
   */
  hideTasks?: boolean
  /**
   * This note's tasks, already parsed.
   *
   * Here rather than derived on demand because the roll-ups that read tasks —
   * the task list, the calendar's due-day counts, every Tag Folder that gathers
   * tasks — are recomputed on *any* change to the vault, and rescanning every
   * note's body each time is the single most expensive thing the app does while
   * you type. The index is already rebuilt for exactly the note that changed,
   * so parsing here means one note is reparsed per save instead of all of them.
   */
  tasks: TaskItem[]
  /**
   * How big the file is as stored, in UTF-8 bytes: what Sort by size orders by,
   * and an encrypted note's ciphertext rather than what it says.
   */
  size: number
  /**
   * Set on an encrypted note (docs/encryption.md §5.1): `open` while its body
   * has been decrypted and everything above was read from it, `sealed` while
   * only its front matter could be read, because the vault is locked or the
   * body would not decrypt.
   */
  encrypted?: 'sealed' | 'open'
}

export interface TaskItem {
  /** Stable-ish id: path + line number. */
  id: string
  path: string
  noteTitle: string
  folder: string
  line: number
  text: string
  done: boolean
  /** ms epoch local midnight, parsed from a 📅 / @due(...) marker, if any. */
  due?: number
  /**
   * Everything this task is tagged with: what is written on its own line, and
   * what the note it lives on says about itself.
   *
   * Inheritance is the point. Tagging a note `#home` and writing ten tasks on
   * it is how people actually work; making them tag each line would be the
   * same information typed eleven times.
   */
  tags: string[]
  /**
   * Just the ones on the task's own line, so a rule can ask for a task that
   * says something itself rather than one that merely sits under a note that
   * does. Kept apart from `tags` for display too: an inherited tag is context,
   * and shouldn't look like something typed on the line.
   */
  ownTags: string[]
}

export type SyncPhase = 'idle' | 'listing' | 'pulling' | 'pushing' | 'error' | 'offline'

export interface SyncStatus {
  phase: SyncPhase
  /** Human-readable detail for the status line. */
  detail?: string
  lastSyncAt?: number
  lastError?: string
  pendingCount: number
  conflictCount: number
  /** 0..1 during a run, undefined when idle. */
  progress?: number
}

export interface RemoteEntry {
  path: string
  /** Version identifier — ETag for WebDAV, headRevisionId for Drive. */
  rev?: string
  mtime?: number
  size?: number
  isDir: boolean
  /** Adapter-private handle (e.g. Drive file id). */
  handle?: string
}

/**
 * The contract every backend must satisfy. Deliberately tiny: list, get, put,
 * delete, mkdir. Anything more exotic belongs in the sync engine, not here, so
 * a new backend is a couple hundred lines rather than a rewrite.
 */
export interface RemoteAdapter {
  readonly id: string
  readonly label: string
  /** Human-readable description of where data is going, shown in settings. */
  describe(): string
  /**
   * Which store this is, exactly: server and folder, as the server would name
   * them. Every file's sync record is a statement about one store — "it held
   * these bytes, at this revision" — and read against another it is simply
   * false. The engine notices a change of answer here and starts that target's
   * records again from nothing. See `adoptTarget` in core/engine.ts.
   *
   * Optional: an adapter without one (a connected folder, which has its own
   * way of forgetting) is never reset this way.
   */
  target?(): string
  /** Throws if not usable (bad credentials, unreachable, CORS). */
  connect(): Promise<void>
  isConnected(): boolean
  /** Recursive listing of every file under the vault root. */
  list(): Promise<RemoteEntry[]>
  getText(entry: RemoteEntry): Promise<{ text: string; rev?: string; mtime?: number }>
  getBlob(entry: RemoteEntry): Promise<{ blob: Blob; rev?: string; mtime?: number }>
  /**
   * Write a file. `ifMatchRev` is the rev the caller believes the remote holds;
   * adapters MUST refuse the write (throw PreconditionFailed) if the remote has
   * moved on. Pass undefined to mean "create only if absent" where supported.
   */
  put(
    path: string,
    body: Blob | string,
    mime: string,
    ifMatchRev: string | undefined,
    knownHandle?: string,
  ): Promise<{ rev?: string; mtime?: number; handle?: string }>
  /**
   * Delete a file. `ifMatchRev` is the rev the caller believes the remote
   * holds, and adapters MUST refuse (throw PreconditionFailed) if the remote
   * has moved on since — a delete replicated from another device must never
   * destroy an edit made after the listing this run is working from.
   */
  remove(entry: RemoteEntry, ifMatchRev?: string): Promise<void>
  /** Ensure a directory exists (no-op for flat stores). */
  ensureDir(path: string): Promise<void>
  /**
   * Ask the server for something that is not about one file: making, leaving or
   * moving a shared folder, or inviting to it (core/sharedactions.ts). `path` is on the store's own
   * server. Answers what the server did, and throws with its reason if it says no. Only for a store
   * whose server can have shared folders.
   */
  act?(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>>
}

export class PreconditionFailed extends Error {
  constructor(message = 'Remote changed since last sync') {
    super(message)
    this.name = 'PreconditionFailed'
  }
}

export class NotFound extends Error {
  constructor(message = 'Not found') {
    super(message)
    this.name = 'NotFound'
  }
}

/**
 * Recognise a refused conditional write or delete across the adapter boundary.
 *
 * `instanceof` compares class identity, which holds only while everything came
 * from one copy of this module — and an adapter is precisely the piece that
 * might not have. Getting this wrong is expensive: the sync engine reads a
 * precondition failure as "someone else got there first, go and merge", and
 * anything it fails to recognise becomes a generic error instead, so the
 * merge never happens. The name is set in the constructor and is the reliable
 * half of the test.
 */
export function isPreconditionFailed(e: unknown): boolean {
  return e instanceof PreconditionFailed || (e as Error | undefined)?.name === 'PreconditionFailed'
}

export function isNotFound(e: unknown): boolean {
  return e instanceof NotFound || (e as Error | undefined)?.name === 'NotFound'
}

export interface AppSettings {
  /** Which adapter is active. 'none' = purely local. */
  backend: 'none' | 'webdav' | 'gdrive'
  webdav: {
    url: string
    username: string
    /** Stored in IndexedDB on-device only; never leaves the browser except to the server. */
    password: string
    /** Subfolder on the server that is the vault root. */
    root: string
  }
  gdrive: {
    clientId: string
    /** Drive folder id of the vault root; created on first connect. */
    folderId: string
    folderName: string
  }
  /**
   * The connected folder, if there is one.
   *
   * Device-local in its entirety and separate from `backend` above, because it
   * is not one of the choices there: a folder is somewhere the vault *also*
   * lives, beside whichever backend carries it to your phone. The directory
   * handle itself is not here — it is not JSON, and a live capability handed to
   * the operating system does not belong in a settings object that gets copied,
   * spread and compared by value. It is kept beside these under its own key in
   * IndexedDB; see core/foldersync.ts.
   */
  folder: {
    /** Whether the folder should be reconnected on boot. */
    enabled: boolean
    /** The directory's own name, for the UI to show. Not a path — there isn't one. */
    name: string
    /**
     * Seconds between sweeps of the folder looking for outside edits.
     *
     * A sweep is a directory walk and a stat of every file, which is local and
     * cheap but not free, so it only runs while the tab is visible. Where the
     * browser offers `FileSystemObserver` the sweep is a safety net rather than
     * the mechanism, and outside edits arrive as soon as they are made.
     */
    pollSec: number
  }
  /**
   * The optional language-model connection.
   *
   * Device-local in its entirety, beside the WebDAV password rather than in
   * `.backstage/config.json`: an API key in the vault would be an API key on
   * every device you sync to and in every backup of it. The model and address
   * ride along on the same side of that line — they are cheap to retype, and
   * splitting one setting across two homes to save four words of typing would
   * be a worse thing to explain than the typing.
   *
   * `provider: 'none'` is the default and means the feature is not present:
   * nothing is offered in the UI and nothing can leave the device.
   */
  ai: AiSettings
  autoSync: boolean
  /** Seconds between automatic syncs when autoSync is on. */
  syncIntervalSec: number
  showRightRail: boolean
  showSidebar: boolean
  /** Widths of the two resizable columns, in px. Desktop layouts only. */
  sidebarWidth: number
  listWidth: number
  theme: 'system' | 'light' | 'dark'
  /**
   * How the same markdown is presented: `rich` hides every formatting mark and
   * is driven by the toolbar, `live` reveals the syntax under the caret,
   * `source` shows the file exactly as it is written.
   */
  editorMode: 'rich' | 'live' | 'source'
  /**
   * How wide the note body runs. `full` fills the pane flush left, so a wider
   * window is wider text; `measure` caps it at a fixed reading column and
   * centres that column in the pane.
   */
  editorWidth: 'full' | 'measure'
  /** Longest edge in px for pasted images. 0 disables resizing. */
  imageMaxEdge: number
  imageQuality: number
  imageFormat: 'image/webp' | 'image/jpeg' | 'original'
  /** Folder inside the vault where pasted attachments land. */
  attachmentFolder: string
  fontSize: number
  /** Sort order for the note list and Files: newest edit, newest file, A to Z, or largest first. */
  sortBy: 'mtime' | 'ctime' | 'title' | 'size'
  /**
   * How every task list is arranged — the calendar rail, the phone's Tasks
   * tab and a Tag Folder that gathers tasks. One setting rather than one per
   * place: it is a way of reading a list of tasks, and there is no reason to
   * want it one way in the rail and another in a folder.
   */
  taskGroupBy: 'none' | 'due' | 'note'
  /**
   * Whether a task list shows the ones already crossed off.
   *
   * Off by default. A list whose top is what you owe and whose bottom is a
   * growing archive of what you don't is a list people stop reading — and the
   * rule language already answers `is:done` for anyone who wants the archive.
   * The heading still counts them, so nothing is hidden without saying so.
   */
  showDoneTasks: boolean
  /**
   * What clicking a day in the calendar is for.
   *
   * `filter` reads the calendar as an index of what is already written: the
   * note list narrows to that day, and clicking the day again takes the filter
   * back off. `daily` reads it as a journal instead and opens that day's daily
   * note — asking first, once, on a day that hasn't got one, because the guess
   * behind the mode is that a click on an empty day is somebody starting to
   * write about it rather than looking for what isn't there.
   *
   * Either way the day is selected and its notes are listed, so the mode
   * changes what a click *adds*, never what it takes away.
   */
  calendarDayOpens: 'filter' | 'daily'
  /**
   * Where a quick-captured task is written.
   *
   * `daily` files it in the day's note, which is the default because it costs
   * nothing new: tasks are read out of note bodies, so the line is in the
   * Tasks tab, in the calendar's due counts and in any Tag Folder that gathers
   * tasks the moment it lands. `inbox` is for a vault that doesn't keep a
   * journal — one `Inbox` note that everything falls into instead.
   */
  quickAddTaskTarget: 'daily' | 'inbox'
  /**
   * The heading a captured task is filed under, written if the note hasn't got
   * one yet. Empty means the end of the note.
   */
  quickAddTaskHeading: string
  /** The folder a quick-captured note is created in. Empty is the vault root. */
  quickAddNoteFolder: string
  /**
   * Where a note the app writes for you goes — a summary, a conversation.
   *
   * Vault-wide rather than device-local: it is a filing preference, not a
   * secret, and a vault that keeps its summaries in `AI/` should keep them
   * there whichever machine made them. Empty is the vault root, which is the
   * default because inventing a folder in somebody's vault is not a thing to do
   * without being asked.
   */
  generatedFolder: string
  /**
   * Which of the sidebar's named sections are folded away.
   *
   * Three flags rather than one list, because settings are compared by value
   * to decide what still needs writing to the shared config — an array or an
   * object would be a fresh reference every time and so always look changed,
   * and would never take an update from another device.
   */
  collapseFolders: boolean
  collapseTagFolders: boolean
  collapseTags: boolean
  deviceId: string
  deviceName: string
  /**
   * Minutes without input, in any window, before an unlocked vault locks
   * itself (docs/encryption.md §6). 0 never locks. Per device, like the rest
   * of what this device is trusted with.
   */
  autoLockMinutes: number
  /**
   * Keep the vault's keys in this browser's storage, so a reload does not ask
   * for the password. Off unless somebody turns it on.
   */
  stayUnlocked: boolean
  /**
   * Sites, beyond the ones Slate knows, whose embedded pages load without
   * asking. Per device: what this one contacts is not for a synced file to say.
   */
  embedHosts: string[]
}

/**
 * The vault's own folder: settings, folder definitions, device records, the
 * keyring, the trash and imported meetings. Hidden from every list, synced like
 * everything else.
 *
 * A dot-name, so that no folder somebody makes by hand can land in it (names
 * they type never start with a dot; see `safeSegment`) and so that other apps
 * opening the same folder (Obsidian, Finder, `ls`) leave it out the way they
 * leave out `.obsidian` and `.git`. It used to be `backstage/`; see
 * core/backstagemove.ts for how a vault from then is brought across.
 */
export const BACKSTAGE = '.backstage'
export const TRASH = `${BACKSTAGE}/trash`

/** Written by a server that has shared folders, and only read here: see core/shared.ts. */
export const SHARED_RECORD = `${BACKSTAGE}/shared-folders.json`
