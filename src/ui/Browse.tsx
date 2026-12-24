/**
 * The phone's Browse tab: Tag Folders, folders and tags, and the screens they
 * open into.
 *
 * Where a wide window has a sidebar beside the list, a phone has one thing on
 * screen at a time, so a folder here is a place you go into and come back out
 * of. What is open is `browseStack` in state.ts, and the back button, a swipe
 * to the right and Android's Back all take one screen off it.
 */

import { useEffect, useLayoutEffect, useRef } from 'preact/hooks'
import { signal } from '@preact/signals'
import {
  allTags,
  attachments,
  getEntry,
  search,
  trashItems,
  unresolvedLinks,
} from '../core/vault'
import {
  folderNode,
  isGroupFolder,
  notesForSmartFolder,
  ownFolderTree,
  showsTasks,
  smartFolderById,
  smartFolderAncestors,
  smartFolderCounts,
  smartFolderError,
  smartFolderList,
  smartFolderTree,
  tasksForSmartFolder,
  type FolderNode,
  type SmartNode,
} from '../core/folders'
import { isFolderOpen, setFolderOpen } from '../core/disclosure'
import { settings, update } from '../core/settings'
import { canShare, sharedAt, sharedWith } from '../core/shared'
import { status, sync } from '../core/sync'
import { describeQuery, parseQuery } from '../core/tagquery'
import { basename, dirname } from '../core/util'
import { activeVault, hasMultipleVaults } from '../core/vaults'
import { newNoteInFolder } from './EditorPane'
import {
  folderMenu,
  folderTitle,
  newNoteInTagFolder,
  newNoteWithTag,
  newSubfolder,
  newTopFolder,
  tagFolderMenu,
  tagMenu,
} from './folderMenus'
import {
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconClose,
  IconDots,
  IconFolder,
  IconLink,
  IconNewNote,
  IconPaperclip,
  IconPencil,
  IconPeople,
  IconPlus,
  IconSearch,
  IconSettings,
  IconSync,
  IconTag,
  IconTrash,
} from './Icons'
import { openMenu, useLongPress, type MenuItem } from './Menu'
import { TabHead, TaskCards } from './Mobile'
import { FilesView, listMenu, NoteRow, NoteRows, SearchField, TrashView, UnlinkedView } from './NoteList'
import { matchPlaces, parsePaletteQuery } from './places'
import { inviteCount, SharedView } from './SharedView'
import {
  browseMove,
  browseStack,
  closePlace,
  openPlace,
  openSettings,
  query,
  scopeLabel,
  searching,
  settingsOpen,
  swipedBack,
  visibleNotes,
  type BrowsePlace,
  type BrowseStep,
} from './state'
import { openTagFolderDialog } from './TagFolderDialog'
import { VaultLock } from './VaultLock'
import { openVaultMenu } from './VaultSwitcher'

/** How many Tag Folders Browse shows before it offers the rest. */
const TILES = 6
/** How many colours there are for them; `--hue-0` and on, in phone.css. */
const HUES = 6
/** How many tags are drawn before the rest are asked for. */
const TAGS = 30

const allTagsShown = signal(false)
/** What is typed on Browse itself, kept for coming back to the results. */
const find = signal('')
let rootScroll = 0

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

/** The colour a Tag Folder wears: its place among the top-level ones, or its parent's. */
function hueOf(id: string): number {
  const root = smartFolderAncestors(id)[0]?.id ?? id
  const at = smartFolderTree.value.findIndex((n) => n.folder.id === root)
  return Math.max(0, at) % HUES
}

/* -------------------------------------------------------------- the pieces */

/** A heading over a card, with somewhere to fold it and something to add. */
function Section({
  title,
  folded,
  onFold,
  add,
  children,
}: {
  title: string
  folded?: boolean
  onFold?: () => void
  add?: { label: string; onSelect: () => void }
  children: preact.ComponentChildren
}) {
  return (
    <section class="phone-section">
      <div class="phone-section-head">
        <h2>
          {onFold ? (
            <button aria-expanded={!folded} onClick={onFold}>
              {title}
              {folded ? <IconChevronRight size={16} /> : <IconChevronDown size={16} />}
            </button>
          ) : (
            title
          )}
        </h2>
        {add && (
          <button class="phone-add" aria-label={add.label} onClick={add.onSelect}>
            <IconPlus size={20} />
          </button>
        )}
      </div>
      {!folded && children}
    </section>
  )
}

