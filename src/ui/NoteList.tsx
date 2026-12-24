/** Middle column: search, date-grouped note rows, and the alternate list views. */

import { useEffect, useRef } from 'preact/hooks'
import {
  attachmentUrl,
  createNote,
  deleteFile,
  deleteNote,
  orphanFiles,
  resolveEmbed,
  restoreFromTrash,
  emptyTrash,
  purge,
  getEntry,
  trashTitle,
} from '../core/vault'
import { dailyNoteFor } from '../core/daily'
import { excerptOf, externalSource, parseFrontmatter, setFrontmatterKey } from '../core/markdown'
import { editNote, getRaw, isExternal } from '../core/vault'
import type { AppSettings, NoteIndexEntry, VaultFile } from '../core/types'
import { basename, formatBytes, mediaClass, relativeTime, startOfDay, ymd } from '../core/util'
import { familyName, fileFamily, fileIconSvg } from '../core/filetypes'
import {
  activePath,
  fileList,
  lightboxPath,
  notify,
  openDailyNote,
  openNote,
  openPalette,
  orphansOnly,
  query,
  scope,
  queryTerms,
  scopeLabel,
  searchKind,
  searchLabel,
  searchQuery,
  searchSnippets,
  searching,
  sections,
  trashList,
  unlinkedList,
  visibleNotes,
} from './state'
import {
  allFolderPaths,
  moveNoteToFolder,
  showsTasks,
  smartFolderById,
  tasksForSmartFolder,
} from '../core/folders'
import { describeQuery } from '../core/tagquery'
import { openTagFolderDialog } from './TagFolderDialog'
import { TasksPanel } from './RightRail'
import { canSummarise, openSummary } from './SummaryDialog'
import { openAsk } from './AskDialog'
import { canAsk } from '../app/ask'
import { decryptNoteFlow, encryptNoteFlow } from './encryptionUi'
import { openMenu, useLongPress, type MenuItem } from './Menu'
import { RowBlocks } from './RowBlocks'
import { SwipeRow, type SwipeAction } from './SwipeRow'
import { Highlight } from './Highlight'
import { movedNotice, noteDragProps } from './dragNote'
import { confirmDelete, confirmDeleteFile, confirmMove } from './sharedUi'
import { openFileUses, unreadableNotice, usesLabel } from './FileUsesDialog'
import { renameFilePrompt } from './renameFile'
import { openSuggestName } from './SuggestNameDialog'
import { canSuggestName } from '../app/suggestname'
import { SharedView } from './SharedView'
import { layoutMode, toggleSidebar } from './layout'
import { IconFolder, IconImage, IconLock, IconNewNote, IconPin, IconPlus, IconSearch, IconSidebar, IconClose, IconDots } from './Icons'
import { settings, update } from '../core/settings'
import { newNoteInFolder } from './EditorPane'
import { canShareFiles, shareNote } from './shareNote'
import { printNote } from './printNote'

/** The orders the list can take, named once for the menu below. */
const SORTS: Array<[AppSettings['sortBy'], string]> = [
  ['mtime', 'Sort by date edited'],
  ['ctime', 'Sort by date created'],
  ['title', 'Sort by title'],
  ['size', 'Sort by size'],
]

/** First image embed in a note, used as the row thumbnail. */
function thumbFor(entry: NoteIndexEntry): string | undefined {
  for (const ref of entry.embeds) {
    const p = resolveEmbed(ref, entry.path)
    if (p && mediaClass(p) === 'image') {
      const url = attachmentUrl(p)
      if (url) return url
    }
  }
  return undefined
}

