/** UI-only state: what's selected, what's filtered, which panels are open. */

import { batch, computed, signal } from '@preact/signals'
import {
  contentNotes,
  getEntry,
  getText,
  notes,
  notesByDay,
  search,
  trashFiles,
  trashTitle,
  attachments,
  unresolvedLinks,
  type SearchHit,
} from '../core/vault'
import { dailyNotePath } from '../core/daily'
import { findHeading } from '../core/markdown'
import {
  contextFor,
  inRuleCorpus,
  notesForSmartFolder,
  notesMatching,
  showsTasks,
  smartFolderById,
  taskContextFor,
} from '../core/folders'
import { parseSearch, type SearchQuery } from '../core/searchquery'
import { evaluateQuery } from '../core/tagquery'
import { settings } from '../core/settings'
import type { AppSettings, NoteIndexEntry, TaskItem, VaultFile } from '../core/types'
import type { ConnectLink } from '../core/connectlink'
import { basename, formatDate, matchesAll, searchTerms, startOfDay } from '../core/util'
import { layoutMode } from './layout'

export type Scope =
  | { kind: 'all' }
  | { kind: 'folder'; path: string }
  | { kind: 'smart'; id: string }
  | { kind: 'tag'; tag: string }
  | { kind: 'day'; date: number }
  | { kind: 'tasks' }
  | { kind: 'files' }
  | { kind: 'unlinked' }
  | { kind: 'trash' }
  | { kind: 'shared' }

export const scope = signal<Scope>({ kind: 'all' })
export const query = signal('')

/**
 * Change what the note list is showing.
 *
 * Every navigation goes through here rather than assigning `scope` directly,
 * because a search belongs to the list it was typed into. Carrying "budget"
 * from Notes into Files would hand you an empty Files list with no visible
 * reason for it — the query would be sitting in a box you have already
 * stopped looking at. So changing scope clears it, and the search box is
 * always about the list underneath it.
 */
export function setScope(s: Scope) {
  navigations++
  /*
   * On a phone a folder, a tag or any other collection is a screen inside
   * Browse, so choosing one from anywhere opens that screen; and the task list
   * is a tab. What is left, everything and a day, only changes what is listed.
   */
  if (layoutMode.value === 'compact') {
    if (isBrowsePlace(s)) return openPlace(s)
    if (s.kind === 'tasks') return showTab('tasks')
  }
  query.value = ''
  scope.value = s
}

/**
 * How many times somebody has gone somewhere — opened a note, changed what the
 * list shows. For work that navigates when it finishes: it takes this before
 * it starts, and if the count has moved by the end, somebody has gone
 * somewhere since, and the newer intent wins over the older one arriving late.
 */
let navigations = 0
export function navigationMark(): number {
  return navigations
}

/**
 * Go to a collection from somewhere that isn't the note list.
 *
 * `setScope` on its own is all the sidebar needs, because the sidebar is only
 * ever on screen beside the list it is changing — you see the result of the
 * click you just made. Nothing else has that luxury: the palette and a tag
 * tapped in the body of a note both sit *over* the editor on a phone, where
 * changing the list underneath and leaving the editor up looks exactly like
 * the command did nothing at all. So anything navigating from over the top of
 * the app comes through here, and lands you on the list it just chose.
 */
export function goToScope(s: Scope) {
  if (layoutMode.value !== 'compact') return setScope(s)
  if (s.kind === 'all') {
    showTab('notes')
  } else if (s.kind === 'day') {
    selectedDay.value = startOfDay(s.date)
    calendarMonth.value = startOfDay(s.date)
    showTab('calendar')
  }
  setScope(s)
  closeMobileEditor()
}

export const activePath = signal<string | undefined>(undefined)
export const selectedDay = signal<number>(startOfDay(Date.now()))
export const calendarMonth = signal<number>(startOfDay(Date.now()))

/**
 * Whether the note's properties form is showing (rich text only).
 *
 * Closed for every note that opens, and not a saved preference: rich text is
 * the mode where a note is a page, and a page does not start with its
 * metadata. The date under the title is what opens it, and most notes have no
 * frontmatter at all — a panel that stayed open would be an empty form at the
 * top of every one of them.
 */
export const propertiesOpen = signal(false)

/**
 * Focus mode: the note takes the whole window, and everything else stands down.
 *
 * A desktop idea only — a phone's editor is already the whole screen — so the
 * shell only ever reads it outside compact, and the button that sets it is not
 * rendered there. It is deliberately *not* a saved preference: focus mode is
 * something you enter for a stretch of writing, and an app that reopened three
 * days later with its sidebar still missing would look broken rather than
 * focused.
 */
export const editorMaximized = signal(false)

