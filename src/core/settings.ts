/**
 * Settings live in two places on purpose.
 *
 *  - Device-local (IndexedDB `meta`): credentials, backend choice, device id.
 *    These must NOT sync — a WebDAV password or a Drive folder id belongs to
 *    one device, and syncing them would put secrets in the vault.
 *  - Vault-wide (.backstage/config.json): preferences you want everywhere —
 *    theme, panel visibility, image settings, attachment folder.
 *
 * The vault-wide half is written on a long timer, because a pane resizer would
 * otherwise write a file on every frame of a drag, and it is overlaid over the
 * device's own copy at boot. Two things stop that arrangement from quietly
 * undoing a change made a moment before a reload: the pending write is flushed
 * when the tab goes away, and the keys this device has changed but not yet
 * written are remembered — on disk, because the case worth defending is the
 * one where nothing got the chance to flush anything.
 */

import { signal, effect } from '@preact/signals'
import { databaseName, getMeta, setMeta } from './db'
import { claimDeviceIdentity, setDeviceName } from './vaults'
import { readBackstage, writeBackstage } from './vault'
import type { AppSettings } from './types'
import { debounce, uid } from './util'

const SHARED_KEYS = [
  'autoSync',
  'syncIntervalSec',
  'showRightRail',
  'showSidebar',
  'sidebarWidth',
  'listWidth',
  'theme',
  'editorMode',
  'editorWidth',
  'imageMaxEdge',
  'imageQuality',
  'imageFormat',
  'attachmentFolder',
  'fontSize',
  'sortBy',
  'taskGroupBy',
  'showDoneTasks',
  'calendarDayOpens',
  'quickAddTaskTarget',
  'quickAddTaskHeading',
  'quickAddNoteFolder',
  'generatedFolder',
  'collapseFolders',
  'collapseTagFolders',
  'collapseTags',
] as const

type SharedKey = (typeof SHARED_KEYS)[number]

/** Where the not-yet-written keys are kept, beside the settings themselves. */
const UNWRITTEN_KEY = 'settings.unwritten'

function defaults(): AppSettings {
  return {
    backend: 'none',
    webdav: { url: '', username: '', password: '', root: '' },
    gdrive: { clientId: '', folderId: '', folderName: 'Slate' },
    folder: { enabled: false, name: '', pollSec: 5 },
    ai: {
      provider: 'none',
      baseUrl: '',
      apiKey: '',
      visionModel: '',
      textModel: '',
      contextTokens: 16000,
      notesPerQuestion: 6,
      sendDecrypted: false,
    },
    autoSync: true,
    syncIntervalSec: 60,
    showRightRail: true,
    showSidebar: true,
    sidebarWidth: 232,
    listWidth: 320,
    theme: 'system',
    editorMode: 'rich',
    editorWidth: 'full',
    imageMaxEdge: 2000,
    imageQuality: 0.82,
    imageFormat: 'image/webp',
    attachmentFolder: 'attachments',
    fontSize: 15,
    sortBy: 'mtime',
    taskGroupBy: 'none',
    showDoneTasks: false,
    calendarDayOpens: 'filter',
    quickAddTaskTarget: 'daily',
    quickAddTaskHeading: '## Tasks',
    quickAddNoteFolder: '',
    generatedFolder: '',
    collapseFolders: false,
    collapseTagFolders: false,
    collapseTags: false,
    deviceId: uid(8),
    deviceName: guessDeviceName(),
    autoLockMinutes: 15,
    stayUnlocked: false,
    embedHosts: [],
  }
}

function guessDeviceName(): string {
  const ua = navigator.userAgent
  if (/iPhone/.test(ua)) return 'iPhone'
  if (/iPad/.test(ua)) return 'iPad'
  if (/Android/.test(ua)) return 'Android'
  if (/Mac OS X/.test(ua)) return 'Mac'
  if (/Windows/.test(ua)) return 'Windows PC'
  if (/Linux/.test(ua)) return 'Linux'
  return 'Device'
}

export const settings = signal<AppSettings>(defaults())

let loaded = false

/**
 * Fill in keys a stored settings object predates.
 *
 * The top-level spread handles new flat keys on its own, and the nested objects
 * are the trap: `{...defaults(), ...local}` replaces `ai` wholesale, so a device
 * that configured a provider before `textModel` and `contextTokens` existed gets
 * them back as `undefined` rather than as their defaults. A missing string is
 * merely a `.trim()` waiting to throw; a missing `contextTokens` is worse, since
 * it turns every budget calculation into `NaN` and the symptom is a summary that
 * silently sends one note.
 */
