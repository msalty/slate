/**
 * The reconcile engine.
 *
 * Design rules, in priority order:
 *
 *   1. NEVER lose content. Every path through this file either preserves both
 *      sides or keeps the side that has content. There is no code path that
 *      discards an edit because a timestamp looked older.
 *   2. Never block the UI. Reconciling runs entirely off the interaction path;
 *      the vault is already readable and writable from IndexedDB before this
 *      file does anything at all.
 *   3. Converge. After a run completes on every device with no further edits,
 *      all devices hold identical content.
 *
 * The mechanism is a three-way reconcile per file, using the content hash and
 * remote revision captured at the last successful run as the common ancestor.
 * Concurrent edits to the same note are merged line-wise when they touched
 * different regions, and preserved as two separate files when they did not.
 *
 * One engine reconciles the vault against one *target*, and a vault may have
 * two: the cloud backend from Settings, and a folder on this machine opened
 * through the File System Access API. They are the same problem — a set of
 * files somewhere else that has to be brought into agreement with the set of
 * files here — so they are the same code, differing only in which adapter they
 * talk to and which half of each file's bookkeeping they read and write. See
 * `SyncSlot` in core/types.ts for why there are exactly two.
 *
 * Running two of these against one vault converges the same way running one on
 * two devices does, and for the same reason: each run only ever moves content
 * from a place that has it to a place that does not, so whichever order the two
 * happen to run in, an edit made anywhere ends up everywhere. That is what
 * carries a note typed in Obsidian out to a phone that cannot see the folder,
 * and a note typed on the phone back down onto the disk.
 */

import { signal } from '@preact/signals'
import type { RemoteAdapter, RemoteEntry, SyncMeta, SyncSlot, SyncStatus, VaultFile } from './types'
import { BACKSTAGE, SHARED_RECORD, isPreconditionFailed } from './types'
import { isLegacyBackstage } from './legacy'
import { type MergeResult, merge3 } from './merge'
import { KEYRING_PATH, type VaultKeys, mergeKeyringTexts } from './crypto/keyring'
import { decryptNote, encryptNote } from './crypto/note'
import { isSealedText, vaultKeys } from './sealed'
import {
  acceptDeletion,
  adoptDeferred,
  addAttachment,
  clearCloudMeta,
  clearFolderMeta,
  deleteNote,
  dirtyCount,
  folderPendingCount,
  forget,
  forgetRecord,
  getEntry,
  getRaw,
  installFromRemote,
  isHidden,
  isTrashed,
  listAll,
  markSynced,
  metaFor,
  pendingFor,
  persistDeviceRegistry,
  settleVault,
  trashDisplayName,
} from './vault'
import { isWithin, sharedFolders } from './shared'
import { isDevicePath, localDeviceName, recordWrite } from './devices'
import { getMeta, pushVersion, setMeta } from './db'
import { basename, hashBlob, hashText, isNotePath, mimeForPath, ymd } from './util'
import { isIgnoredPath } from './ignore'
import { isProvisional } from './provisional'

/**
 * The name this device signs conflict copies with. One value for every engine:
 * it is what the machine is called, not what a particular target is called.
 */
let deviceLabel = 'device'

export function setDeviceLabel(name: string): void {
  deviceLabel = name
}

/**
 * "The user has stopped typing" — announced once, listened to by every engine.
 *
 * The editor has one such moment and should not have to know how many places
 * want telling about it, or how soon each of them wants to act: a folder on
 * this machine is worth writing to within a second or two, and a server across
 * a network is worth waiting a little longer for so a paragraph goes up as one
 * request rather than four. Each engine's own module decides that for itself.
 */
const settleHooks = new Set<() => void>()

export function onEditsSettled(fn: () => void): () => void {
  settleHooks.add(fn)
  return () => settleHooks.delete(fn)
}

export function editsSettled(): void {
  for (const fn of settleHooks) fn()
}

/**
 * How many files may go missing from a target, unexplained, before it is asked
 * about: a quarter of the vault, but never fewer than the first of these nor
 * more than the second. See `SyncEngine.unexplained`.
 */
const MISSING_MIN = 5
const MISSING_MAX = 20

export interface EngineConfig {
  /** Which half of each file's bookkeeping this engine owns. */
  slot: SyncSlot
  /**
   * Web Lock name, so two windows of one vault don't reconcile it at once.
   *
   * A function, because it has to name the *vault* as well as the target and
   * the vault is not known when this module is loaded. A lock shared across
   * vaults would be worse than no lock: the personal vault's run would take it
   * and the work vault would sit there reporting that another window was
   * syncing, forever and wrongly.
   */
  lock: () => string
  /** Skip runs entirely while the browser reports being offline. */
  needsNetwork: boolean
  /**
   * Publish this device's write registry with each run.
   *
   * True for the cloud, which is how other *devices* learn who wrote a note.
   * False for the folder: the registry is an ordinary vault file and syncs to
   * disk like any other, but a write to a directory on this machine is not a
   * fact about this device that anywhere else needs told.
   */
  publishDevices: boolean
  /** What the status line calls this target when it is idle and connected. */
  describeIdle: (adapter: RemoteAdapter) => string
  /** What the status line says when nothing is attached. */
  idleDetail: string
}

/**
 * Two edits of one file as one, or undefined when they cannot be combined.
 *
 * Line by line for everything but the encryption keyring, which is merged by
 * what it means (docs/encryption.md §3.1): two devices that each changed the
 * password, or set up encryption before ever syncing, must not leave a conflict
 * copy that only one of them can unlock. That needs no common ancestor, so it
 * is tried even where the line merge has nothing to merge against.
 *
 * An encrypted note is merged by what it says, while the vault is unlocked
 * (docs/encryption.md §8.1): every side is decrypted, the plaintexts merged,
 * and a clean result encrypted again if either side was encrypted. Locked, or
 * with a side that will not decrypt, the stored texts are merged line by line
 * as they are: an edit to the front matter on one side and to the body on the
 * other still merges, and two edits to the body, whose ciphertext is one line,
 * keep a conflict copy.
 */
async function mergeFor(
  path: string,
  base: string | undefined,
  local: string,
  remote: string,
): Promise<MergeResult | undefined> {
  if (path === KEYRING_PATH) {
    const merged = mergeKeyringTexts(local, remote)
    if (merged !== undefined) return { merged, conflict: false, conflicts: 0 }
  }
  if (base === undefined) return undefined
  const keys = vaultKeys.peek()
  if (keys && isNotePath(path) && (isSealedText(local) || isSealedText(remote) || isSealedText(base))) {
    const [b, l, r] = await Promise.all([base, local, remote].map((t) => opened(t, keys)))
    if (b !== undefined && l !== undefined && r !== undefined) {
      const m = merge3(b, l, r)
      if (m.conflict || !(isSealedText(local) || isSealedText(remote))) return m
      return { ...m, merged: await encryptNote(m.merged, keys) }
    }
  }
  return merge3(base, local, remote)
}