/** One line of a card: something to open, or something to do. */
function CardRow({
  icon,
  label,
  sub,
  count,
  badge,
  depth = 0,
  arrow = true,
  onClick,
  menu,
}: {
  icon: preact.ComponentChildren
  label: preact.ComponentChildren
  sub?: preact.ComponentChildren
  count?: number
  /** How many things there wait for an answer. */
  badge?: number
  depth?: number
  arrow?: boolean
  onClick: () => void
  menu?: { items: () => MenuItem[]; title: () => string; detail?: () => string }
}) {
  const press = useLongPress(menu?.items ?? (() => []), menu?.title, menu?.detail)
  return (
    <button
      class="card-row"
      style={depth ? { paddingLeft: `${14 + depth * 24}px` } : undefined}
      onClick={onClick}
      {...(menu
        ? {
            ...press,
            onContextMenu: (e: MouseEvent) => {
              e.preventDefault()
              openMenu(e, menu.items(), menu.title(), { detail: menu.detail?.() })
            },
          }
        : {})}
    >
      <span class="card-icon">{icon}</span>
      <span class="card-label">
        <span>{label}</span>
        {sub && <small>{sub}</small>}
      </span>
      {!!badge && <span class="invite-badge">{badge}</span>}
      {!!count && <span class="card-count">{count}</span>}
      {arrow && <IconChevronRight size={14} />}
    </button>
  )
}

/** "In Work. 5 notes, 2 folders": what a folder is, in a line. */
function folderDetail(node: FolderNode): string {
  const parent = dirname(node.path)
  const kids = node.children.length
  return `${parent ? `In ${basename(parent)}. ` : ''}${plural(node.count, 'note')}${
    kids ? `, ${plural(kids, 'folder')}` : ''
  }`
}

const folderRowMenu = (node: FolderNode) => ({
  items: () => folderMenu(node),
  title: () => folderTitle(node),
  detail: () => folderDetail(node),
})

const tagFolderRowMenu = (node: SmartNode) => ({
  items: () => tagFolderMenu(node),
  title: () => `${node.folder.icon ?? '🏷️'} ${node.folder.name}`,
  detail: () => tagFolderDetail(node),
})

const countWord = (node: SmartNode, n: number) => plural(n, showsTasks(node.folder) ? 'task' : 'note')

function tagFolderDetail(node: SmartNode): string {
  const id = node.folder.id
  const n = smartFolderCounts.value.get(id) ?? 0
  if (showsTasks(node.folder)) return countWord(node, n)
  const from = new Set(notesForSmartFolder(id).map((e) => e.folder).filter(Boolean)).size
  return countWord(node, n) + (from ? ` from ${plural(from, 'folder')}` : '')
}

/* ----------------------------------------------------------- Browse itself */

function FolderTreeRow({ node, depth }: { node: FolderNode; depth: number }) {
  const open = isFolderOpen(node.path)
  const kids = node.children.length > 0
  return (
    <>
      <div class="tree-row" style={{ paddingLeft: `${depth * 24}px` }}>
        {kids ? (
          <button
            class="tree-toggle"
            aria-expanded={open}
            aria-label={`${open ? 'Hide' : 'Show'} the folders in ${node.name}`}
            onClick={() => setFolderOpen(node.path, !open)}
          >
            {open ? <IconChevronDown size={16} /> : <IconChevronRight size={16} />}
          </button>
        ) : (
          <span class="tree-toggle" />
        )}
        <CardRow
          icon={<IconFolder size={22} />}
          label={node.name}
          count={node.count}
          onClick={() => openPlace({ kind: 'folder', path: node.path })}
          menu={folderRowMenu(node)}
        />
      </div>
      {open && node.children.map((c) => <FolderTreeRow key={c.path} node={c} depth={depth + 1} />)}
    </>
  )
}