function withDefaults(local: Partial<AppSettings> | undefined): AppSettings {
  const base = defaults()
  return {
    ...base,
    ...local,
    ai: { ...base.ai, ...local?.ai },
    webdav: { ...base.webdav, ...local?.webdav },
    gdrive: { ...base.gdrive, ...local?.gdrive },
    folder: { ...base.folder, ...local?.folder },
  }
}

export async function loadSettings(): Promise<void> {
  const local = await getMeta<Partial<AppSettings>>('settings')
  const merged = withDefaults(local)
  /*
   * Device identity belongs to the machine, not to this vault.
   *
   * It used to be generated per settings blob, which was the same thing while
   * there was one vault per browser and quietly wrong the moment there were
   * two: one laptop would appear in version history as one device per vault,
   * each crediting only the notes it happened to be looking at. So the registry
   * holds it, and this vault's own copy — which is what a device that predates
   * the registry has — is what seeds it, so nobody's existing attribution is
   * orphaned by the upgrade.
   */
  const identity = await claimDeviceIdentity({ id: merged.deviceId, name: merged.deviceName })
  const adopted = identity.id !== local?.deviceId || identity.name !== local?.deviceName
  merged.deviceId = identity.id
  merged.deviceName = identity.name
  if (!local?.deviceId || adopted) await setMeta('settings', merged)
  /*
   * Keys this device changed but never got into the file — from a tab that was
   * killed, or a write that did not land. They outlive the session precisely
   * because that is the case nothing else covers.
   */
  const held = await getMeta<string[]>(UNWRITTEN_KEY)
  if (Array.isArray(held)) {
    for (const k of held) if ((SHARED_KEYS as readonly string[]).includes(k)) unwritten.add(k as SharedKey)
  }
  settings.value = merged
  loaded = true
  /*
   * What this device believes the shared file says. Seeded from its own copy
   * rather than left empty, so the first preference anyone changes marks only
   * itself as unwritten instead of all sixteen.
   */
  agreed = sharedSnapshot(merged)
  installFlushOnHide()
  listenToOtherWindows()
}

/*
 * Every window of a vault works from one copy of the settings.
 *
 * Each window reads them once, at load, and they used to stay that window's
 * own from then on. Two windows of one vault — the installed app and a browser
 * tab at the same address, on a phone where both are easy to leave open — could
 * then disagree for as long as both were open: one syncing with WebDAV, the
 * other on "Local only". The stored copy flipped to whichever saved last, and
 * the sync was left to whichever window happened to be in the background,
 * which on Android is woken about once a minute. A vault the iPhone pulled in
 * seconds took hours there.
 *
 * So every local save is announced, whole, to the other windows of the same
 * database, and they take it as theirs without saving it again. Whole-object
 * last-writer-wins, the same rule the stored copy already followed, but now
 * every window ends up on the same side of it.
 */
let channel: BroadcastChannel | undefined

function listenToOtherWindows(): void {
  if (typeof BroadcastChannel === 'undefined') return
  channel?.close()
  const ch = new BroadcastChannel(`slate:settings:${databaseName()}`)
  ch.onmessage = (e: MessageEvent<{ settings?: Partial<AppSettings> }>) => {
    if (e.data?.settings) adoptSettings(e.data.settings)
  }
  channel = ch
}

/**
 * Settings another window of this vault just saved. Taken as this window's
 * without being written again: that window wrote them, here and to the shared
 * file, and writing them back is how two windows would echo each other forever.
 */
function adoptSettings(incoming: Partial<AppSettings>): void {
  if (!loaded) return
  const next = withDefaults(incoming)
  suppressWrite = true
  settings.value = next
  suppressWrite = false
  agreed = sharedSnapshot(next)
}

/**
 * Overlay the vault-wide preferences read from .backstage/config.json.
 *
 * Except the ones this device has changed since it last wrote that file. The
 * shared write is on a long timer — a pane resizer would otherwise write a
 * vault file on every frame of a drag — so a reload inside the window used to
 * read back the value from before the change and silently undo it.
 *
 * Answers whether there was a file to read at all. A device installed a minute
 * ago has not been sent one yet, and boot.ts reads that `false` as "come back
 * after the first sync" rather than leaving the device on its own defaults for
 * the rest of the session.
 */