/** An encrypted note's text decrypted, any other as it is; undefined if it will not decrypt. */
async function opened(text: string, keys: VaultKeys): Promise<string | undefined> {
  if (!isSealedText(text)) return text
  try {
    return (await decryptNote(text, keys)).text
  } catch {
    return undefined
  }
}

/**
 * A conflict copy's text. The remote side of an encrypted note is copied
 * encrypted: decrypted and encrypted again under the copy's own heading while
 * the vault is unlocked, so the copy reads cleanly, and as it is otherwise.
 */
async function conflictCopyText(header: string, remote: string): Promise<string> {
  const keys = vaultKeys.peek()
  if (keys && isSealedText(remote)) {
    try {
      return await encryptNote(header + (await decryptNote(remote, keys)).text, keys)
    } catch {
      // Not ours to open: copied as it is, still encrypted.
    }
  }
  return header + remote
}

/*
 * Whether this window is on screen. A probe rather than a read of `document`,
 * so the tests can run two "windows" in one process, one of them hidden.
 */
let hiddenProbe = (): boolean =>
  typeof document !== 'undefined' && document.visibilityState === 'hidden'

const visibilityListeners = new Set<() => void>()
let documentWatched = false

function hiddenNow(): boolean {
  return hiddenProbe()
}

function onVisibilityChange(fn: () => void): void {
  visibilityListeners.add(fn)
  if (!documentWatched && typeof document !== 'undefined') {
    documentWatched = true
    document.addEventListener('visibilitychange', visibilityChanged)
  }
}

/** Tell the engines this window came on screen or left it. The document's own event does, where there is one. */
export function visibilityChanged(): void {
  for (const fn of visibilityListeners) fn()
}

/** Replace how this window learns whether it is on screen. For tests. */
export function setVisibilityProbe(probe: () => boolean): void {
  hiddenProbe = probe
}

function webLocks(): LockManager | undefined {
  return typeof navigator === 'undefined' ? undefined : navigator.locks
}

export class SyncEngine {
  readonly status = signal<SyncStatus>({ phase: 'idle', pendingCount: 0, conflictCount: 0 })

  /** Paths that produced a conflict copy in the most recent run, for the UI banner. */
  readonly recentConflicts = signal<string[]>([])

  /**
   * Files the most recent run could not reconcile, and why.
   *
   * A run that fails on some of its files is not a run that succeeded. The whole
   * point of a per-file error being caught is that the *other* files still go
   * through; the price of that is that somebody has to remember which ones did
   * not, or "Synced" ends up meaning "tried".
   */
  readonly recentFailures = signal<Array<{ path: string; error: string }>>([])

  /**
   * Files the target has stopped listing, too many at once to be believed
   * without asking. Left exactly as they are until `answerMissing`, or until a
   * listing has them again.
   */
  readonly missing = signal<string[]>([])

  private adapter: RemoteAdapter | undefined
  private running: Promise<void> | undefined
  /** Set when a run is requested while one is already in flight. */
  private rerunRequested = false
  /**
   * A window on screen asked for this run. Kept for the whole run and acted on
   * once this window is in the background: the request can arrive a moment
   * before it gets there, and a request dropped then was a minute's wait.
   */
  private handOverAsked = false
  /** This run is giving way: set once a request is acted on. */
  private handOver = false
  /** This run stopped for that reason: the other windows are told once its lock is free. */
  private handedOver = false
  private channel: BroadcastChannel | undefined
  private channelName: string | undefined
  /** This window's claim to be on screen, while it is. See `trackVisibility`. */
  private onScreen: { release: () => void; released: Promise<unknown> } | undefined
  private releasing: Promise<unknown> | undefined
  private visibilityTracked = false

  /**
   * Bumped every time the adapter changes.
   *
   * A run is a plan drawn up against one target — paths, revisions, ids — and
   * changing it halfway through would push the second half of that plan at
   * something that has never seen any of it. The run captures the number it
   * started with and every call checks it, so a switch abandons the run instead
   * of half-applying it.
   */
  private generation = 0
  private runGeneration = -1

  constructor(private cfg: EngineConfig) {}

  get slot(): SyncSlot {
    return this.cfg.slot
  }

  /**
   * The adapter this run is talking to, or an error if it is no longer the one
   * the app is configured for.
   */
  private remote(): RemoteAdapter {
    if (!this.adapter || this.runGeneration !== this.generation)
      throw new Error('The target changed while syncing — this run was abandoned.')
    return this.adapter
  }

  setAdapter(a: RemoteAdapter | undefined): void {
    this.adapter = a
    this.generation++
    this.missing.value = []
    this.status.value = {
      ...this.status.value,
      phase: 'idle',
      detail: a ? this.cfg.describeIdle(a) : this.cfg.idleDetail,
      lastError: undefined,
    }
  }

  currentAdapter(): RemoteAdapter | undefined {
    return this.adapter
  }

  /**
   * Number of local files this target has not confirmed. Drives the status pill.
   *
   * The vault keeps this as a running total. It used to be counted here, by
   * copying the whole file map and filtering it — which is cheap once and was
   * not being asked once: `setStatus` reads it, and a run over a large vault
   * reports progress a few hundred times.
   */
  pendingCount(): number {
    /*
     * Nothing is owed to a target that is not there.
     *
     * The folder's count is derived from what each file says the folder last
     * confirmed, and with no folder attached that is "nothing, ever" for every
     * file in the vault — which is the right answer to "what would a folder
     * need writing to it" and a badly wrong one to "how far behind are you".
     */
    if (this.cfg.slot !== 'folder') return dirtyCount()
    return this.adapter ? folderPendingCount() : 0
  }

  /**
   * Patch the status line, always with a fresh pending count.
   *
   * Public because the scheduling around an engine has things to say too — that
   * the network came back, that a folder needs its permission handed over — and
   * every one of those is a moment the count may have moved. A caller writing
   * `status.value` directly would be a status line reporting "3 pending" long
   * after they went up.
   */
  setStatus(patch: Partial<SyncStatus>): void {
    this.status.value = { ...this.status.value, ...patch, pendingCount: this.pendingCount() }
  }