export function NoteRow({ entry, where }: { entry: NoteIndexEntry; /** Say which folder it is in. */ where?: boolean }) {
  const active = activePath.value === entry.path
  const thumb = thumbFor(entry)
  const sortBy = settings.value.sortBy
  const stamp = sortBy === 'ctime' ? entry.ctime : entry.mtime
  const hl = queryTerms.value
  /*
   * A result row shows the line the match is on, not the note's opening line.
   * Which word put a note in the list is the one thing the row has to answer,
   * and the first line of a long note usually says nothing about it.
   */
  const snippet = searchSnippets.value.get(entry.path)
  const longPress = useLongPress(
    () => noteMenu(entry),
    () => entry.title,
  )

  const row = (
    <button
      class="note-row"
      aria-current={active}
      onClick={() => openNote(entry.path)}
      onContextMenu={(e) => {
        e.preventDefault()
        openMenu(e, noteMenu(entry), entry.title)
      }}
      /*
       * Dragging a row onto a folder in the sidebar moves the note — the
       * pointer shorthand for the *Move to…* below, which is still what touch
       * uses and still what the menu offers.
       */
      {...noteDragProps(entry.path)}
      {...longPress}
    >
      <span class="note-row-main">
        <span class="note-row-title">
          <Highlight text={entry.title} terms={hl} />
        </span>
        <span class="note-row-sub">
          {/* Sorted by size, the row says the size: the number the list is in order of. */}
          <span class="note-row-date">{sortBy === 'size' ? formatBytes(entry.size) : relativeTime(stamp)}</span>
          <span class="note-row-excerpt">
            {snippet ? (
              <Highlight text={snippet} terms={hl} />
            ) : entry.encrypted === 'sealed' ? (
              'Encrypted note'
            ) : (
              entry.excerpt || 'No additional text'
            )}
          </span>
        </span>
        {where && entry.folder && (
          <span class="note-row-where">
            <IconFolder size={13} />
            <span>{entry.folder.split('/').join(' / ')}</span>
          </span>
        )}
      </span>
      <span class="note-row-badges">
        {entry.pinned && <IconPin />}
        {entry.encrypted && <IconLock aria-label="Encrypted" />}
        {!thumb && entry.embeds.length > 0 && <IconImage />}
      </span>
      {thumb && <img class="note-row-thumb" src={thumb} alt="" loading="lazy" />}
    </button>
  )

  return (
    <SwipeRow
      id={entry.path}
      actions={[
        { label: 'Move', onSelect: () => openMoveMenu(entry) },
        {
          label: 'Delete',
          danger: true,
          onSelect: async () => {
            if (!confirmDelete(entry.path, entry.title)) return
            await deleteNote(entry.path)
            if (activePath.value === entry.path) activePath.value = undefined
            notify(`Moved "${entry.title}" to Deleted`)
          },
        },
      ]}
    >
      {row}
    </SwipeRow>
  )
}

/**
 * The folder picker, as a second menu rather than a dialog: it reuses the same
 * sheet on touch, so moving a note is two taps in the same place.
 */
function openMoveMenu(entry: NoteIndexEntry) {
  const folders = ['', ...allFolderPaths.value].filter((p) => p !== entry.folder)
  if (!folders.length) {
    notify('There are no other folders yet')
    return
  }
  openMenu(
    { clientX: window.innerWidth / 2, clientY: window.innerHeight / 2 },
    folders.map((path) => ({
      label: path || 'Vault root',
      onSelect: async () => {
        if (!confirmMove(entry.path, path)) return
        const dest = await moveNoteToFolder(entry.path, path)
        activePath.value = dest
        notify(movedNotice(entry.path, dest, path))
      },
    })),
    `Move "${entry.title}" to`,
  )
}

/**
 * The ⋯ menu on the list header: things that act on the list as a whole.
 *
 * Sort comes first, being what it is opened for most. It had a dropdown of its
 * own beside this button, which left a narrow list no room for its title. The
 * rest is here because the point of this menu is that the actions in it are
 * *findable* — an action reachable only by knowing its name in a palette is an
 * action most people never discover exists.
 */