/**
 * Whether the open note is being read rather than written in.
 *
 * A note opens as a page — the whole pane given to the text, no caret in it and
 * so no keyboard covering half of it before you have read a word. Tapping the
 * note is what asks for an editing surface; the editor pane owns the switch and
 * decides which way a note opens. See editor/reading.ts for the mechanism.
 */
export const readingMode = signal(true)

/* ------------------------------------------------------------ editor mode */

export const EDITOR_MODES = [
  { id: 'rich', label: 'Rich text', detail: 'Formatting bar, no markdown symbols' },
  { id: 'live', label: 'Live preview', detail: 'Syntax shown on the line you are editing' },
  { id: 'source', label: 'Markdown source', detail: 'The file exactly as it is written' },
] as const

export type EditorModeId = (typeof EDITOR_MODES)[number]['id']

export function editorModeLabel(id: EditorModeId): string {
  return EDITOR_MODES.find((m) => m.id === id)?.label ?? id
}

/** The mode ⌘⇧M moves to next. Cycling beats three separate shortcuts. */
export function nextEditorMode(id: EditorModeId): EditorModeId {
  const i = EDITOR_MODES.findIndex((m) => m.id === id)
  return EDITOR_MODES[(i + 1) % EDITOR_MODES.length].id
}

/**
 * The Files browser, narrowed to files no note references. Off by default —
 * it is a way to work through the orphans, not a permanent view of the vault.
 */
export const orphansOnly = signal(false)

export const paletteOpen = signal(false)

/**
 * What the palette should already have in its box when it opens.
 *
 * Read once as it opens and cleared there, so it is a request rather than a
 * second copy of the query: ⌘K opens on an empty box as it always has, and
 * only the callers that mean something specific — *All commands…*, which opens
 * it on `>` — say so.
 */
export const paletteSeed = signal('')

/** Open the palette, optionally with a prefix already typed into it. */
export function openPalette(seed = '') {
  paletteSeed.value = seed
  paletteOpen.value = true
}

export const settingsOpen = signal(false)
/**
 * Which tab Settings should open on, for the places that are asking about one
 * thing in particular — "Manage vaults…" wants the Vaults tab, not whichever
 * tab was last looked at. Cleared once the dialog has honoured it.
 */
export const settingsTab = signal<string | undefined>(undefined)

/**
 * WebDAV details from a setup link (core/connectlink.ts), waiting for Settings
 * to put them in its form. Taken once, by Settings, when it opens.
 */
export const connectLink = signal<ConnectLink | undefined>(undefined)

export function openSettings(tab?: string): void {
  settingsTab.value = tab
  settingsOpen.value = true
}
export const historyOpen = signal(false)
export const lightboxPath = signal<string | undefined>(undefined)
export interface Toast {
  text: string
  kind: 'info' | 'error'
  /** One thing the toast offers to do. It dismisses itself either way. */
  action?: { label: string; run: () => void }
}

export const toast = signal<Toast | undefined>(undefined)

/* ------------------------------------------------------------ mobile shell */

export type MobileTab = 'notes' | 'tasks' | 'calendar' | 'browse'

export const mobileTab = signal<MobileTab>('notes')
/** On compact, the editor is pushed over the tab as a full-screen view. */
export const mobileEditorOpen = signal(false)

/**
 * Somewhere inside the Browse tab: any collection the list can show, and the
 * full list of Tag Folders, which is a place on a phone and nowhere else.
 */
export type BrowsePlace =
  | Extract<Scope, { kind: 'folder' | 'smart' | 'tag' | 'files' | 'unlinked' | 'trash' | 'shared' }>
  | { kind: 'tagfolders' }

export interface BrowseStep {
  at: BrowsePlace
  /**
   * Where this was opened from, when that was not the screen beneath it: a tag
   * tapped in a note goes back to the note.
   */
  from?: { tab: MobileTab; note?: string }
  /** What was typed here, and how far down it was, for coming back to. */
  query?: string
  scroll?: number
}

/**
 * The screens open in Browse, outermost first. Empty is Browse itself.
 *
 * A stack rather than one place, because Back has to mean "where I was", and
 * a folder opened from its parent, from a tag and from a search were three
 * different places to have been.
 */
export const browseStack = signal<BrowseStep[]>([])

/** Which way the last step went, for the screen to arrive from that side. */
export const browseMove = signal<'in' | 'out' | undefined>(undefined)

export function isBrowsePlace(s: Scope): s is Extract<Scope, BrowsePlace> {
  return s.kind !== 'all' && s.kind !== 'day' && s.kind !== 'tasks'
}

export function samePlace(a: BrowsePlace, b: BrowsePlace): boolean {
  if (a.kind === 'folder' && b.kind === 'folder') return a.path === b.path
  if (a.kind === 'smart' && b.kind === 'smart') return a.id === b.id
  if (a.kind === 'tag' && b.kind === 'tag') return a.tag === b.tag
  return a.kind === b.kind
}