  /**
   * The answer to `missing`: send this device's copies back to the target, or
   * accept that they are gone and move them to Deleted.
   *
   * To Deleted, rather than dropped the way one file deleted elsewhere is: a
   * deletion Slate made has already put a copy there, and these had none, or
   * they would not have been asked about.
   */
  async answerMissing(answer: 'keep' | 'delete'): Promise<void> {
    const slot = this.cfg.slot
    // One edited since is on its way back up by itself.
    const paths = this.missing.peek().filter((p) => {
      const f = getRaw(p)
      return f && !f.deleted && !pendingFor(f, slot)
    })
    this.missing.value = []
    try {
      if (answer === 'keep') await forgetRecord(paths, slot)
      else
        for (const p of paths) {
          // Slate's own files have no place in Deleted.
          if (isHidden(p)) await acceptDeletion(p, slot)
          else await deleteNote(p)
        }
    } finally {
      await this.run()
    }
  }

  /* ----------------------------------------------------------------- entry */

  /**
   * Run a reconcile. Safe to call at any time from anywhere: concurrent calls
   * coalesce, and a call made during a run schedules exactly one more run after
   * it, so a burst of triggers can't stampede the target.
   */
  run(): Promise<void> {
    if (this.running) {
      this.rerunRequested = true
      return this.running
    }
    this.running = (async () => {
      try {
        await this.runOnce()
      } finally {
        this.running = undefined
      }
      if (this.rerunRequested) {
        this.rerunRequested = false
        await this.run()
      }
    })()
    return this.running
  }

  /**
   * Run `fn` while nothing else syncs this vault with this target, in this
   * window or another, and give it the one way to sync meanwhile.
   *
   * For a change made on the server itself (core/sharedactions.ts): a run that
   * listed the files before it would go on to act on a listing that is no longer
   * true. A run asked for in the meantime follows once this is done.
   */
  async exclusive<T>(fn: (syncNow: () => Promise<void>) => Promise<T>): Promise<T> {
    while (this.running) await this.running.catch(() => undefined)
    const work = this.withLockWaiting(() => fn(() => this.runLocked()))
    this.running = work.then(
      () => undefined,
      () => undefined,
    )
    try {
      return await work
    } finally {
      this.running = undefined
      if (this.rerunRequested) {
        this.rerunRequested = false
        void this.run()
      }
    }
  }

  /** The sync lock, waited for: a run in another window finishes, or gives way, first. */
  private async withLockWaiting<T>(body: () => Promise<T>): Promise<T> {
    const locks = webLocks()
    if (!locks) return body()
    if (!hiddenNow()) this.talk()?.postMessage({ type: 'hand-over' })
    const wait = new AbortController()
    const timer = setTimeout(() => wait.abort(), 60_000)
    try {
      return (await locks.request(this.cfg.lock(), { signal: wait.signal }, () => {
        clearTimeout(timer)
        return body()
      })) as T
    } catch (e) {
      if (wait.signal.aborted) throw new Error('Another window of this vault is still syncing. Try again in a moment.')
      throw e
    } finally {
      clearTimeout(timer)
    }
  }

  private async runOnce(): Promise<void> {
    if (!this.adapter) {
      this.setStatus({ phase: 'idle', detail: this.cfg.idleDetail })
      return
    }
    if (this.cfg.needsNetwork && !navigator.onLine) {
      this.setStatus({ phase: 'offline', detail: 'Offline — changes are saved locally' })
      return
    }
    this.trackVisibility()
    if (hiddenNow() && (await this.shownElsewhere())) {
      this.setStatus({ detail: 'A window on screen is syncing this vault' })
      return
    }
    return this.withLock(() => this.runLocked())
  }

  /*
   * Windows on screen sync; windows in the background give way to them.
   *
   * Two windows of one vault — on a phone, the installed app and a browser tab
   * at the same address — take turns through the lock below, and the turn used
   * to go to whichever asked first. Often that was the one in the background,
   * which Android wakes about once a minute: it would download a batch of five
   * files each time, while the window being looked at reported that another
   * window was syncing. A vault an iPhone pulled in seconds took hours.
   *
   * So a window on screen holds a shared lock saying so, for as long as it is
   * on screen. A window in the background starts no run while any window holds
   * it. And one already running when a window on screen comes asking stops after
   * the files in hand, releases the sync lock and says so, and the window on
   * screen starts at once. A window alone in the background — a desktop with
   * Slate behind other windows — syncs exactly as it always did.
   */
  private onScreenLock(): string {
    return `${this.cfg.lock()}:on-screen`
  }

  private trackVisibility(): void {
    if (this.visibilityTracked || !webLocks()) return
    this.visibilityTracked = true
    const update = () => {
      const locks = webLocks()
      if (!locks) return
      if (!hiddenNow() && !this.onScreen) {
        let release!: () => void
        const held = new Promise<void>((r) => (release = r))
        const released = locks
          .request(this.onScreenLock(), { mode: 'shared' }, () => held)
          .catch(() => undefined)
        this.onScreen = { release, released }
      } else if (hiddenNow() && this.onScreen) {
        this.onScreen.release()
        this.releasing = this.onScreen.released
        this.onScreen = undefined
      }
    }
    onVisibilityChange(update)
    update()
  }

  /** Whether another window of this vault is on screen. Asked only while this one is not. */
  private async shownElsewhere(): Promise<boolean> {
    const locks = webLocks()
    if (!locks) return false
    // This window's own claim goes first, or it would find itself.
    await this.releasing
    const { held = [] } = await locks.query()
    return held.some((l) => l.name === this.onScreenLock())
  }

  /** The other windows of this vault, for handing a run over. Only where there are locks to take turns with. */
  private talk(): BroadcastChannel | undefined {
    if (typeof BroadcastChannel === 'undefined' || !webLocks()) return undefined
    const name = `${this.cfg.lock()}:hand-over`
    if (this.channelName !== name) {
      this.channel?.close()
      const ch = new BroadcastChannel(name)
      ch.onmessage = (e: MessageEvent<{ type?: string }>) => this.hear(e.data?.type)
      this.channel = ch
      this.channelName = name
    }
    return this.channel
  }

  /** Whether this run should stop for a window on screen: asked, and now in the background. */
  private givingWay(): boolean {
    if (!this.handOver && this.handOverAsked && hiddenNow()) this.handOver = true
    return this.handOver
  }

  private hear(type: string | undefined): void {
    if (type === 'hand-over') {
      if (this.running) this.handOverAsked = true
    } else if (type === 'handed-over') {
      if (!hiddenNow()) void this.run()
    }
  }