export function listMenu(): MenuItem[] {
  const items: MenuItem[] = SORTS.map(([id, label]) => ({
    label,
    checked: settings.value.sortBy === id,
    onSelect: () => update({ sortBy: id }),
  }))
  const sorts = items.length

  if (canSummarise()) {
    const n = visibleNotes.value.length
    items.push({
      label:
        n === 0 ? 'Summarise these notes…' : n === 1 ? 'Summarise this note…' : `Summarise these ${n} notes…`,
      separated: true,
      onSelect: openSummary,
    })
  }

  if (canAsk()) {
    items.push({
      label: 'Ask these notes…',
      separated: items.length === sorts,
      onSelect: () => openAsk(),
    })
  }

  items.push({
    label: layoutMode.value === 'compact' ? 'All commands…' : 'All commands… (⌘K)',
    separated: true,
    /*
     * Seeded with `>`, because this row says *all* of them. Opening the plain
     * palette showed the four commands it leads with and a dozen recent notes,
     * which is a promise of the whole list answered with a sample of it.
     */
    onSelect: () => openPalette('>'),
  })

  return items
}

/** Actions on a note row, shared by right-click and long-press. */
export function noteMenu(entry: NoteIndexEntry): MenuItem[] {
  const f = getRaw(entry.path)
  const folders = ['', ...allFolderPaths.value].filter((p) => p !== entry.folder)

  /*
   * A note an importer owns shows up here only while browsing its folder, and
   * what on this menu would write to it is off: a pin is an edit, written over
   * on the importer's next run. Moving it is not an edit — the importer finds
   * its files by `uid:` wherever they are (docs/calendar-contacts.md §6.2) —
   * so Move stays. Detach is on the note itself.
   */
  const imported = isExternal(entry)

  return [
    ...(imported
      ? []
      : [
          {
            label: entry.pinned ? 'Unpin' : 'Pin to top',
            onSelect: async () => {
              // From the text as it is when the write happens, not as it was
              // when the menu opened: a note that changed in between had the
              // change written back over by the pin.
              const pinned = await editNote(entry.path, (text) =>
                /*
                 * Asked again here, under the note's lock: the menu was built
                 * from the note as it was when it opened, and a pull that made
                 * it an import in between would otherwise have a pin written
                 * into a file the importer owns.
                 */
                externalSource(parseFrontmatter(text).data) !== undefined
                  ? undefined
                  : setFrontmatterKey(text, 'pinned', entry.pinned ? 'false' : 'true'),
              )
              if (!pinned)
                notify(
                  `"${entry.title}" changed before it could be ${entry.pinned ? 'unpinned' : 'pinned'}.`,
                  'error',
                )
            },
          },
        ]),
    /*
     * Not on an import either. A copy made beside it lands in the importer's
     * folder, which is emptied wholesale, and still says `start:`, which puts
     * the meeting on the agenda twice. What a copy would be for is covered by
     * the note's own two actions: Write notes, for notes that stay with the
     * meeting, and Detach, to make the meeting itself yours.
     */
    ...(imported
      ? []
      : [
          {
            label: 'Duplicate',
            onSelect: async () => {
              if (!f) return
              openNote(await createNote(entry.folder, `${entry.title} copy`, f.text ?? ''))
            },
          },
        ]),
    ...(imported
      ? []
      : [
          entry.encrypted
            ? { label: 'Remove encryption…', separated: true, onSelect: () => decryptNoteFlow(entry.path) }
            : { label: 'Encrypt…', separated: true, onSelect: () => encryptNoteFlow(entry.path) },
        ]),
    {
      /*
       * One item, two behaviours, and the label says which you are getting:
       * a phone opens the share sheet — the only way from here into Mail —
       * and everything else saves the file.
       */
      label: canShareFiles() ? 'Share…' : 'Export as Markdown',
      separated: true,
      onSelect: () => shareNote(entry.path),
    },
    {
      // Paper, or a PDF: the print dialog is where "Save as PDF" lives.
      label: 'Print…',
      onSelect: () => printNote(entry.path),
    },
    {
      label: folders.length ? 'Move to…' : 'Move to… (no other folders)',
      disabled: !folders.length,
      separated: true,
      onSelect: () => openMoveMenu(entry),
    },
    {
      label: 'Delete',
      danger: true,
      separated: true,
      onSelect: async () => {
        if (!confirmDelete(entry.path, entry.title)) return
        await deleteNote(entry.path)
        if (activePath.value === entry.path) activePath.value = undefined
        notify(`Moved "${entry.title}" to Deleted`)
      },
    },
  ]
}