/** What was typed in Notes, kept while another tab has the search. */
let notesQuery = ''

/** Put away what the screen being left had typed in it. */
function leaveScreen() {
  if (mobileTab.value === 'notes') notesQuery = query.value
  else if (mobileTab.value === 'browse') {
    const top = browseStack.value.at(-1)
    if (top) top.query = query.value
  }
}

/** Point the list at the screen that is now showing. */
function enterScreen() {
  const top = mobileTab.value === 'browse' ? browseStack.value.at(-1) : undefined
  const next: Scope = top && top.at.kind !== 'tagfolders' ? top.at : { kind: 'all' }
  if (next.kind === 'all' ? scope.value.kind !== 'all' : next !== scope.value) scope.value = next
  query.value = top ? (top.query ?? '') : mobileTab.value === 'notes' ? notesQuery : ''
}

/**
 * One more entry in the browser's history for each screen opened, so that Back
 * has something to go back through. Made here, inside the tap that opened the
 * screen: Chrome skips an entry a page made without one, and two presses of
 * Back in a row would close the app from inside a folder.
 */
export function markHistory() {
  if (typeof history === 'undefined') return
  history.pushState({ slate: historyDepth() + 1 }, '')
}
export function historyDepth(): number {
  if (typeof history === 'undefined') return 0
  const n = (history.state as { slate?: unknown } | null)?.slate
  return typeof n === 'number' ? n : 0
}

/** Open a screen in Browse, over whatever is showing. */
export function openPlace(at: BrowsePlace) {
  const tab = mobileTab.value
  const note = mobileEditorOpen.value ? activePath.value : undefined
  const top = browseStack.value.at(-1)
  if (tab === 'browse' && !note && top && samePlace(top.at, at)) return
  navigations++
  leaveScreen()
  const from = tab === 'browse' && !note ? undefined : { tab, note }
  batch(() => {
    browseStack.value = [...browseStack.value, { at, from }]
    browseMove.value = 'in'
    mobileTab.value = 'browse'
    if (note) closeMobileEditor()
    enterScreen()
  })
  markHistory()
}

/**
 * Leave the screen on top, for wherever it was opened from. False when Browse
 * is already at its first screen and there is nowhere to go.
 */
export function closePlace(move: 'out' | undefined = 'out'): boolean {
  const left = browseStack.value.at(-1)
  if (!left) return false
  navigations++
  batch(() => {
    browseStack.value = browseStack.value.slice(0, -1)
    browseMove.value = move
    if (left.from) {
      mobileTab.value = left.from.tab
      if (left.from.note && getEntry(left.from.note)) openNote(left.from.note)
    }
    enterScreen()
  })
  return true
}

/** When a swipe last went back, in case the system read the same swipe as Back. */
let swipedAt = 0
export function swipedBack() {
  swipedAt = Date.now()
  closePlace()
}
export function justSwipedBack(): boolean {
  return Date.now() - swipedAt < 400
}

/**
 * Go to a tab. Browse is where it was left; pressing it again goes to its first
 * screen, the way every tab bar on a phone works.
 */
export function showTab(tab: MobileTab) {
  if (tab === mobileTab.value) {
    if (tab !== 'browse' || !browseStack.value.length) return
    batch(() => {
      browseStack.value = []
      browseMove.value = 'out'
      enterScreen()
    })
    return
  }
  leaveScreen()
  batch(() => {
    mobileTab.value = tab
    browseMove.value = undefined
    enterScreen()
  })
}

/**
 * The places have changed under the stack: a folder was renamed or moved, or
 * something was deleted. `now` answers where a place is, or nothing if it has
 * gone, and a screen that has gone is one nobody can go back to.
 */
export function settlePlaces(now: (at: BrowsePlace) => BrowsePlace | undefined) {
  const next: BrowseStep[] = []
  for (const step of browseStack.value) {
    const at = now(step.at)
    if (at) next.push(at === step.at ? step : { ...step, at })
  }
  batch(() => {
    if (next.length < browseStack.value.length) browseMove.value = 'out'
    browseStack.value = next
    if (mobileTab.value === 'browse') enterScreen()
  })
}

/**
 * The window has just become phone-sized, with the wide layout's list on
 * something. A collection is a screen in Browse, so that is where it opens.
 */
export function enterCompact() {
  const s = scope.value
  const top = browseStack.value.at(-1)
  batch(() => {
    if (isBrowsePlace(s)) {
      if (!top || !samePlace(top.at, s)) browseStack.value = [{ at: s, query: query.value }]
      mobileTab.value = 'browse'
    } else {
      if (mobileTab.value === 'browse') browseStack.value = []
      if (s.kind === 'tasks') mobileTab.value = 'tasks'
      if (mobileTab.value !== 'calendar' && s.kind !== 'all') scope.value = { kind: 'all' }
    }
    browseMove.value = undefined
  })
}