function Tile({ node }: { node: SmartNode }) {
  const sf = node.folder
  const menu = tagFolderRowMenu(node)
  const press = useLongPress(menu.items, menu.title, menu.detail)
  const error = smartFolderError(sf)
  return (
    <button
      class="tile"
      data-hue={hueOf(sf.id)}
      title={error}
      onClick={() => openPlace({ kind: 'smart', id: sf.id })}
      onContextMenu={(e) => {
        e.preventDefault()
        openMenu(e, menu.items(), menu.title(), { detail: menu.detail() })
      }}
      {...press}
    >
      <span class="tile-emoji" aria-hidden="true">
        {sf.icon ?? '🏷️'}
      </span>
      <span class="tile-name">{sf.name}</span>
      {showsTasks(sf) && <IconCheck size={13} aria-label="Gathers tasks" />}
      <span class="tile-count">{error ? '!' : (smartFolderCounts.value.get(sf.id) ?? 0)}</span>
    </button>
  )
}

function TagPill({ tag, count }: { tag: string; count: number }) {
  const items = () => tagMenu(tag)
  const title = () => `#${tag}`
  const detail = () => plural(count, 'note')
  const press = useLongPress(items, title, detail)
  return (
    <button
      class="tag-pill"
      onClick={() => openPlace({ kind: 'tag', tag })}
      onContextMenu={(e) => {
        e.preventDefault()
        openMenu(e, items(), title(), { detail: detail() })
      }}
      {...press}
    >
      <span class="tag-hash">#</span>
      {tag}
      <span class="tag-count">{count}</span>
    </button>
  )
}

/** Everything the box on Browse finds: the places with that name, then the notes. */
function Found({ raw }: { raw: string }) {
  const { places } = matchPlaces(raw, 20)
  const { mode, term } = parsePaletteQuery(raw)
  const notes = mode === 'everything' ? search(term, 30).map((h) => h.entry) : []
  if (!places.length && !notes.length) return <div class="empty">Nothing matches “{raw.trim()}”.</div>
  return (
    <>
      {places.length > 0 && (
        <Section title="Folders and tags">
          <div class="card">
            {places.map((p) => (
              <CardRow
                key={p.id}
                icon={
                  p.kind === 'smart' ? (
                    <span class="card-emoji">{p.emoji}</span>
                  ) : p.kind === 'tag' ? (
                    <IconTag size={20} />
                  ) : (
                    <IconFolder size={22} />
                  )
                }
                label={p.label}
                sub={p.sub}
                onClick={() => openPlace(p.target as BrowsePlace)}
              />
            ))}
          </div>
        </Section>
      )}
      {notes.length > 0 && (
        <Section title="Notes">
          {notes.map((n) => (
            <NoteRow key={n.path} entry={n} where />
          ))}
        </Section>
      )}
    </>
  )
}