/**
 * The one thing a day filter is missing: a way to write *about* that day.
 *
 * The palette has had "open today's note" all along, but only for today, and
 * only if you know the palette. Sitting at the top of a day's list it reads as
 * what it is — the note this day doesn't have yet — and it disappears the
 * moment the day has one.
 */
function DailyNoteRow({ day }: { day: number }) {
  return (
    <button class="daily-row" onClick={() => void openDailyNote(day)}>
      <IconPlus size={14} />
      <span>Create daily note</span>
      <span class="daily-row-name">{ymd(day)}.md</span>
    </button>
  )
}

/**
 * What the rule half of the query is doing, and the offer to keep it.
 *
 * Present only when there is a rule in the box, which means it is invisible to
 * every search that is only words — the overwhelming majority — and appears
 * the moment somebody types a `#`. It says the rule back in the same plain
 * English the Tag Folder dialog uses, because a rule you cannot read is a
 * filter you have to take on trust, and it names the words separately so the
 * two halves of the line are visibly two halves.
 *
 * A rule that does not parse says so here instead. Nothing is filtered by it
 * in the meantime — the list is the plain text search it always was — so this
 * line is the only thing that tells you the `#` you typed has not landed yet.
 */
function SearchRule() {
  const { rule, node, text, error } = searchQuery.value
  if (!rule) return null
  const kind = searchKind.value

  return (
    <div class="search-rule" data-error={error ? '1' : '0'}>
      <span class="search-rule-text">
        {error ? (
          error
        ) : (
          <>
            {kind === 'tasks' ? 'Tasks ' : 'Notes '}
            <strong>{describeQuery(node!)}</strong>
            {text && <> · searching for “{text}”</>}
          </>
        )}
      </span>
      {node && (
        /*
         * A Tag Folder holds a rule and nothing else, so the words are not
         * part of what gets saved. The button says "rule" rather than "search"
         * for that reason, and the dialog it opens shows exactly what it is
         * about to keep before anything is written.
         */
        <button
          class="search-rule-save"
          title={
            text
              ? `Save “${rule}” as a Tag Folder. The words “${text}” are a search, not part of the rule.`
              : `Save “${rule}” as a Tag Folder`
          }
          onClick={() =>
            openTagFolderDialog({ query: rule, shows: kind === 'tasks' ? 'tasks' : 'notes' })
          }
        >
          Save rule…
        </button>
      )}
    </div>
  )
}

/** The search box, and what the rule half of it is doing. */
export function SearchField({ label }: { label: string }) {
  return (
    <div class="search-wrap">
      <div class="search-box">
        <IconSearch size={14} />
        <input
          type="search"
          placeholder={label}
          value={query.value}
          onInput={(e) => (query.value = (e.target as HTMLInputElement).value)}
          aria-label={label}
        />
        {query.value && (
          <button
            class="icon-btn search-clear"
            aria-label="Clear search"
            style={{ width: 18, height: 18 }}
            onClick={() => (query.value = '')}
          >
            <IconClose size={13} />
          </button>
        )}
      </div>
      <SearchRule />
    </div>
  )
}

/**
 * The notes in the current scope, as rows under their headings.
 *
 * `heading` puts them all under one, for a screen that is about a place rather
 * than about when things were written.
 */