/**
 * The note that asked to be opened for writing rather than reading.
 *
 * Module-level and consumed once, by the editor as it opens that note: it is a
 * message about a single opening, not a state anything else should be able to
 * read back later.
 */
let openForWriting: string | undefined
let openCaret: number | undefined
let takenCaret: number | undefined

/**
 * "Open this note, and take me to this line in it."
 *
 * Two things ask: a task tapped in a list, and a heading picked from the
 * outline. `align` is the only thing that differs between them — see
 * `editor/navTarget.ts` for why a heading goes to the top and a task to the
 * middle — so they share one message rather than having one signal each.
 *
 * A fresh object also retriggers navigation within the already-open note,
 * which is the common case for an outline and never the case for a task.
 */
export const noteNavigation = signal<
  { path: string; line: number; align: 'center' | 'start' } | undefined
>(undefined)

/**
 * Open a note from anywhere. On a phone this also pushes the editor over the
 * current tab, so tapping a note in Tasks or the calendar goes straight to the
 * note rather than silently changing something off-screen.
 *
 * `editing` is for a note that was just created to be typed into: it opens with
 * the caret in it, because there is nothing in it to read yet. `line` is the
 * opposite request — somewhere to be shown, with the caret left where it was.
 */
export function openNote(
  path: string,
  opts?: {
    editing?: boolean
    caret?: number
    /** Zero-based line to be taken to, once the note is open. */
    line?: number
    align?: 'center' | 'start'
  },
) {
  navigations++
  noteNavigation.value =
    opts?.line === undefined ? undefined : { path, line: opts.line, align: opts.align ?? 'center' }
  openForWriting = opts?.editing ? path : undefined
  openCaret = opts?.editing ? opts.caret : undefined
  activePath.value = path
  if (layoutMode.value === 'compact' && !mobileEditorOpen.value) {
    mobileEditorOpen.value = true
    markHistory()
  }
}

/**
 * Where `[[Note#Costs]]` should land, as options for `openNote`.
 *
 * The anchor has been parsed and carried through renames since wikilinks were
 * written, and until now nothing ever did anything with it: the link opened
 * the note at the top, which is the same thing a link without an anchor does.
 * A link that looks like it goes somewhere and doesn't is worse than one you
 * could not write, so a heading that has gone says so rather than quietly
 * behaving like a plain link.
 *
 * Nothing is said when there is no anchor at all, which is almost every link.
 */
export function anchorTarget(
  path: string,
  anchor: string | undefined,
): { line: number; align: 'start' } | undefined {
  if (!anchor) return undefined
  const text = getText(path)
  const heading = text ? findHeading(text, anchor) : undefined
  if (!heading) {
    notify(`No heading called “${anchor}” in that note`)
    return undefined
  }
  return { line: heading.line, align: 'start' }
}

/** True once, for a note that was opened to be written in rather than read. */
function takeEditRequest(path: string): boolean {
  const asked = openForWriting === path
  takenCaret = asked ? openCaret : undefined
  openForWriting = undefined
  openCaret = undefined
  return asked
}

/**
 * Where the caret goes in a note that was just opened for writing.
 *
 * Consumed with the request above and only meaningful straight after it: a
 * template can say where writing should start with `{{cursor}}`, and without
 * one the caret goes to the end of what the template put there rather than to
 * position 0, where the first thing typed would land inside the heading.
 */
export function takeOpenCaret(): number | undefined {
  const caret = takenCaret
  takenCaret = undefined
  return caret
}

/**
 * Which way a note opens: as a page to read, or with the caret already in it.
 *
 * Emptiness is the honest test for "brand new". There is nothing in it to read,
 * so opening it as a page would be a blank screen asking to be tapped. The
 * request covers the rest of the same case: notes the shell seeds with a
 * template — a daily note, a note created inside a Tag Folder — which are as
 * new as an empty one even though the file is not empty.
 *
 * A note in Deleted always opens as a page. There is nothing to be
 * done to it until it is restored. So does one an importer owns, until it is
 * detached — asked for or not, it would be a caret in a page that takes
 * nothing, with Done and Insert around it.
 */
export function opensForWriting(path: string, text: string, readOnly: boolean): boolean {
  // Consumed either way: a request left lying around would answer for whichever
  // note happened to be opened next.
  const asked = takeEditRequest(path)
  return !readOnly && (asked || text.trim() === '')
}

/**
 * Open a day's daily note, creating it if that day doesn't have one yet.
 *
 * The toast only appears on creation, and names the file: the note lands in
 * `Daily/`, which is rarely the folder you were looking at when you asked for
 * it, and a note that appears in a folder you cannot see is a note you think
 * you have lost.
 */