  /**
   * Run the body only if no other tab of this vault is reconciling this target.
   *
   * Every ordinary tab boots its own engines, so without this two of them
   * reconcile the same vault against the same target at the same time — the same
   * files listed, uploaded and stamped twice, and each one's write looking to the
   * other like a change from a different device. The tab that skips loses
   * nothing: writes are mirrored between windows, so whichever tab holds the lock
   * is pushing everything both of them have.
   *
   * Web Locks are released when the tab holding one goes away, crash included, so
   * a lock can never be left behind. Where the API is missing the behaviour is
   * exactly what it was before.
   */
  private async withLock(body: () => Promise<void>): Promise<void> {
    const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
    if (!locks) return body()
    let ran = false
    await locks.request(this.cfg.lock(), { ifAvailable: true }, async (lock) => {
      if (!lock) return
      ran = true
      await body()
    })
    if (!ran) {
      // A window in the background holding it gives it up; see `trackVisibility`.
      if (!hiddenNow()) this.talk()?.postMessage({ type: 'hand-over' })
      this.setStatus({ detail: 'Another window of this vault is syncing…' })
      return
    }
    if (this.handedOver) {
      this.handedOver = false
      this.talk()?.postMessage({ type: 'handed-over' })
    }
  }

  private async runLocked(): Promise<void> {
    const conflicts: string[] = []
    /** Files this run could not reconcile. See `recentFailures`. */
    const failures: Array<{ path: string; error: string }> = []
    this.runGeneration = this.generation
    this.handOver = false
    this.handOverAsked = false
    // Open before anything is asked of the target, so a window on screen asking
    // for the run is heard while it is still worth giving up.
    this.talk()
    try {
      // Anything this device pushed since the last run is written out now, so it
      // travels with this run rather than waiting for the next one.
      // Another window's writes that this one, in the background, only noted.
      await adoptDeferred()
      if (this.cfg.publishDevices) await persistDeviceRegistry()
      this.setStatus({
        phase: 'listing',
        detail: 'Checking for changes…',
        progress: 0,
        lastError: undefined,
      })
      if (!this.remote().isConnected()) await this.remote().connect()

      const remoteList = await this.remote().list()
      const remoteFiles = new Map<string, RemoteEntry>()
      for (const e of remoteList) if (!e.isDir && !isIgnoredPath(e.path)) remoteFiles.set(e.path, e)
      await this.adoptTarget(remoteFiles)
      const blind = hiddenFolderMissing(this.cfg.slot, remoteFiles)
      if (blind) throw new Error(blind(this.remote().describe()))

      /*
       * Other tools' files — lock files, `.git`, `.obsidian` — on either side.
       * See core/ignore.ts. Skipped here rather than in each adapter so that one
       * already in the vault (pulled before this rule, or added by hand) is
       * left alone too, instead of being pushed at a server that refuses it on
       * every run.
       */
      const local = listAll()
        .map((f) => f.path)
        .filter((p) => !isIgnoredPath(p))
      const paths = new Set<string>([...local, ...remoteFiles.keys()])
      /*
       * Device records are a phase of their own, finished before anything else
       * starts.
       *
       * They say who wrote which note, and a note installed before the record
       * naming its author is a note credited to nobody — permanently, because
       * the version snapshot is written once, at the moment of the pull. They
       * used to be merely sorted to the front of one list, which is not the same
       * thing at all: five workers draw from that list at once, so the very
       * first note begins downloading beside the record and the two race. They
       * are a handful of tiny JSON files, so waiting for them costs one round
       * trip and buys attribution that is right rather than usually right.
       */
      const missing = await this.unexplained(remoteFiles)
      this.missing.value = missing
      const asked = new Set(missing)
      const devicePaths = [...paths].filter(isDevicePath)
      const rest = [...paths].filter((p) => !isDevicePath(p) && !asked.has(p))
      const total = devicePaths.length + rest.length

      this.setStatus({ phase: 'pulling', detail: `Syncing ${total} files…` })

      let done = 0
      const phase = async (batch: string[]) => {
        // Bounded concurrency: enough to keep the pipe busy, low enough that a
        // rate-limited backend does not start returning 403s.
        const CONCURRENCY = 5
        let cursor = 0
        const workers = Array.from({ length: Math.min(CONCURRENCY, batch.length) }, async () => {
          // A target swapped out from under the run makes the rest of the plan
          // meaningless, so the workers stop rather than failing every file in turn.
          while (cursor < batch.length && this.runGeneration === this.generation && !this.givingWay()) {
            const path = batch[cursor++]
            try {
              // The local side is read when the item actually runs, not before: a
              // run can take seconds, and an edit made in the meantime must not be
              // reconciled away on the strength of a stale snapshot.
              await this.reconcile(path, remoteFiles.get(path), conflicts)
            } catch (e) {
              // One bad file must not abort the whole run; the rest still sync and
              // the failure is retried next time. It is recorded, though — a run
              // that could not write half the vault must not report "Synced".
              failures.push({ path, error: (e as Error).message ?? String(e) })
              console.warn('[slate] sync item failed', path, e)
            }
            done++
            if (done % 5 === 0 || done === total)
              this.setStatus({ progress: done / total, detail: `Syncing ${done}/${total}…` })
          }
        })
        await Promise.all(workers)
      }

      await phase(devicePaths)
      if (!this.givingWay()) await phase(rest)

      // Before anything reads the run as finished.
      settleVault()
      this.recentConflicts.value = conflicts
      this.recentFailures.value = failures

      if (this.handOver) {
        // Given up to a window on screen, which carries on from here. Not
        // "Synced": the two sides were not compared to the end.
        this.handOver = false
        this.handedOver = true
        this.setStatus({ phase: 'idle', progress: undefined, detail: 'Handed over to a window on screen' })
        return
      }
      if (this.cfg.publishDevices) await this.pushDeviceRegistry()

      if (missing.length) {
        const n = missing.length
        const failed = failures.length ? ` ${failures.length} more could not sync.` : ''
        this.setStatus({
          phase: 'error',
          progress: undefined,
          conflictCount: conflicts.length,
          lastError: `${n} files are missing from ${this.remote().describe()}. They are still here, waiting for you to say whether to keep them.${failed}`,
          detail: `${n} files missing — waiting for you`,
        })
        return
      }

      if (failures.length) {
        // Degraded, not done. `lastSyncAt` is the moment the two sides were last
        // known to agree, and after this run they demonstrably do not, so it is
        // left where it was. Those files are still pending and go again next run.
        const n = failures.length
        const summary = `${n} file${n === 1 ? '' : 's'} could not sync (${failures[0].path}: ${failures[0].error})`
        this.setStatus({
          phase: 'error',
          progress: undefined,
          conflictCount: conflicts.length,
          lastError: summary,
          detail: `Synced ${done - n} of ${total} — ${n} failed`,
        })
        return
      }

      this.setStatus({
        phase: 'idle',
        progress: undefined,
        lastSyncAt: Date.now(),
        conflictCount: conflicts.length,
        detail: conflicts.length
          ? `Synced — ${conflicts.length} conflict ${conflicts.length === 1 ? 'copy' : 'copies'} kept`
          : this.cfg.describeIdle(this.remote()),
      })
    } catch (e) {
      // Whatever got through before this still counts, and whatever did not is
      // still worth naming — the banner reads "the last run", not "the last run
      // that finished".
      settleVault()
      this.recentFailures.value = failures
      const msg = (e as Error).message ?? String(e)
      this.setStatus({
        phase: 'error',
        progress: undefined,
        lastError: msg,
        detail: msg,
      })
    }
  }