export async function applySharedSettings(): Promise<boolean> {
  const shared = await readBackstage<Partial<AppSettings>>('config.json')
  if (!shared) return false
  const next = { ...settings.value }
  for (const k of SHARED_KEYS) {
    if (unwritten.has(k)) continue
    if (shared[k] !== undefined) (next as Record<string, unknown>)[k] = shared[k]
  }
  suppressWrite = true
  settings.value = next
  suppressWrite = false
  agreed = sharedSnapshot(next)
  return true
}

let suppressWrite = false

/** The shared half of the settings, which is all config.json holds. */
function sharedSnapshot(s: AppSettings): Record<string, unknown> {
  const shared: Record<string, unknown> = {}
  for (const k of SHARED_KEYS) shared[k] = s[k as SharedKey]
  return shared
}

/**
 * The shared values as of the last write or read, and the keys that have
 * changed since. `unwritten` is what protects a local change from being
 * overwritten by a stale file — including after a crash, where nothing gets
 * the chance to flush anything.
 */
let agreed: Record<string, unknown> | undefined
const unwritten = new Set<SharedKey>()

async function writeShared(s: AppSettings): Promise<void> {
  const claimed = [...unwritten]
  const snapshot = sharedSnapshot(s)
  unwritten.clear()
  try {
    await writeBackstage('config.json', snapshot)
    agreed = snapshot
    void setMeta(UNWRITTEN_KEY, [])
  } catch (e) {
    // Still unwritten, so still worth protecting from the file on next boot.
    for (const k of claimed) unwritten.add(k)
    void setMeta(UNWRITTEN_KEY, [...unwritten])
    console.warn('[slate] could not write shared settings', e)
  }
}

function writeLocal(s: AppSettings): void {
  void setMeta('settings', s)
  void setMeta(UNWRITTEN_KEY, [...unwritten])
  channel?.postMessage({ settings: s })
}

const persistLocal = debounce(writeLocal, 200)

const persistShared = debounce((s: AppSettings) => {
  void writeShared(s)
}, 1500)

effect(() => {
  const s = settings.value
  if (!loaded || suppressWrite) return
  for (const k of SHARED_KEYS) if (!agreed || s[k] !== agreed[k]) unwritten.add(k)
  // Renaming the device renames it for every vault on this machine, because it
  // is the machine that got renamed.
  void setDeviceName(s.deviceName)
  persistLocal(s)
  persistShared(s)
})

/**
 * Write what is still sitting in a debounce, now.
 *
 * `debounce().flush()` cancels the pending call rather than running it, so the
 * work is done here — the same shape the editor uses to make sure a buffer is
 * never left unsaved (see ui/EditorPane.tsx).
 */
export function flushSettings(): void {
  const s = settings.value
  if (persistLocal.pending()) {
    persistLocal.flush()
    writeLocal(s)
  }
  if (persistShared.pending()) {
    persistShared.flush()
    void writeShared(s)
  }
}

let flushInstalled = false

/**
 * A last write when the tab goes away, on the three events that get one. None
 * of them is guaranteed — a killed tab fires nothing, and the write itself may
 * not land — which is why `unwritten` exists rather than this alone.
 */
function installFlushOnHide(): void {
  if (flushInstalled || typeof addEventListener !== 'function' || typeof document === 'undefined')
    return
  flushInstalled = true
  addEventListener('pagehide', flushSettings)
  addEventListener('beforeunload', flushSettings)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushSettings()
  })
}

export function update(patch: Partial<AppSettings>): void {
  settings.value = { ...settings.value, ...patch }
}

export function updateWebdav(patch: Partial<AppSettings['webdav']>): void {
  settings.value = { ...settings.value, webdav: { ...settings.value.webdav, ...patch } }
}

export function updateGdrive(patch: Partial<AppSettings['gdrive']>): void {
  settings.value = { ...settings.value, gdrive: { ...settings.value.gdrive, ...patch } }
}

export function updateFolder(patch: Partial<AppSettings['folder']>): void {
  settings.value = { ...settings.value, folder: { ...settings.value.folder, ...patch } }
}

export function updateAi(patch: Partial<AppSettings['ai']>): void {
  settings.value = { ...settings.value, ai: { ...settings.value.ai, ...patch } }
}