export function NoteRows({ heading, where }: { heading?: string; where?: boolean }) {
  const all =
    heading !== undefined && !query.value.trim()
      ? [{ title: heading, items: visibleNotes.value }]
      : sections.value
  return (
    <>
      {all.map((sec, i) => (
        <div key={sec.title}>
          {sec.title && <div class="section-label">{sec.title}</div>}
          <RowBlocks
            items={sec.items}
            before={all.slice(0, i).reduce((n, s) => n + s.items.length, 0)}
            holds={(n) => n.path === activePath.value}
            row={(n) => <NoteRow key={n.path} entry={n} where={where} />}
          />
        </div>
      ))}
    </>
  )
}

export function NoteList({ children }: { children?: preact.ComponentChildren }) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const s = scope.value
  const compact = layoutMode.value === 'compact'

  // Keep the selected row in view when selection moves from elsewhere
  // (keyboard nav, a wikilink jump, the command palette).
  useEffect(() => {
    const el = scrollRef.current?.querySelector('[aria-current="true"]')
    el?.scrollIntoView({ block: 'nearest' })
  }, [activePath.value])

  const newNote = async () => {
    const folder = s.kind === 'folder' ? s.path : ''
    let body = ''
    if (s.kind === 'tag') body = `#${s.tag}\n\n`
    await newNoteInFolder(folder, 'Untitled', { seed: body })
  }

  // A Tag Folder set to gather tasks shows tasks here instead of notes.
  const taskFolder = s.kind === 'smart' && showsTasks(smartFolderById(s.id))

  // The day a "create daily note" row would be for, when there isn't one yet.
  const dayNeedingDaily =
    s.kind === 'day' && !query.value && !dailyNoteFor(startOfDay(s.date))
      ? startOfDay(s.date)
      : undefined

  /*
   * Searching renames the header, because the old one was a lie: the list
   * underneath is a handful of results and the header went on saying "All
   * Notes". It names what is being searched rather than just saying "Search",
   * since that is the one thing the screen otherwise never states — the
   * placeholder said it, and the placeholder is gone the moment you type.
   */
  const kind = searchKind.value
  const title = searching.value ? `Search ${searchLabel(kind)}` : scopeLabel(s)

  return (
    <div class="pane list-pane">
      <div class={compact ? 'pane-head mobile-head' : 'pane-head'}>
        {!compact && (
          <button class="icon-btn" onClick={toggleSidebar} title="Toggle sidebar (⌘\)">
            <IconSidebar />
          </button>
        )}
        {compact ? <h1>Notes</h1> : <span class="pane-title">{title}</span>}
        <span class="spacer" />
        {/*
          * Things that act on *the list you are looking at* need somewhere to
          * live, and a command palette is not that somewhere — it is where you
          * go when you already know what a thing is called.
          */}
        <button
          class="icon-btn"
          aria-label="List actions"
          title="Sort and more"
          onClick={(e) => openMenu(e, listMenu(), compact ? 'Notes' : title)}
        >
          <IconDots size={19} />
        </button>
        <button class="icon-btn" onClick={newNote} title="New note (⌘N)">
          <IconNewNote />
        </button>
      </div>

      <SearchField label={compact ? 'Search all notes' : `Search ${searchLabel(kind)}`} />

      {/*
        * A search filters the list that is here; it never replaces it. Typing
        * in Files used to swap the whole pane for note results, so the one
        * thing you could not do from the Files browser was find a file.
        */}
      <div class="list-scroll" ref={scrollRef}>
        {s.kind === 'trash' ? (
          <TrashView />
        ) : s.kind === 'files' ? (
          <FilesView />
        ) : s.kind === 'unlinked' ? (
          <UnlinkedView />
        ) : s.kind === 'shared' && !query.value ? (
          <SharedView />
        ) : s.kind === 'tasks' ? (
          /*
           * The Tasks row lists tasks, not the notes that happen to contain
           * them: it counts tasks in the sidebar, and a list of note titles is
           * one click short of what the count promised.
           */
          <TasksPanel
            query={query.value}
            empty={
              <>
                Type <code>- [ ]</code> in any note to add a task. Every one in the vault turns up
                here.
              </>
            }
          />
        ) : taskFolder ? (
          /*
           * A Tag Folder that gathers tasks puts them here, where its notes
           * would otherwise be. The same rows the rail and the phone's Tasks
           * tab use, so a task is the same thing to tick and to date wherever
           * it turns up.
           */
          <TasksPanel
            items={tasksForSmartFolder(s.kind === 'smart' ? s.id : '')}
            query={query.value}
            empty={<>No tasks match this folder’s rule yet.</>}
          />
        ) : visibleNotes.value.length === 0 ? (
          <>
            {dayNeedingDaily !== undefined && <DailyNoteRow day={dayNeedingDaily} />}
            <div class="empty">
              {query.value ? (
                <>No notes match “{query.value}”.</>
              ) : s.kind === 'day' ? (
                <>Nothing filed under this day yet.</>
              ) : (
                <>
                  Nothing here yet.
                  <br />
                  {compact ? 'Tap + to write your first note.' : 'Press ⌘N to start a note.'}
                </>
              )}
            </div>
          </>
        ) : (
          <>
            {dayNeedingDaily !== undefined && <DailyNoteRow day={dayNeedingDaily} />}
            <NoteRows />
          </>
        )}
      </div>
      {/* The pane's own resize handle, mounted by the shell. */}
      {children}
    </div>
  )
}