export async function openDailyNote(day: number) {
  const { path, created, caret } = await dailyNotePath(day)
  // A day that had no note has one now — its own date, or whatever template
  // `Daily/` carries. It was created to be written in, so it opens for that.
  openNote(path, { editing: created, caret })
  if (created) notify(`Created ${path}`)
}

/**
 * What a click on a calendar day is asking for.
 *
 * `filter` — narrow the list to that day, the calendar as an index of what is
 * already written. `clear` — the same click on the day already showing, which
 * takes the filter back off. `open` — that day's daily note, in the mode where
 * the calendar is a journal. `offer` — the same, on a day that hasn't got one:
 * the note is not created until the question has been answered, because a click
 * on an empty day is a guess about intent and a file written on a guess is a
 * file somebody has to go and delete.
 *
 * Split out from the click handler, and pure, so the whole rule reads in one
 * place and can be checked without a calendar to click on.
 */
export type DayIntent = 'filter' | 'clear' | 'open' | 'offer'

export function calendarDayIntent(
  mode: AppSettings['calendarDayOpens'],
  day: { hasDaily: boolean; isSelected: boolean },
): DayIntent {
  if (mode === 'daily') return day.hasDaily ? 'open' : 'offer'
  return day.isSelected ? 'clear' : 'filter'
}

/**
 * Whether the rail's day panel should list that day's notes, or leave them to
 * the column already showing them.
 *
 * Clicking a day in the default mode scopes the middle column to it, off the
 * same map the panel reads, so the two become the identical list side by side.
 * In the mode where a click opens the daily note instead, nothing scopes and
 * the panel is the only place those notes appear; and browsing a folder with
 * today still selected, the middle column is showing the folder. So what is
 * dropped is the coincidence, not the panel.
 *
 * Pure, and here rather than in the panel, for the same reason `calendarDayIntent`
 * is: a rule about two columns agreeing should be readable without either.
 */
export function dayNotesDuplicated(s: Scope, day: number): boolean {
  return s.kind === 'day' && startOfDay(s.date) === startOfDay(day)
}

export function closeMobileEditor() {
  mobileEditorOpen.value = false
  // Properties belong to the note being left, not the next one opened.
  propertiesOpen.value = false
}

/* ------------------------------------------------------------------ toasts */

let toastTimer: ReturnType<typeof setTimeout> | undefined
export function notify(
  text: string,
  kind: 'info' | 'error' = 'info',
  action?: { label: string; run: () => void },
) {
  toast.value = { text, kind, action }
  if (toastTimer) clearTimeout(toastTimer)
  // A toast with something to press has to outlast a glance at it; one that
  // only reports has said everything it has to say by the time you look.
  const ms = action ? 8000 : kind === 'error' ? 7000 : 3200
  toastTimer = setTimeout(() => (toast.value = undefined), ms)
}

export function dismissToast() {
  if (toastTimer) clearTimeout(toastTimer)
  toast.value = undefined
}

/* ------------------------------------------------------------------ search */

/**
 * What the search box searches.
 *
 * The rule is that search filters *the kind of thing the list is showing*, not
 * some fixed corpus. So Files searches files and Deleted searches deleted
 * things, and typing in either no longer swaps the list out from under you for
 * note results — which is what it used to do, while the header went on naming
 * the scope you thought you were in.
 *
 * Everything that shows notes — All Notes, a folder, a Tag Folder, a tag, a
 * day — searches notes, vault-wide. That is the convention every notes app
 * follows, and it means a search is never quietly limited to a folder you
 * happened to have open. A Tag Folder that gathers tasks lands on 'tasks' by
 * the same rule: what is in front of you is tasks.
 */
export type SearchKind = 'notes' | 'tasks' | 'files' | 'trash' | 'unlinked'

export const searchKind = computed<SearchKind>(() => {
  const s = scope.value
  switch (s.kind) {
    case 'files':
      return 'files'
    case 'trash':
      return 'trash'
    case 'unlinked':
      return 'unlinked'
    case 'tasks':
      return 'tasks'
    case 'smart':
      return showsTasks(smartFolderById(s.id)) ? 'tasks' : 'notes'
    default:
      return 'notes'
  }
})

/** What the search box and the header call what they are searching. */
export function searchLabel(k: SearchKind): string {
  switch (k) {
    case 'tasks':
      return 'Tasks'
    case 'files':
      return 'Files'
    case 'trash':
      return 'Deleted'
    case 'unlinked':
      return 'Unlinked'
    case 'notes':
      return 'Notes'
  }
}