  /**
   * Files the target no longer lists, when there are too many to put down to
   * somebody deleting them; empty when there is nothing to ask.
   *
   * A listing is taken at its word everywhere else: a file agreed on and now
   * absent was deleted, and goes here too. But a server can leave a folder out
   * of a listing that otherwise looks well — a mount that did not come up, a
   * permission that changed, a restore half done — and then every note in it
   * vanished from this device under the word "Synced", with attachments, which
   * have no version history, gone altogether.
   *
   * What tells the two apart is that a deletion made in Slate is a *move*, to
   * Deleted, and so leaves the file somewhere. So a missing file is explained,
   * and not counted, when:
   *
   *  - it was in Deleted already: somebody emptied it;
   *  - its content is here under another path the target does list;
   *  - the target lists a file this device has not seen, with the same name —
   *    a folder moved, or a delete, on its way to us in this same run;
   *  - it was in a shared folder the server's own record says we have left;
   *  - an importer owns it, and will write it again if it is still wanted.
   *
   * What is left was deleted by something other than Slate, or not deleted at
   * all. A few are let through as before; past the limit they are asked about.
   */
  private async unexplained(remote: ReadonlyMap<string, RemoteEntry>): Promise<string[]> {
    const slot = this.cfg.slot
    const all = listAll()
    let agreed = 0
    const gone: VaultFile[] = []
    for (const f of all) {
      if (f.deleted || f.path === SHARED_RECORD || isIgnoredPath(f.path)) continue
      if (metaFor(f, slot).baseHash === undefined) continue
      agreed++
      if (remote.has(f.path) || pendingFor(f, slot) || isTrashed(f.path)) continue
      if (getEntry(f.path)?.source !== undefined) continue
      gone.push(f)
    }
    const limit = Math.min(MISSING_MAX, Math.max(MISSING_MIN, Math.ceil(agreed / 4)))
    if (gone.length < limit) return []

    const elsewhere = new Set<string>()
    for (const f of all) if (!f.deleted && remote.has(f.path)) elsewhere.add(f.hash)
    // Each arrival can account for one file, not for every README in the vault.
    const arriving = new Map<string, number>()
    for (const path of remote.keys()) {
      if (getRaw(path)) continue
      const name = isTrashed(path) ? trashDisplayName(path) : basename(path)
      arriving.set(name, (arriving.get(name) ?? 0) + 1)
    }
    const left = await this.leftFolders(remote)
    const out = gone.filter((f) => {
      if (elsewhere.has(f.hash) || left.some((dir) => isWithin(f.path, dir))) return false
      const n = arriving.get(basename(f.path)) ?? 0
      if (n) arriving.set(basename(f.path), n - 1)
      return !n
    })
    return out.length < limit ? [] : out.map((f) => f.path)
  }

  /** Shared folders this vault had, and by the server's record has no longer. */
  private async leftFolders(remote: ReadonlyMap<string, RemoteEntry>): Promise<string[]> {
    const had = sharedFolders.peek()
    const R = remote.get(SHARED_RECORD)
    // No record says nothing, least of all that every folder was left.
    if (this.cfg.slot === 'folder' || !had.length || !R) return []
    const { text } = await this.remote().getText(R)
    try {
      const { version, folders } = JSON.parse(text)
      if (version !== 1 || !Array.isArray(folders)) return []
      const now = new Set(folders.map((f: { path?: unknown } | null) => f?.path))
      return had.map((f) => f.path).filter((p) => !now.has(p))
    } catch {
      // Unreadable: it explains nothing, so the files are asked about.
      return []
    }
  }

  /**
   * Make sure every file's record is about the store this run is talking to.
   *
   * The records — "it held these bytes, at this revision" — are only true of
   * the store that made them. Pointing a device at a new WebDAV server, even
   * one holding a faithful copy of the old, may change every revision and some
   * of the content, and reading the old records against it deleted notes the
   * new server lacked and replaced edits with whatever older copy it held. So
   * the store's identity is kept beside the records, and when it changes, the
   * records the store cannot vouch for go. See `clearCloudMeta`.
   *
   * A record the store *can* vouch for stays: the file is there, at exactly
   * the revision (or, without revisions, the modified time) the record says
   * it confirmed. That is the same version, so the record is true of this
   * store too — a byte-for-byte copy settles without a single download.
   *
   * The first time a device runs this code there is no identity recorded, and
   * the device may or may not have been moved before. Here the listing has to
   * decide: if most of what the records describe is still there as described,
   * this is the store they were made against, and the few that differ are
   * simply edits from other devices — every record stays, and those are
   * pulled and merged as usual. Otherwise it is treated as a new store.
   *
   * After the listing and before any file is reconciled, under the run's lock,
   * so no run acts on records that are about to go.
   */
  private async adoptTarget(remote: Map<string, RemoteEntry>): Promise<void> {
    const target = this.remote().target?.()
    if (!target) return
    const key = `${this.cfg.slot}.target`
    const known = await getMeta<string>(key)
    if (known === target) return

    const slot = this.cfg.slot
    const vouched = (f: VaultFile): boolean => {
      const m = metaFor(f, slot)
      const R = remote.get(f.path)
      if (!R) return false
      if (R.rev !== undefined) return m.remoteRev !== undefined && R.rev === m.remoteRev
      return R.mtime !== undefined && m.remoteMtime !== undefined && Math.abs(R.mtime - m.remoteMtime) <= 1500
    }
    const recorded = listAll().filter((f) => {
      const m = metaFor(f, slot)
      return m.remoteRev !== undefined || m.remoteMtime !== undefined
    })
    const sameStore =
      known === undefined &&
      recorded.length > 0 &&
      recorded.filter(vouched).length * 2 >= recorded.length

    if (!sameStore) {
      const cleared =
        slot === 'cloud' ? await clearCloudMeta(vouched) : (await clearFolderMeta(), recorded.length)
      if (cleared) this.setStatus({ detail: `New server — comparing ${cleared} file${cleared === 1 ? '' : 's'} once…` })
    }
    // Written after the records are dealt with: interrupted in between, the
    // next run finds the old identity and simply decides again.
    await setMeta(key, target)
  }