/** Restore one deleted thing and open it where it lands. */
async function restoreItem(path: string) {
  const p = await restoreFromTrash(path)
  openNote(p)
  notify('Restored')
}

/** Permanently delete one deleted thing, after asking. */
async function purgeItem(path: string) {
  const name = trashTitle(path)
  if (!confirm(`Permanently delete "${name}"? This cannot be undone.`)) return
  if (activePath.value === path) activePath.value = undefined
  await purge(path)
  notify(`Deleted "${name}" for good`)
}

/** Actions on a deleted note or file, shared by the menu and the swipe. */
function trashMenu(f: { path: string }): MenuItem[] {
  return [
    { label: 'Restore', onSelect: () => restoreItem(f.path) },
    {
      label: 'Delete permanently',
      danger: true,
      separated: true,
      onSelect: () => purgeItem(f.path),
    },
  ]
}

/**
 * One row in Deleted.
 *
 * The same shape as a note row and a file row — title, date, preview, and a
 * thumbnail when there is an image to show — rather than the two-line variant
 * with its own Restore and Delete buttons it used to be. The buttons are gone:
 * right-click gives the menu on a pointer, a swipe gives the same two actions
 * on touch, and both were already here doing the job.
 *
 * Its own component so `useLongPress` sits at a stable hook position as the
 * list shortens under it.
 */
function TrashRow({ f }: { f: VaultFile }) {
  const name = trashTitle(f.path)
  const url = mediaClass(f.path) === 'image' ? attachmentUrl(f.path) : undefined
  const longPress = useLongPress(
    () => trashMenu(f),
    () => name,
  )

  return (
    <SwipeRow
      id={f.path}
      actions={[
        { label: 'Restore', onSelect: () => restoreItem(f.path) },
        { label: 'Delete', danger: true, onSelect: () => purgeItem(f.path) },
      ]}
    >
      {/*
        * A deleted note you cannot read is a deleted note you cannot decide
        * about, so the row opens it — read-only in the editor, or in the
        * lightbox when what was deleted was a file rather than a note.
        */}
      <button
        class="note-row"
        aria-current={activePath.value === f.path}
        onClick={() => (f.kind === 'attachment' ? (lightboxPath.value = f.path) : openNote(f.path))}
        onContextMenu={(e) => {
          e.preventDefault()
          openMenu(e, trashMenu(f), name)
        }}
        {...longPress}
      >
        <span class="note-row-main">
          <span class="note-row-title">
            <Highlight text={name} terms={queryTerms.value} />
          </span>
          <span class="note-row-sub">
            <span class="note-row-date">{relativeTime(f.mtime)}</span>
            <span class="note-row-excerpt">
              <Highlight
                text={(f.text !== undefined ? excerptOf(f.text) : '') || formatBytes(f.size)}
                terms={queryTerms.value}
              />
            </span>
          </span>
        </span>
        {url && <img class="note-row-thumb" src={url} alt="" loading="lazy" />}
      </button>
    </SwipeRow>
  )
}