/**
 * The query, split into the rule half and the words half.
 *
 * Only where a rule could mean something. The rule language asks questions
 * about notes and about tasks — what they are tagged, which folder they are
 * in, whether they are done — and has nothing to say about a file, a deleted
 * note or an unresolved link. So in those three lists `#work` is five
 * characters to look for, exactly as it was before the box learned any of
 * this, and the same sentence covers both halves: search filters the kind of
 * thing the list is showing.
 */
export const searchQuery = computed<SearchQuery>(() => {
  const k = searchKind.value
  if (k !== 'notes' && k !== 'tasks') return { text: query.value.trim(), rule: '' }
  return parseSearch(query.value)
})

/**
 * The terms a list has to match, empty when nothing is being searched.
 *
 * Exported because the rows mark them: a result row shows the words you typed
 * where they appear, in the title and in the snippet. The rule half is not
 * among them — marking `#work` in a note body would be underlining the reason
 * the note is in the list rather than the thing you were looking for.
 */
export const queryTerms = computed(() => searchTerms(searchQuery.value.text))

const terms = queryTerms

/** True while the search box has something in it that narrows the list. */
export const searching = computed(() => terms.value.length > 0 || !!searchQuery.value.node)

/**
 * The ranked note hits for the current query, scored once.
 *
 * Both the list and the snippets come off this, so `search()` runs a single
 * time per query rather than once for each — the scan is linear over every
 * note body, which is cheap enough to do on a keystroke and not cheap enough
 * to do twice.
 */
/**
 * How many notes the list is handed at once.
 *
 * Named because two things have to agree about it: the ranked search that
 * produces the hits, and the rule that filters them afterwards. They did not.
 */
const LIST_LIMIT = 200

const noteHits = computed<SearchHit[]>(() => {
  if (searchKind.value !== 'notes' || !terms.value.length) return []
  /*
   * Uncapped when a rule is going to filter these, because the cut has to
   * come *after* the filter and not before it. Ranking is what decides which
   * two hundred you see, and a rule is not a ranking: a note matching both
   * halves was invisible for the sole reason that two hundred notes matched
   * the words better, which is an empty answer that looks like a confident one.
   *
   * It costs nothing to ask for. The scorer already reads and ranks every
   * candidate; the limit only decides where the array is sliced.
   */
  const filtered = !!searchQuery.value.node || searchesPlace.value
  return search(searchQuery.value.text, filtered ? Infinity : LIST_LIMIT)
})

/**
 * Path -> the bit of the note the query matched.
 *
 * `search()` has always built these and the list has always thrown them away,
 * so a search showed you the opening line of each note and left you to guess
 * which word in it you were looking for. A title-only match has no body
 * position to centre on and is absent here, and the row keeps its excerpt.
 */
export const searchSnippets = computed(() => {
  const m = new Map<string, string>()
  for (const h of noteHits.value) if (h.snippet) m.set(h.entry.path, h.snippet)
  return m
})

/**
 * The current scope as a Tag Folder rule, for something that has to *store* it.
 *
 * A conversation records what it is allowed to read, in its own frontmatter, and
 * re-reads that rule on every turn — so the scope has to survive as text rather
 * than as a live object. Every scope that is a question about notes has a rule
 * that means the same thing, and the ones that are not — the task list, the
 * files browser, the trash — have no sensible answer and become the whole vault.
 *
 * A day is the interesting omission: `calendarDate` is not something the rule
 * language can ask about yet, so a conversation started from a day would
 * silently be scoped to everything. Better to say so than to imply otherwise.
 */
export function scopeRule(s: Scope): string | undefined {
  switch (s.kind) {
    case 'tag':
      return `#${s.tag}`
    case 'folder':
      return s.path ? `folder:${s.path}` : undefined
    case 'smart':
      return smartFolderById(s.id)?.query
    default:
      return undefined
  }
}

export function scopeLabel(s: Scope): string {
  switch (s.kind) {
    case 'all':
      return 'All Notes'
    case 'folder':
      return s.path.split('/').pop() || 'All Notes'
    case 'smart':
      return smartFolderById(s.id)?.name ?? 'Tag Folder'
    case 'tag':
      return `#${s.tag}`
    case 'day':
      return new Date(s.date).toLocaleDateString(undefined, {
        weekday: 'long',
        month: 'long',
        day: 'numeric',
      })
    case 'tasks':
      return 'Tasks'
    case 'files':
      return 'Files'
    case 'unlinked':
      return 'Unlinked mentions'
    case 'trash':
      return 'Deleted'
    case 'shared':
      return 'Shared'
  }
}