  /**
   * Save this run's record of what this device pushed, and push it too.
   *
   * It only becomes pending at the very end of the run that filled it, so
   * leaving it to the next run would mean the other devices learn who wrote a
   * note one sync later than the note itself — and the pending-changes count
   * would never settle at zero. A failure here costs nothing but that delay.
   */
  private async pushDeviceRegistry(): Promise<void> {
    try {
      const path = await persistDeviceRegistry()
      if (!path) return
      const f = getRaw(path)
      if (f && pendingFor(f, this.cfg.slot))
        await this.push(path, f, metaFor(f, this.cfg.slot).remoteRev)
    } catch (e) {
      console.warn('[slate] could not publish the device registry', e)
    }
  }

  /* ------------------------------------------------------------- reconcile */

  private async reconcile(
    path: string,
    R: RemoteEntry | undefined,
    conflicts: string[],
  ): Promise<void> {
    const slot = this.cfg.slot
    const L = getRaw(path)

    if (path === SHARED_RECORD) return this.takeRecord(L, R)

    // ---- remote-only: a file another device created. Pull it.
    if (!L && R) return this.pull(path, R, conflicts)

    if (!L) return

    // ---- tombstone handling
    if (L.deleted) {
      if (!R) {
        // The target agrees it is gone. The tombstone has done its job here.
        await forget(path, slot)
        return
      }
      const remoteMoved = this.remoteChanged(L, R)
      if (remoteMoved) {
        // Someone edited this file after we deleted it. An edit beats a delete —
        // resurrect rather than destroy work we can't see.
        await this.pull(path, R, conflicts)
        return
      }
      // The revision goes with the delete. The check above was made against a
      // listing that may be seconds old by the time this file's turn comes round,
      // and a third device can write in that window; the adapter refuses rather
      // than deleting a version nobody here has ever seen.
      try {
        await this.remote().remove(R, R.rev)
      } catch (e) {
        if (!isPreconditionFailed(e)) throw e
        const fresh = (await this.remote().list()).find((x) => x.path === path && !x.isDir)
        // Same rule as above, one round later: an edit beats a delete.
        if (fresh) return this.pull(path, fresh, conflicts)
        // Refused, and now absent — someone else deleted it first. Nothing to do
        // but agree.
      }
      await forget(path, slot)
      return
    }

    const meta = metaFor(L, slot)
    const localChanged = pendingFor(L, slot)

    // ---- local-only
    if (!R) {
      if (meta.baseHash === undefined) {
        /*
         * A note made a moment ago and not yet written in, which goes again if
         * it is left that way — see core/provisional.ts. Sent now, every other
         * device would get an empty Untitled and then lose it on the next run.
         * The first word typed in it makes it a new file like any other.
         */
        if (isProvisional(path)) return
        // Never reconciled with this target: this is simply a new local file.
        return this.push(path, L, undefined)
      }
      if (localChanged) {
        // Deleted there, but we have unpushed changes. Content wins: re-upload.
        return this.push(path, L, undefined)
      }
      // Deleted there and we have nothing newer. Accept the deletion — and pass
      // it on to the other target, which is still holding a copy.
      if (L.kind === 'note') {
        await pushVersion({
          path,
          at: Date.now(),
          text: L.text ?? '',
          hash: L.hash,
          reason: 'delete',
          device: localDeviceName(),
        })
      }
      await acceptDeletion(path, slot)
      return
    }

    // ---- both sides exist
    const rChanged = this.remoteChanged(L, R)

    if (!localChanged && !rChanged) return
    if (!localChanged && rChanged) return this.pull(path, R, conflicts)
    if (localChanged && !rChanged) return this.push(path, L, meta.remoteRev)

    // ---- both changed
    return this.resolve(path, L, R, conflicts)
  }

  /**
   * The server's record of shared folders (core/shared.ts): taken as it is, and
   * never sent, merged or removed. Kept off the connected folder too, where it
   * would say nothing true.
   */
  private async takeRecord(L: VaultFile | undefined, R: RemoteEntry | undefined): Promise<void> {
    if (this.cfg.slot === 'folder') return
    if (!R) {
      if (L) await forget(SHARED_RECORD, 'cloud')
      return
    }
    if (L && !L.deleted && !pendingFor(L, 'cloud') && !this.remoteChanged(L, R)) return
    const now = Date.now()
    const { text, rev, mtime } = await this.remote().getText(R)
    const hash = await hashText(text)
    await installFromRemote([
      {
        path: SHARED_RECORD,
        kind: 'note',
        text,
        mime: mimeForPath(SHARED_RECORD),
        size: text.length,
        hash,
        mtime: mtime ?? now,
        ctime: L?.ctime ?? now,
        deleted: false,
        dirty: false,
        sync: { baseHash: hash, baseText: text, remoteRev: rev ?? R.rev, remoteMtime: mtime ?? R.mtime, lastSyncedAt: now },
        folder: undefined,
      },
    ])
  }

  /**
   * Has the target moved since we last agreed with it?
   *
   * Prefer the revision identifier. Fall back to modified time only when the
   * adapter gives us no revision at all, and when in doubt answer "yes" — a
   * needless pull is harmless, a missed one loses an edit.
   */
  private remoteChanged(L: VaultFile, R: RemoteEntry): boolean {
    const m = metaFor(L, this.cfg.slot)
    if (R.rev !== undefined && m.remoteRev !== undefined) return R.rev !== m.remoteRev
    if (R.rev !== undefined && m.remoteRev === undefined) return true
    if (R.mtime !== undefined && m.remoteMtime !== undefined)
      return Math.abs(R.mtime - m.remoteMtime) > 1500
    return true
  }

  /* ------------------------------------------------------------------ pull */