function BrowseRoot() {
  const scroller = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = rootScroll
  }, [])
  const s = settings.value
  const tops = smartFolderTree.value
  const shown = tops.slice(0, TILES)
  const folders = ownFolderTree.value.children
  const tags = allTags.value
  const raw = find.value

  return (
    <div class="mobile-view browse-screen" data-move={browseMove.value}>
      <TabHead title="Browse">
        <VaultLock size={21} />
        <button class="icon-btn" onClick={() => (settingsOpen.value = true)} aria-label="Settings">
          <IconSettings size={22} />
        </button>
      </TabHead>
      <div
        class="phone-scroll"
        ref={scroller}
        onScroll={(e) => (rootScroll = (e.currentTarget as HTMLElement).scrollTop)}
      >
        <div class="search-wrap">
          <div class="search-box">
            <IconSearch size={18} />
            <input
              type="search"
              placeholder="Find a folder, tag or note"
              aria-label="Find a folder, tag or note"
              value={raw}
              onInput={(e) => (find.value = (e.target as HTMLInputElement).value)}
            />
            {raw && (
              <button class="icon-btn search-clear" aria-label="Clear search" onClick={() => (find.value = '')}>
                <IconClose size={16} />
              </button>
            )}
          </div>
        </div>

        {raw.trim() ? (
          <Found raw={raw} />
        ) : (
          <>
            {/*
              * The vault, at the top, because it is the outermost thing this
              * screen navigates: everything below is inside whichever one is
              * open. Only once there is more than one to choose between.
              */}
            {hasMultipleVaults() && (
              <div class="card card-alone">
                <button class="card-row" onClick={(e) => openVaultMenu(e as unknown as MouseEvent)}>
                  <span class="card-icon">
                    <span class="vault-dot vault-dot-lg" style={{ background: activeVault()?.colour }} />
                  </span>
                  <span class="card-label">
                    <span>{activeVault()?.name ?? 'Slate'}</span>
                    <small>Switch vault</small>
                  </span>
                  <IconChevronRight size={14} />
                </button>
              </div>
            )}

            <Section
              title="Tag Folders"
              folded={s.collapseTagFolders}
              onFold={() => update({ collapseTagFolders: !s.collapseTagFolders })}
              add={tops.length ? { label: 'New Tag Folder', onSelect: () => openTagFolderDialog() } : undefined}
            >
              {tops.length ? (
                <>
                  <div class="tiles">
                    {shown.map((n) => (
                      <Tile key={n.folder.id} node={n} />
                    ))}
                  </div>
                  {(tops.length > TILES || smartFolderList.value.length > tops.length) && (
                    <button class="see-all" onClick={() => openPlace({ kind: 'tagfolders' })}>
                      See all {smartFolderList.value.length}
                      <IconChevronRight size={14} />
                    </button>
                  )}
                </>
              ) : (
                <div class="card">
                  <CardRow
                    icon={<IconPlus size={20} />}
                    label="New Tag Folder"
                    sub="Gathers notes by their tags, wherever they are"
                    arrow={false}
                    onClick={() => openTagFolderDialog()}
                  />
                </div>
              )}
            </Section>

            <Section
              title="Folders"
              folded={s.collapseFolders}
              onFold={() => update({ collapseFolders: !s.collapseFolders })}
              add={folders.length ? { label: 'New folder', onSelect: newTopFolder } : undefined}
            >
              <div class="card">
                {folders.length ? (
                  folders.map((c) => <FolderTreeRow key={c.path} node={c} depth={0} />)
                ) : (
                  <CardRow icon={<IconPlus size={20} />} label="New folder" arrow={false} onClick={newTopFolder} />
                )}
              </div>
            </Section>

            {tags.length > 0 && (
              <Section
                title="Tags"
                folded={s.collapseTags}
                onFold={() => update({ collapseTags: !s.collapseTags })}
              >
                <div class="tag-pills">
                  {(allTagsShown.value ? tags : tags.slice(0, TAGS)).map((t) => (
                    <TagPill key={t.tag} {...t} />
                  ))}
                </div>
                {tags.length > TAGS && !allTagsShown.value && (
                  <button class="see-all" onClick={() => (allTagsShown.value = true)}>
                    See all {tags.length}
                    <IconChevronDown size={14} />
                  </button>
                )}
              </Section>
            )}

            <Rest />
          </>
        )}
      </div>
    </div>
  )
}

/** The rest of the vault, and the app: what is not a folder or a tag. */
function Rest() {
  const off = settings.value.backend === 'none'
  const unlinked = unresolvedLinks.value.size
  return (
    <div class="card card-alone">
      {canShare.value && (
        <CardRow
          icon={<IconPeople size={22} />}
          label="Shared"
          badge={inviteCount.value}
          onClick={() => openPlace({ kind: 'shared' })}
        />
      )}
      <CardRow
        icon={<IconPaperclip size={21} />}
        label="Files"
        count={attachments.value.length}
        onClick={() => openPlace({ kind: 'files' })}
      />
      {unlinked > 0 && (
        <CardRow
          icon={<IconLink size={21} />}
          label="Unlinked mentions"
          count={unlinked}
          onClick={() => openPlace({ kind: 'unlinked' })}
        />
      )}
      <CardRow
        icon={<IconTrash size={21} />}
        label="Deleted"
        count={trashItems().length}
        onClick={() => openPlace({ kind: 'trash' })}
      />
      <CardRow
        icon={<IconSync size={21} />}
        label={off ? 'Set up sync' : 'Sync now'}
        sub={status.value.detail ?? 'Saved on this device'}
        arrow={off}
        onClick={() => (off ? openSettings('sync') : void sync())}
      />
      <CardRow icon={<IconSettings size={21} />} label="Settings" onClick={() => (settingsOpen.value = true)} />
    </div>
  )
}