/** How the list is ordered, for every path through it that isn't a ranking. */
function comparator(
  sort: AppSettings['sortBy'],
): (a: NoteIndexEntry, b: NoteIndexEntry) => number {
  switch (sort) {
    case 'title':
      return (a, b) => a.title.localeCompare(b.title)
    case 'ctime':
      return (a, b) => b.ctime - a.ctime
    case 'size':
      // Largest first, which is what sorting by size is for: finding what takes the room.
      return (a, b) => b.size - a.size || a.title.localeCompare(b.title)
    default:
      return (a, b) => b.mtime - a.mtime
  }
}

/**
 * Files, in the order the sort menu says. The same four orders as notes, by
 * file name where notes go by title, so the one menu means the same thing in
 * both lists rather than nothing at all in Files.
 */
function fileComparator(sort: AppSettings['sortBy']): (a: VaultFile, b: VaultFile) => number {
  switch (sort) {
    case 'title':
      return (a, b) => basename(a.path).localeCompare(basename(b.path))
    case 'ctime':
      return (a, b) => b.ctime - a.ctime
    case 'size':
      return (a, b) => b.size - a.size || basename(a.path).localeCompare(basename(b.path))
    default:
      return (a, b) => b.mtime - a.mtime
  }
}

const MONTH_HEADING: Intl.DateTimeFormatOptions = { month: 'long', year: 'numeric' }

/** The notes shown in the middle column, after scope and search are applied. */
/**
 * Whether a search stays inside the screen it is typed on.
 *
 * On a phone a folder is a screen of its own, with *Search in Work* written in
 * its box, and Notes has the search for everything. Beside a sidebar there is
 * one box for the whole window, and it goes on searching the whole vault.
 */
const searchesPlace = computed(() => {
  const k = scope.value.kind
  return layoutMode.value === 'compact' && (k === 'folder' || k === 'smart' || k === 'tag')
})

/** Every note in the collection being shown, before order or search. */
function notesIn(s: Scope): NoteIndexEntry[] {
  switch (s.kind) {
    case 'folder':
      return notes.value.filter((n) => n.folder === s.path || n.folder.startsWith(`${s.path}/`))
    case 'smart':
      // Goes through the folder rather than its raw rule so inheritance from
      // parent folders and the group-folder union are both applied.
      return smartFolderById(s.id) ? notesForSmartFolder(s.id) : []
    case 'tag':
      return contentNotes.value.filter((n) =>
        n.tags.some((t) => t === s.tag || t.startsWith(`${s.tag}/`)),
      )
    default:
      return contentNotes.value
  }
}

export const visibleNotes = computed<NoteIndexEntry[]>(() => {
  // A scope showing files, tasks or deleted things has its own list below and
  // no notes to contribute, searching or not.
  if (searchKind.value !== 'notes') return []
  if (searching.value) {
    const node = searchQuery.value.node
    const here = searchesPlace.value ? new Set(notesIn(scope.value).map((n) => n.path)) : undefined
    /*
     * Words and a rule are two different jobs, in this order: the words rank,
     * the rule filters what they ranked. A rule on its own has nothing to rank
     * by, so those notes come back in the order the list was already in —
     * which is also the order they go back to the moment the words are deleted.
     */
    if (!terms.value.length) {
      return notesMatching(node!)
        .filter((n) => !here || here.has(n.path))
        .sort(comparator(settings.value.sortBy))
    }
    const ranked = noteHits.value.map((h) => h.entry)
    const hits = here ? ranked.filter((n) => here.has(n.path)) : ranked
    /*
     * Cut here rather than in the search, so the cap is over what survived the
     * rule rather than over what it was about to be applied to.
     *
     * And over the same notes the rule alone is about, which is the whole
     * point of `notesMatching` above: a Tag Folder has never contained the
     * template that describes it. The ranked text search deliberately reads
     * templates — looking for `#meeting` and not finding the template that
     * defines it would be worse than finding it — so without this the corpus
     * changed underneath the rule, and typing a word after `#work` to narrow
     * the answer widened it with templates `#work` had correctly left out.
     * Imported notes are left out for the same reason: a Tag Folder is over
     * your own material, and six hundred meetings tagged by an importer would
     * otherwise come back the moment a word was typed after the rule.
     */
    const about = node ? inRuleCorpus(node) : () => true
    return node
      ? hits
          .filter((n) => about(n) && evaluateQuery(node, contextFor(n)))
          .slice(0, LIST_LIMIT)
      : hits.slice(0, LIST_LIMIT)
  }

  const s = scope.value
  const sort = settings.value.sortBy
  let list: NoteIndexEntry[]

  switch (s.kind) {
    case 'folder':
      list = notesIn(s)
      // A phone lists the folders inside it above these, each with its own.
      if (layoutMode.value === 'compact') list = list.filter((n) => n.folder === s.path)
      break
    case 'smart':
    case 'tag':
      list = notesIn(s)
      break
    case 'day': {
      const paths = new Set(notesByDay.value.get(startOfDay(s.date)) ?? [])
      list = contentNotes.value.filter((n) => paths.has(n.path))
      break
    }
    case 'tasks':
      /*
       * Tasks are not notes. The row counts tasks, so it lists tasks: the
       * middle column renders them from the task index directly, the same
       * rows the rail and the phone tab use. Nothing for the note list here.
       */
      return []
    case 'trash':
      return []
    case 'files':
      return []
    case 'unlinked':
      return []
    case 'shared':
      // The folders themselves, and who wants to share one: ui/SharedView.tsx.
      return []
    default:
      /*
       * All Notes, and every other roll-up above it. The `folder` case above
       * is deliberately not one of these: browsing `Templates/` has to show
       * what is in it, which is the whole way a template gets edited.
       */
      list = contentNotes.value
  }

  const cmp = comparator(sort)

  // Pinned notes float to the top, exactly like Apple Notes.
  return [...list].sort((a, b) => (a.pinned === b.pinned ? cmp(a, b) : a.pinned ? -1 : 1))
})