  /**
   * A row for content that has just arrived from this engine's target.
   *
   * Where the two targets differ, and the reason a folder and a cloud backend
   * add up to more than either alone. What came off the disk is settled with
   * the folder and unknown to the cloud, so the cloud run sends it onward; what
   * came off the cloud is settled with the cloud and unknown to the folder, so
   * the folder run writes it to disk. Neither engine has to know the other
   * exists — each simply declines to speak for a target that is not its own.
   */
  private rowFrom(
    base: Omit<VaultFile, 'dirty' | 'sync' | 'folder'>,
    existing: VaultFile | undefined,
    meta: SyncMeta,
  ): VaultFile {
    if (this.cfg.slot === 'folder') {
      const cloud = existing?.sync ?? {}
      return { ...base, dirty: cloud.baseHash !== base.hash, sync: cloud, folder: meta }
    }
    return { ...base, dirty: false, sync: meta, folder: existing?.folder }
  }

  private async pull(path: string, R: RemoteEntry, conflicts: string[]): Promise<void> {
    const now = Date.now()
    const existing = getRaw(path)
    if (isNotePath(path) || path.endsWith('.json')) {
      const { text, rev, mtime } = await this.remote().getText(R)
      const hash = await hashText(text)
      // Typing does not stop for a network round trip. If the file changed
      // locally while this request was in flight, installing the remote text
      // would erase an edit the target has never seen — merge it instead.
      const raced = this.racedLocalEdit(path, hash)
      if (raced) return this.resolve(path, raced, R, conflicts, text)
      const installed = await installFromRemote(
        [
          this.rowFrom(
            {
              path,
              kind: 'note',
              text,
              mime: mimeForPath(path),
              size: text.length,
              hash,
              mtime: mtime ?? now,
              ctime: existing?.ctime ?? mtime ?? now,
              deleted: false,
            },
            existing,
            {
              baseHash: hash,
              baseText: text,
              remoteRev: rev ?? R.rev,
              remoteMtime: mtime ?? R.mtime,
              lastSyncedAt: now,
            },
          ),
        ],
        // Asked again under the note's lock: an edit saved while this was downloading.
        (p) => !!this.racedLocalEdit(p, hash),
      )
      const since = installed ? undefined : this.racedLocalEdit(path, hash)
      if (since) return this.resolve(path, since, R, conflicts, text)
      return
    }

    const { blob, rev, mtime } = await this.remote().getBlob(R)
    const hash = await hashBlob(blob)
    const raced = this.racedLocalEdit(path, hash)
    if (raced) return this.resolve(path, raced, R, conflicts)
    const installed = await installFromRemote(
      [
        this.rowFrom(
          {
            path,
            kind: 'attachment',
            blob,
            mime: blob.type || mimeForPath(path),
            size: blob.size,
            hash,
            mtime: mtime ?? now,
            ctime: existing?.ctime ?? mtime ?? now,
            deleted: false,
          },
          existing,
          {
            baseHash: hash,
            remoteRev: rev ?? R.rev,
            remoteMtime: mtime ?? R.mtime,
            lastSyncedAt: now,
          },
        ),
      ],
      (p) => !!this.racedLocalEdit(p, hash),
    )
    const since = installed ? undefined : this.racedLocalEdit(path, hash)
    if (since) return this.resolve(path, since, R, conflicts)
  }

  /**
   * Does the local file hold unpushed content that differs from what we just
   * downloaded? If so the pull would erase an edit the target has never seen, and
   * the two sides have to be merged instead.
   *
   * A tombstone is not an edit: writing the remote copy over a local tombstone is
   * the resurrection the caller is deliberately performing.
   */
  private racedLocalEdit(path: string, remoteHash: string): VaultFile | undefined {
    const cur = getRaw(path)
    if (!cur || cur.deleted || !pendingFor(cur, this.cfg.slot)) return undefined
    return cur.hash === remoteHash ? undefined : cur
  }

  /* ------------------------------------------------------------------ push */

  private async push(path: string, L: VaultFile, ifMatch: string | undefined): Promise<void> {
    const body = L.kind === 'note' ? (L.text ?? '') : L.blob
    if (body === undefined) return
    const mime = L.mime || mimeForPath(path)

    try {
      const res = await this.remote().put(path, body, mime, ifMatch)
      if (this.cfg.publishDevices) recordWrite(path)
      await markSynced(
        path,
        {
          baseHash: L.hash,
          baseText: L.kind === 'note' ? (L.text ?? '') : undefined,
          remoteRev: res.rev,
          remoteMtime: res.mtime,
        },
        this.cfg.slot,
      )
    } catch (e) {
      if (isPreconditionFailed(e)) {
        // The target changed between our listing and our write. Re-list just this
        // file and fall through to a proper merge instead of forcing.
        const fresh = (await this.remote().list()).find((x) => x.path === path && !x.isDir)
        if (fresh) {
          const conflicts: string[] = []
          await this.resolve(path, L, fresh, conflicts)
          if (conflicts.length)
            this.recentConflicts.value = [...this.recentConflicts.value, ...conflicts]
          return
        }
      }
      throw e
    }
  }

  /* -------------------------------------------------------------- conflict */