/* ------------------------------------------------------------ the screens */

/** Where the back button goes, in the words the screen there uses for itself. */
function backLabel(stack: BrowseStep[]): string {
  const from = stack.at(-1)?.from
  if (from?.note) return getEntry(from.note)?.title ?? 'Back'
  if (from && from.tab !== 'browse') return from.tab[0].toUpperCase() + from.tab.slice(1)
  const below = stack.at(-2)
  return below ? placeLabel(below.at) : 'Browse'
}

export function placeLabel(at: BrowsePlace): string {
  return at.kind === 'tagfolders' ? 'Tag Folders' : scopeLabel(at)
}

/** How far right a finger goes before letting go means back. */
const BACK_AT = 80

/**
 * Swipe right to go back, from anywhere on the screen.
 *
 * iOS and Android have a gesture of their own at the very edge, which arrives
 * as a press of Back. This is the same movement started further in, and gives
 * way whenever the system takes the finger for its own.
 */
function useSwipeBack(step: BrowseStep) {
  const el = useRef<HTMLDivElement>(null)
  const drag = useRef<{ x: number; y: number; at: number; state: 'idle' | 'watching' | 'going' }>({
    x: 0,
    y: 0,
    at: 0,
    state: 'idle',
  })
  const put = (x: number, how = 'none') => {
    if (!el.current) return
    el.current.style.transition = how
    el.current.style.transform = x ? `translateX(${x}px)` : ''
  }
  const settle = 'transform 180ms cubic-bezier(0.32, 0.72, 0, 1)'
  return {
    ref: el,
    onTouchStart: (e: TouchEvent) => {
      const t = e.touches[0]
      const on = e.target as Element
      // An open row's own swipe to the right is what closes it.
      const taken = e.touches.length !== 1 || !!on.closest('input, .swipe-row[data-open="1"]')
      drag.current = { x: t.clientX, y: t.clientY, at: Date.now(), state: taken ? 'idle' : 'watching' }
    },
    onTouchMove: (e: TouchEvent) => {
      const d = drag.current
      if (d.state === 'idle') return
      const t = e.touches[0]
      const x = t.clientX - d.x
      const y = Math.abs(t.clientY - d.y)
      if (d.state === 'watching') {
        if (y > 10 || x < -10) d.state = 'idle'
        else if (x > 12 && x > y * 1.5) d.state = 'going'
        if (d.state !== 'going') return
      }
      if (e.cancelable) e.preventDefault()
      put(Math.max(0, x - 12))
    },
    onTouchEnd: (e: TouchEvent) => {
      const d = drag.current
      if (d.state !== 'going') return
      d.state = 'idle'
      const x = (e.changedTouches[0]?.clientX ?? d.x) - d.x
      const flick = x > 40 && x / Math.max(1, Date.now() - d.at) > 0.5
      if (x < BACK_AT && !flick) return put(0, settle)
      put(window.innerWidth, settle)
      setTimeout(() => {
        // Unless something else has already gone back.
        if (browseStack.value.at(-1) !== step) return
        swipedBack()
      }, 150)
    },
    onTouchCancel: () => {
      drag.current.state = 'idle'
      put(0)
    },
  }
}