export function TrashView() {
  const items = trashList.value
  const q = searching.value
  if (!items.length)
    return <div class="empty">{q ? <>Nothing deleted matches “{query.value}”.</> : 'Nothing deleted.'}</div>
  return (
    <>
      <div class="section-label section-label-row">
        <span>
          {q ? `${items.length} found` : `${items.length} deleted item${items.length === 1 ? '' : 's'}`}
        </span>
        {/*
          * Emptying it is the one action about the whole list rather than
          * about a row, so it lives on the list's own header — and it is
          * spelled out, because the confirm is the only thing standing between
          * a stray tap and everything in here.
          *
          * It goes away during a search. "Empty Trash" over a filtered list
          * either means the wrong thing or does it, and neither is a button
          * worth having.
          */}
        {!q && (
        <button
          class="list-action list-action-danger"
          onClick={async () => {
            if (
              !confirm(
                `Permanently delete all ${items.length} item${items.length === 1 ? '' : 's'}? This cannot be undone.`,
              )
            )
              return
            if (activePath.value && items.some((f) => f.path === activePath.value))
              activePath.value = undefined
            const n = await emptyTrash()
            notify(`Deleted ${n} item${n === 1 ? '' : 's'} for good`)
          }}
        >
          Empty Trash
        </button>
        )}
      </div>
      {items.map((f) => (
        <TrashRow key={f.path} f={f} />
      ))}
    </>
  )
}

/** Actions on a file, shared by right-click, long-press and the swipe. */
function fileMenu(f: { path: string }): MenuItem[] {
  const name = basename(f.path)
  return [
    { label: 'Open', onSelect: () => (lightboxPath.value = f.path) },
    { label: `${usesLabel(f.path)}…`, onSelect: () => openFileUses(f.path) },
    { label: 'Rename…', onSelect: () => renameFilePrompt(f.path) },
    ...(canSuggestName(f.path)
      ? [{ label: 'Suggest a name…', onSelect: () => openSuggestName(f.path) }]
      : []),
    {
      label: 'Copy path',
      onSelect: async () => {
        try {
          await navigator.clipboard.writeText(f.path)
          notify('Path copied')
        } catch {
          notify('Could not copy the path', 'error')
        }
      },
    },
    {
      label: 'Delete',
      danger: true,
      separated: true,
      onSelect: async () => {
        if (!confirmDeleteFile(f.path)) return
        await deleteFile(f.path)
        notify(`Moved ${name} to Deleted`)
      },
    },
  ]
}