  /**
   * Both sides changed since the last run.
   *
   * For notes: attempt a three-way merge against the stored base. A clean merge
   * keeps every edit from both devices. A dirty one keeps the local version at
   * the real path (so the editor buffer the user is looking at is never yanked
   * away) and writes the remote version beside it as a clearly-named conflict
   * copy, which then syncs everywhere so the divergence is visible on every
   * device rather than silently resolved on one.
   *
   * For attachments: no merge is possible, so both are kept.
   */
  private async resolve(
    path: string,
    L: VaultFile,
    R: RemoteEntry,
    conflicts: string[],
    knownRemoteText?: string,
  ): Promise<void> {
    const slot = this.cfg.slot
    if (L.kind === 'attachment') {
      const { blob } = await this.remote().getBlob(R)
      const remoteHash = await hashBlob(blob)
      if (remoteHash === L.hash) {
        // Same bytes on both sides — not a conflict at all, just re-stamp.
        await markSynced(
          path,
          { baseHash: L.hash, remoteRev: R.rev, remoteMtime: R.mtime },
          slot,
        )
        return
      }
      const copy = this.conflictPath(path)
      await addAttachment(blob, copy)
      conflicts.push(copy)
      await this.keptAside(path, { baseHash: remoteHash, remoteRev: R.rev, remoteMtime: R.mtime })
      await this.push(path, L, R.rev)
      return
    }

    const remoteText = knownRemoteText ?? (await this.remote().getText(R)).text
    const localText = L.text ?? ''

    if (remoteText === localText) {
      await markSynced(
        path,
        {
          baseHash: L.hash,
          baseText: localText,
          remoteRev: R.rev,
          remoteMtime: R.mtime,
        },
        slot,
      )
      return
    }

    const m = await mergeFor(path, metaFor(L, slot).baseText, localText, remoteText)
    if (m && !m.conflict) {
      // Clean merge: both sets of edits survive.
      const hash = await hashText(m.merged)
      const now = Date.now()
      await pushVersion({
        path,
        at: now,
        text: localText,
        hash: L.hash,
        reason: 'conflict-merge',
        device: localDeviceName(),
      })
      const stamped: SyncMeta = {
        ...metaFor(L, slot),
        remoteRev: R.rev,
        remoteMtime: R.mtime,
      }
      const installed = await installFromRemote(
        [
          {
            ...L,
            text: m.merged,
            hash,
            size: m.merged.length,
            mtime: now,
            // Merged text is new to *both* targets, whichever one produced it.
            dirty: true,
            sync: slot === 'cloud' ? stamped : L.sync,
            folder: slot === 'folder' ? stamped : L.folder,
          },
        ],
        // The merge was of the local text as it was; an edit since means merging again.
        (p) => getRaw(p)?.hash !== L.hash,
      )
      if (!installed) {
        const fresh = getRaw(path)
        if (fresh && !fresh.deleted) return this.resolve(path, fresh, R, conflicts, remoteText)
        return
      }
      const merged = getRaw(path)
      if (merged) await this.push(path, merged, R.rev)
      return
    }

    // Overlapping edits, or no common ancestor to merge against. Keep both.
    const copy = this.conflictPath(path)
    const now = Date.now()
    const header =
      `---\nconflict-of: "${path}"\nconflict-at: ${new Date(now).toISOString()}\n---\n\n` +
      `> This is the version that was on ${this.conflictSource()} when a conflicting edit\n` +
      `> was found. Your version is still in **${path}**. Merge whatever you need from\n` +
      `> here, then delete this file.\n\n`
    const copyText = await conflictCopyText(header, remoteText)
    const copyHash = await hashText(copyText)
    await installFromRemote([
      {
        path: copy,
        kind: 'note',
        text: copyText,
        mime: 'text/markdown',
        size: copyText.length,
        hash: copyHash,
        mtime: now,
        ctime: now,
        // New to both targets: neither has ever seen this file.
        dirty: true,
        sync: {},
      },
    ])
    conflicts.push(copy)
    await this.keptAside(path, {
      baseHash: await hashText(remoteText),
      baseText: remoteText,
      remoteRev: R.rev,
      remoteMtime: R.mtime,
    })

    // Now the local version can safely take the canonical path.
    await this.push(path, L, R.rev)
  }

  /**
   * Record that the target's version has been dealt with — kept as a copy —
   * before trying to replace it.
   *
   * Without this, a push that failed after the copy was made (a dropped
   * connection, a server that will not overwrite) left the record saying the
   * target's version had never been seen, and the next run found the same
   * disagreement and made another copy: one more every run, until the push
   * finally went through. With the target's version as the base, the next run
   * sees only a local change waiting to be sent, and sends it.
   *
   * The file stays pending: its bytes are not the ones recorded here.
   */
  private async keptAside(path: string, seen: Parameters<typeof markSynced>[1]): Promise<void> {
    await markSynced(path, seen, this.cfg.slot)
  }

  /** What the conflict copy's header calls the side it came from. */
  private conflictSource(): string {
    return this.cfg.slot === 'folder' ? 'disk, in the connected folder,' : 'the server'
  }

  /**
   * Where a conflict copy goes.
   *
   * The name has to be unique or it is not a copy at all — writing one conflict
   * copy over another is precisely the content loss the copy exists to prevent,
   * and two conflicts on one note within the same minute is not exotic: a note
   * open on two machines produces exactly that. Seconds narrow the window and the
   * counter closes it, including against a copy still sitting in the vault from a
   * previous run.
   */
  private conflictPath(path: string): string {
    const dot = path.lastIndexOf('.')
    const stem = dot > 0 ? path.slice(0, dot) : path
    const ext = dot > 0 ? path.slice(dot) : ''
    const now = new Date()
    const stamp = `${ymd(now.getTime())} ${now.toTimeString().slice(0, 8).replace(/:/g, '')}`
    const base = `${stem} (conflict — ${deviceLabel} ${stamp})`
    let out = `${base}${ext}`
    for (let n = 2; getRaw(out); n++) out = `${base} ${n}${ext}`
    return out
  }
}


/**
 * A listing that cannot see the vault's own folder, refused before it can
 * delete anything. Returns the message to stop with, or undefined when the
 * listing is fine.
 *
 * `.backstage/` is a dot-folder, and not every server lists those. copyparty,
 * by default, stores a file uploaded to `.backstage/` and then leaves the whole
 * folder out of every listing; some nginx setups do the same or worse. Read
 * literally, that listing says another device deleted every file in there, and
 * the engine would replicate it: settings, folder definitions, templates, the
 * keyring and imported meetings deleted from every target, and deleted again
 * each time something wrote them back. That happened.
 *
 * So when this device holds files in `.backstage/` that it has already agreed
 * with this target, and the listing shows none of `.backstage/` at all, the
 * listing is wrong rather than the vault empty, and the run stops. A first sync
 * with a new or empty server is unaffected: `adoptTarget` has cleared the
 * records by then, so nothing here is "already agreed". A listing holding the
 * folder's old address (`backstage/`, from a backup of a vault from before the
 * rename) is let through: that is a restore, and core/backstagemove.ts brings
 * it across.
 */
export function hiddenFolderMissing(
  slot: SyncSlot,
  remote: ReadonlyMap<string, RemoteEntry>,
): ((where: string) => string) | undefined {
  const prefix = `${BACKSTAGE}/`
  for (const path of remote.keys()) {
    // The server's own record is in every vault, an emptied one included.
    if (path === SHARED_RECORD) continue
    if (path.startsWith(prefix) || isLegacyBackstage(path)) return undefined
  }
  const agreed = listAll().some(
    (f) =>
      !f.deleted &&
      f.path !== SHARED_RECORD &&
      f.path.startsWith(prefix) &&
      metaFor(f, slot).baseHash !== undefined,
  )
  if (!agreed) return undefined
  return (where) =>
    `${where} lists no ${BACKSTAGE}/ folder, though this device has synced files there. ` +
    `The server is probably hiding names that start with a dot. Nothing was changed. ` +
    `Let it list them (on copyparty, the volume flag "dots", or the "." permission), then sync again.`
}