function Screen({ step, stack }: { step: BrowseStep; stack: BrowseStep[] }) {
  const { ref, ...swipe } = useSwipeBack(step)
  const scroller = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (scroller.current && step.scroll) scroller.current.scrollTop = step.scroll
  }, [])
  // Results are read from the top, whatever the screen was scrolled to.
  useEffect(() => {
    if (query.value) scroller.current?.scrollTo({ top: 0 })
  }, [query.value])

  const at = step.at
  const back = backLabel(stack)
  const folder = at.kind === 'folder' ? folderNode(at.path) : undefined
  const smart = at.kind === 'smart' ? smartFolderList.value.find((n) => n.folder.id === at.id) : undefined
  const make =
    at.kind === 'folder'
      ? { label: 'New note here', run: () => newNoteInFolder(at.path) }
      : at.kind === 'tag'
        ? { label: 'New note with this tag', run: () => newNoteWithTag(at.tag) }
        : smart && !isGroupFolder(smart.folder.id) && !smartFolderError(smart.folder)
          ? { label: 'New note in this Tag Folder', run: () => newNoteInTagFolder(smart.folder) }
          : undefined

  const more = (e: MouseEvent) => {
    const items = folder ? folderMenu(folder) : smart ? tagFolderMenu(smart) : at.kind === 'tag' ? tagMenu(at.tag) : []
    if (!items.length) return openMenu(e, listMenu(), placeLabel(at))
    items.push({
      label: 'Sort and more…',
      separated: true,
      onSelect: () => openMenu(e, listMenu(), placeLabel(at)),
    })
    openMenu(e, items, placeLabel(at), {
      detail: folder ? folderDetail(folder) : smart ? tagFolderDetail(smart) : undefined,
    })
  }

  return (
    <div class="mobile-view browse-screen" data-move={browseMove.value} ref={ref} {...swipe}>
      <div class="back-bar">
        <button class="back-btn" aria-label={`Back to ${back}`} onClick={() => closePlace()}>
          <IconChevronLeft size={24} />
          <span>{back}</span>
        </button>
        <span class="spacer" />
        {at.kind === 'tagfolders' ? (
          <button class="icon-btn" aria-label="New Tag Folder" onClick={() => openTagFolderDialog()}>
            <IconPlus size={22} />
          </button>
        ) : (
          <button class="icon-btn" aria-label={`${placeLabel(at)} actions`} aria-haspopup="menu" onClick={more}>
            <IconDots size={22} />
          </button>
        )}
        {make && (
          <button class="icon-btn" aria-label={make.label} onClick={() => void make.run()}>
            <IconNewNote size={22} />
          </button>
        )}
      </div>
      <div
        class="phone-scroll list-scroll"
        ref={scroller}
        onScroll={(e) => (step.scroll = (e.currentTarget as HTMLElement).scrollTop)}
      >
        {at.kind === 'folder' ? (
          <FolderBody path={at.path} node={folder} />
        ) : at.kind === 'smart' ? (
          <TagFolderBody node={smart} />
        ) : at.kind === 'tag' ? (
          <TagBody tag={at.tag} />
        ) : at.kind === 'tagfolders' ? (
          <AllTagFolders />
        ) : (
          <>
            <ScreenTitle title={placeLabel(at)} />
            {at.kind !== 'shared' && <SearchField label={`Search ${placeLabel(at)}`} />}
            {at.kind === 'files' ? (
              <FilesView />
            ) : at.kind === 'trash' ? (
              <TrashView />
            ) : at.kind === 'unlinked' ? (
              <UnlinkedView />
            ) : (
              <SharedView />
            )}
          </>
        )}
      </div>
    </div>
  )
}

function ScreenTitle({ title, sub }: { title: string; sub?: string }) {
  return (
    <div class="screen-title">
      <h1>{title}</h1>
      {sub && <p>{sub}</p>}
    </div>
  )
}

/** The notes of a screen, or what to say when it has none. */
function ScreenNotes({ heading, where, none }: { heading: string; where?: boolean; none: string }) {
  if (visibleNotes.value.length) return <NoteRows heading={heading} where={where || searching.value} />
  return <div class="empty">{searching.value ? <>No notes match “{query.value}”.</> : none}</div>
}