function FileRow({ f, orphan }: { f: VaultFile; orphan: boolean }) {
  const kind = mediaClass(f.path)
  const url = kind === 'image' ? attachmentUrl(f.path) : undefined
  const longPress = useLongPress(
    () => fileMenu(f),
    () => basename(f.path),
  )
  const actions: SwipeAction[] = [
    { label: 'Rename', onSelect: () => renameFilePrompt(f.path) },
    {
      label: 'Delete',
      danger: true,
      onSelect: async () => {
        if (!confirmDeleteFile(f.path)) return
        await deleteFile(f.path)
        notify(`Moved ${basename(f.path)} to Deleted`)
      },
    },
  ]

  return (
    <SwipeRow id={f.path} actions={actions}>
      <button
        class="note-row"
        data-orphan={orphan ? '1' : '0'}
        onClick={() => (lightboxPath.value = f.path)}
        onContextMenu={(e) => {
          e.preventDefault()
          openMenu(e, fileMenu(f), basename(f.path))
        }}
        {...longPress}
      >
        <span class="note-row-main">
          <span class="note-row-title">
            <Highlight text={basename(f.path)} terms={queryTerms.value} />
          </span>
          <span class="note-row-sub">
            {/*
              * A date where a note row and a deleted row both put one. The
              * media kind moves into the preview line beside the size and the
              * path, which is where the rest of the file's details already are.
              */}
            <span class="note-row-date">{relativeTime(f.mtime)}</span>
            {orphan && (
              <span class="orphan-tag" title={['No note references this file.', unreadableNotice()].filter(Boolean).join(' ')}>
                Orphaned
              </span>
            )}
            <span class="note-row-excerpt">
              {familyName(fileFamily(f.path))} · {formatBytes(f.size)} ·{' '}
              <Highlight text={f.path} terms={queryTerms.value} />
            </span>
          </span>
        </span>
        {url ? (
          <img class="note-row-thumb" src={url} alt="" loading="lazy" />
        ) : (
          /* No picture to show, so the file shows what kind of file it is —
             the same mark it wears on the card an embed of it makes. */
          <span
            class="note-row-thumb note-row-kind"
            dangerouslySetInnerHTML={{ __html: fileIconSvg(f.path, 22) }}
          />
        )}
      </button>
    </SwipeRow>
  )
}

export function FilesView() {
  const all = fileList.value
  const q = searching.value
  const orphans = orphanFiles.value
  // The filter turns itself off once there is nothing left to work through,
  // rather than leaving the browser looking empty.
  const only = orphansOnly.value && orphans.size > 0
  const items = only ? all.filter((f) => orphans.has(f.path)) : all

  if (!all.length)
    return q ? (
      <div class="empty">No files match “{query.value}”.</div>
    ) : (
      <div class="empty">
        No files yet.
        <br />
        Paste or drop an image, PDF or video into a note.
      </div>
    )
  return (
    <>
      <div class="section-label section-label-row">
        <span>
          {q
            ? `${items.length} found`
            : only
              ? `${items.length} of ${all.length} files`
              : `${all.length} file${all.length === 1 ? '' : 's'}`}
        </span>
        {orphans.size > 0 && (
          <button
            class="list-action"
            aria-pressed={only}
            title={
              only
                ? 'Show every file again'
                : `Show only files that no note references. ${unreadableNotice() ?? 'They are safe to delete, or worth linking somewhere.'}`
            }
            onClick={() => (orphansOnly.value = !only)}
          >
            {orphans.size} orphaned
          </button>
        )}
      </div>
      {items.map((f) => (
        <FileRow key={f.path} f={f} orphan={orphans.has(f.path)} />
      ))}
    </>
  )
}

export function UnlinkedView() {
  const items = unlinkedList.value
  const q = searching.value
  if (!items.length)
    return (
      <div class="empty">
        {q ? <>No unlinked mentions match “{query.value}”.</> : 'Every link resolves. Nice.'}
      </div>
    )
  return (
    <>
      <div class="section-label">
        {q ? `${items.length} found` : 'Links pointing at notes that don’t exist yet'}
      </div>
      {items.map(([target, sources]) => (
        <div key={target} class="note-row" style={{ cursor: 'default' }}>
          <span class="note-row-main">
            <span class="note-row-title">
              <Highlight text={target} terms={queryTerms.value} />
            </span>
            <span class="note-row-sub">
              <span class="note-row-excerpt">
                linked from {sources.map((p) => getEntry(p)?.title ?? p).join(', ')}
              </span>
            </span>
          </span>
          <span class="note-row-badges">
            <button
              class="status-btn"
              onClick={async () => {
                await newNoteInFolder('', target, { fallback: `# ${target}\n\n` })
              }}
            >
              Create
            </button>
          </span>
        </div>
      ))}
    </>
  )
}