/*
 * The three lists that are not notes, each filtered by the search box when the
 * search box is theirs. Matching is on what the row actually shows — a name, a
 * path, a preview — because that is what somebody typing into a list of files
 * is aiming at; the ranked full-text scorer in core/vault.ts is for note
 * bodies and stays there.
 */

export const trashList = computed(() =>
  trashFiles.value.filter(
    (f) => matchesAll(`${trashTitle(f.path)} ${f.text ?? ''}`, terms.value),
  ),
)

export const fileList = computed(() =>
  attachments.value
    .filter((f) => matchesAll(f.path, terms.value))
    .sort(fileComparator(settings.value.sortBy)),
)

export const unlinkedList = computed(() =>
  [...unresolvedLinks.value.entries()].filter(([target, sources]) =>
    matchesAll(`${target} ${sources.map((p) => getEntry(p)?.title ?? p).join(' ')}`, terms.value),
  ),
)

/**
 * Tasks for the Tasks row, filtered the same way — plus the rule, which over
 * tasks reaches `is:` and `due:` as well as the tags and folders it reaches
 * over notes. A task carries its note's tags too, so `#home due:overdue` in
 * the box is the same question a Tag Folder over tasks would have asked.
 */
export function matchingTasks(list: TaskItem[]): TaskItem[] {
  const node = searchQuery.value.node
  const today = startOfDay(Date.now())
  if (!terms.value.length && !node) return list
  return list.filter(
    (t) =>
      matchesAll(`${t.text} ${getEntry(t.path)?.title ?? t.noteTitle}`, terms.value) &&
      (!node || evaluateQuery(node, taskContextFor(t, today))),
  )
}

/** Date-bucketed sections for the note list, mirroring Apple Notes' grouping. */
export interface Section {
  title: string
  items: NoteIndexEntry[]
}

export const sections = computed<Section[]>(() => {
  const list = visibleNotes.value
  const sortBy = settings.value.sortBy
  if (query.value.trim()) return [{ title: `${list.length} found`, items: list }]

  /*
   * Pinned notes are their own section in every sort order, sorted among
   * themselves the same way everything else is. Sorting by title used to skip
   * the split entirely, which quietly un-pinned the whole list.
   */
  const pinned = list.filter((n) => n.pinned)
  const rest = list.filter((n) => !n.pinned)

  // Only the date orders are grouped by date: a list by name or by size reads straight down.
  if (sortBy === 'title' || sortBy === 'size') {
    const out: Section[] = []
    if (pinned.length) out.push({ title: 'Pinned', items: pinned })
    if (rest.length) out.push({ title: pinned.length ? 'Notes' : '', items: rest })
    return out
  }

  const now = startOfDay(Date.now())
  const day = 86_400_000
  const buckets: Section[] = [
    { title: 'Today', items: [] },
    { title: 'Yesterday', items: [] },
    { title: 'Previous 7 Days', items: [] },
    { title: 'Previous 30 Days', items: [] },
  ]
  const older = new Map<string, NoteIndexEntry[]>()

  for (const n of rest) {
    const t = startOfDay(sortBy === 'ctime' ? n.ctime : n.mtime)
    const age = (now - t) / day
    if (age <= 0) buckets[0].items.push(n)
    else if (age < 2) buckets[1].items.push(n)
    else if (age < 8) buckets[2].items.push(n)
    else if (age < 31) buckets[3].items.push(n)
    else {
      const label = formatDate(t, MONTH_HEADING)
      const arr = older.get(label)
      if (arr) arr.push(n)
      else older.set(label, [n])
    }
  }

  const out: Section[] = []
  if (pinned.length) out.push({ title: 'Pinned', items: pinned })
  for (const b of buckets) if (b.items.length) out.push(b)
  for (const [title, items] of older) out.push({ title, items })
  return out
})