function FolderBody({ path, node }: { path: string; node: FolderNode | undefined }) {
  const name = basename(path)
  const shared = sharedAt(path)
  const detail = node ? folderDetail(node) : 'This folder is no longer here.'
  return (
    <>
      <ScreenTitle title={name} sub={shared ? `${detail}. Shared ${sharedWith(shared)}` : detail} />
      <SearchField label={`Search in ${name}`} />
      {!!node?.children.length && !searching.value && (
        <Section title="Folders" add={{ label: 'New subfolder', onSelect: () => newSubfolder(node) }}>
          <div class="card">
            {node.children.map((c) => (
              <CardRow
                key={c.path}
                icon={<IconFolder size={22} />}
                label={c.name}
                count={c.count}
                onClick={() => openPlace({ kind: 'folder', path: c.path })}
                menu={folderRowMenu(c)}
              />
            ))}
          </div>
        </Section>
      )}
      <ScreenNotes
        heading={`Notes in ${name}`}
        none={node?.children.length ? `No notes in ${name} itself.` : 'Nothing here yet. Tap the pencil to start a note.'}
      />
    </>
  )
}

function TagFolderBody({ node }: { node: SmartNode | undefined }) {
  if (!node) return <div class="empty">This Tag Folder is no longer here.</div>
  const sf = node.folder
  const parsed = parseQuery(sf.query)
  const error = smartFolderError(sf)
  const rule = error
    ? 'The rule can’t be read'
    : isGroupFolder(sf.id) || !parsed.node
      ? 'Everything inside'
      : `${parsed.node.t === 'tag' ? 'Tagged ' : ''}${describeQuery(parsed.node)}`
  return (
    <>
      <div class="hero" data-hue={hueOf(sf.id)}>
        <div class="hero-top">
          <span class="hero-emoji" aria-hidden="true">
            {sf.icon ?? '🏷️'}
          </span>
          <ScreenTitle title={sf.name} sub={tagFolderDetail(node)} />
        </div>
        <button class="hero-rule" aria-label={`Edit the rule: ${rule}`} onClick={() => openTagFolderDialog(sf)}>
          <span>{rule}</span>
          <IconPencil size={16} />
        </button>
      </div>
      <SearchField label={`Search in ${sf.name}`} />
      {node.children.length > 0 && !searching.value && (
        <Section
          title={`Inside ${sf.name}`}
          add={{ label: `New Tag Folder inside ${sf.name}`, onSelect: () => openTagFolderDialog(undefined, sf.id) }}
        >
          <div class="card">
            {node.children.map((c) => (
              <TagFolderCardRow key={c.folder.id} node={c} />
            ))}
          </div>
        </Section>
      )}
      {showsTasks(smartFolderById(sf.id)) ? (
        <TaskCards items={tasksForSmartFolder(sf.id)} query={query.value} none="No tasks match this rule yet." />
      ) : (
        <ScreenNotes heading="Notes" where none="No notes match this rule yet." />
      )}
    </>
  )
}

function TagFolderCardRow({ node, depth }: { node: SmartNode; depth?: number }) {
  const sf = node.folder
  return (
    <CardRow
      icon={<span class="card-emoji">{sf.icon ?? '🏷️'}</span>}
      label={sf.name}
      count={smartFolderCounts.value.get(sf.id)}
      depth={depth}
      onClick={() => openPlace({ kind: 'smart', id: sf.id })}
      menu={tagFolderRowMenu(node)}
    />
  )
}

function TagBody({ tag }: { tag: string }) {
  const count = allTags.value.find((t) => t.tag === tag)?.count
  return (
    <>
      <ScreenTitle title={`#${tag}`} sub={plural(searching.value ? (count ?? 0) : visibleNotes.value.length, 'note')} />
      <SearchField label={`Search in #${tag}`} />
      <ScreenNotes heading="Notes" where none="No notes have this tag." />
    </>
  )
}

function AllTagFolders() {
  const tops = smartFolderTree.value.length
  return (
    <>
      <ScreenTitle
        title="Tag Folders"
        sub={`${smartFolderList.value.length}, in your order.${tops > TILES ? ' The first six show in Browse.' : ''}`}
      />
      <div class="card card-alone">
        {smartFolderList.value.map((n) => (
          <TagFolderCardRow key={n.folder.id} node={n} depth={n.depth} />
        ))}
      </div>
    </>
  )
}

export function Browse() {
  const stack = browseStack.value
  const step = stack.at(-1)
  if (!step) return <BrowseRoot key="root" />
  return <Screen key={`${stack.length}:${JSON.stringify(step.at)}`} step={step} stack={stack} />
}
