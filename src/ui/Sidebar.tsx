/** Smart lists, the folder tree, Tag Folders, and tags. */

import { useEffect, useRef } from 'preact/hooks'
import { allTags, attachments, contentNotes, tasks, trashItems, unresolvedLinks } from '../core/vault'
import {
  isFolderOpen,
  isSharedOpen,
  isTagFolderOpen,
  setFolderOpen,
  setSharedOpen,
  setTagFolderOpen,
} from '../core/disclosure'
import {
  folderNode,
  ownFolderTree,
  showsTasks,
  smartFolderCounts,
  smartFolderError,
  smartFolders,
  smartFolderTree,
  type FolderNode,
  type SmartNode,
} from '../core/folders'
import { scope, setScope, type Scope } from './state'
import { openMenu, useLongPress, type MenuItem } from './Menu'
import { openTagFolderDialog } from './TagFolderDialog'
import { folderDropProps } from './dragNote'
import { closeDrawer } from './layout'
import { folderMenu, folderTitle, newTopFolder, tagFolderMenu } from './folderMenus'
import { canShare, sharedAt, sharedFolders, sharedWith, sharing } from '../core/shared'
import { inviteCount, openNewShared } from './SharedView'
import { revealedFolder } from './whereMenu'
import {
  IconCheck,
  IconChevron,
  IconFolder,
  IconLink,
  IconNotes,
  IconPaperclip,
  IconPeople,
  IconPlus,
  IconTag,
  IconTrash,
} from './Icons'
import { settings, update } from '../core/settings'

function sameScope(a: Scope, b: Scope): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'folder' && b.kind === 'folder') return a.path === b.path
  if (a.kind === 'tag' && b.kind === 'tag') return a.tag === b.tag
  if (a.kind === 'smart' && b.kind === 'smart') return a.id === b.id
  return a.kind !== 'day'
}

/** Selecting anything in the sidebar dismisses it when it's a drawer. */
function select(s: Scope) {
  setScope(s)
  closeDrawer()
}

function Row({
  target,
  icon,
  name,
  shared,
  count,
  badge,
  indent = 0,
  drop,
  onContextMenu,
  longPress,
  reveal,
  children,
}: {
  target: Scope
  icon: preact.ComponentChildren
  name: preact.ComponentChildren
  /** Who a shared folder is shared with. Marks the row. */
  shared?: string
  count?: number
  /** How many things here wait for an answer. */
  badge?: number
  indent?: number
  /** Folder path a dragged note lands in, for the rows that take one. */
  drop?: string
  onContextMenu?: (e: MouseEvent) => void
  longPress?: ReturnType<typeof useLongPress>
  /** Set when this row has been asked to come into view; see whereMenu.tsx. */
  reveal?: { flash: boolean }
  children?: preact.ComponentChildren
}) {
  const current = sameScope(scope.value, target)
  const ref = useRef<HTMLButtonElement>(null)
  // Also on mount: the row may only exist because its folders were just opened.
  useEffect(() => {
    if (reveal) ref.current?.scrollIntoView({ block: 'nearest' })
  }, [reveal])
  return (
    <button
      ref={ref}
      class="side-row"
      aria-current={current}
      data-flash={reveal?.flash ? '1' : undefined}
      style={{ paddingLeft: `${10 + indent * 15}px` }}
      onClick={() => select(target)}
      onContextMenu={onContextMenu}
      {...(drop !== undefined ? folderDropProps(drop) : {})}
      {...(longPress ?? {})}
    >
      {children}
      <span class="side-icon">{icon}</span>
      <span class="side-name">{name}</span>
      {shared && (
        <span class="side-shared" title={shared} role="img" aria-label={shared}>
          <IconPeople size={13} />
        </span>
      )}
      {!!badge && (
        <span class="invite-badge" role="img" aria-label={`${badge} invitation${badge === 1 ? '' : 's'}`}>
          {badge}
        </span>
      )}
      {count !== undefined && count > 0 && <span class="side-count">{count}</span>}
    </button>
  )
}

/** The chevron on a row with others under it. The row itself still opens what it names. */
function Disclose({ open, onToggle, of }: { open: boolean; onToggle: (want: boolean) => void; of?: string }) {
  const label = open ? 'Collapse' : 'Expand'
  return (
    <span
      class="disclose"
      data-open={open}
      role="button"
      tabIndex={0}
      aria-expanded={open}
      aria-label={of ? `${label} ${of}` : label}
      onClick={(e) => {
        e.stopPropagation()
        onToggle(!open)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.stopPropagation()
          e.preventDefault()
          onToggle(!open)
        }
      }}
    >
      <IconChevron size={11} />
    </span>
  )
}

/**
 * Whether the row is unfolded is kept per folder rather than in this component:
 * a row is unmounted whenever its parent or its whole section folds away, and
 * `useState` would die with it — which is what made unfolding a section look
 * like it unfolded everything inside it. See core/disclosure.
 */
function FolderRow({ node, depth }: { node: FolderNode; depth: number }) {
  const open = isFolderOpen(node.path)
  const setOpen = (want: boolean) => setFolderOpen(node.path, want)
  const hasKids = node.children.length > 0
  const longPress = useLongPress(() => folderMenu(node), () => folderTitle(node))
  const shared = sharedAt(node.path)
  const revealed = revealedFolder.value

  return (
    <>
      <Row
        target={{ kind: 'folder', path: node.path }}
        icon={<IconFolder size={15} />}
        name={node.name}
        shared={shared && `Shared ${sharedWith(shared)}`}
        count={node.count}
        indent={depth}
        drop={node.path}
        longPress={longPress}
        reveal={revealed?.path === node.path ? revealed : undefined}
        onContextMenu={(e) => {
          e.preventDefault()
          openMenu(e, folderMenu(node), folderTitle(node))
        }}
      >
        {hasKids ? <Disclose open={open} onToggle={setOpen} /> : <span class="disclose" />}
      </Row>
      {open && node.children.map((c) => <FolderRow key={c.path} node={c} depth={depth + 1} />)}
    </>
  )
}

/**
 * Its own component so `useLongPress` is called at a stable position — hooks
 * inside a `.map()` over a list that changes length would desync.
 */
function SmartFolderRow({ node }: { node: SmartNode }) {
  const sf = node.folder
  const open = isTagFolderOpen(sf.id)
  const setOpen = (want: boolean) => setTagFolderOpen(sf.id, want)
  const hasKids = node.children.length > 0
  const error = smartFolderError(sf)
  const count = smartFolderCounts.value.get(sf.id)

  const items = () => tagFolderMenu(node)

  const longPress = useLongPress(
    items,
    () => sf.name,
  )

  return (
    <>
      <Row
        target={{ kind: 'smart', id: sf.id }}
        icon={<span class="side-emoji">{sf.icon ?? '🏷️'}</span>}
        name={
          <>
            {sf.name}
            {showsTasks(sf) && (
              /*
               * A folder that gathers tasks sits in the same list as folders
               * that gather notes, and until this tick nothing on the row said
               * which one you were about to open — same emoji slot, same
               * count, different thing behind it.
               */
              <span class="side-task" title="Gathers tasks" aria-label="Gathers tasks">
                <IconCheck size={11} />
              </span>
            )}
            {error && (
              <span class="side-warn" title={error}>
                {' !'}
              </span>
            )}
          </>
        }
        count={count}
        indent={node.depth}
        longPress={longPress}
        onContextMenu={(e) => {
          e.preventDefault()
          openMenu(e, items(), sf.name)
        }}
      >
        {hasKids ? <Disclose open={open} onToggle={setOpen} /> : <span class="disclose" />}
      </Row>
      {open && node.children.map((c) => <SmartFolderRow key={c.folder.id} node={c} />)}
    </>
  )
}

/**
 * A named section of the sidebar that can be folded away.
 *
 * The three of them stack up: a vault with a deep folder tree, a dozen Tag
 * Folders and eighty tags is several screens of sidebar, and most of the time
 * you are only using one of the three. Which are folded is a preference rather
 * than component state, so it survives a reload and follows you between
 * devices, and the count on the header says what is behind a folded one — a
 * section that hides its contents without saying how many there are is a
 * section people open again just to check.
 */
function SideGroup({
  title,
  collapsed,
  onToggle,
  count,
  add,
  children,
}: {
  title: string
  collapsed: boolean
  onToggle: () => void
  count?: number
  add?: { label: string; onSelect: () => void }
  children: preact.ComponentChildren
}) {
  return (
    <div class="side-group">
      <div class="side-group-label">
        <button
          class="side-group-toggle"
          aria-expanded={!collapsed}
          onClick={onToggle}
          title={collapsed ? `Show ${title}` : `Hide ${title}`}
        >
          <span class="disclose" data-open={!collapsed}>
            <IconChevron size={11} />
          </span>
          <span class="side-group-name">{title}</span>
          {collapsed && count !== undefined && count > 0 && (
            <span class="side-group-count">{count}</span>
          )}
        </button>
        {add && (
          <button class="side-add" title={add.label} aria-label={add.label} onClick={add.onSelect}>
            <IconPlus size={13} />
          </button>
        )}
      </div>
      {!collapsed && children}
    </div>
  )
}

/**
 * Shared, with its folders under it: they are listed here and not among your own.
 *
 * Folded until opened, like any row with others under it, and then it says how
 * many there are. The chevron follows the name, so the icon stays in line with
 * the rows above, which have none.
 */
function SharedRows() {
  const folders = sharedFolders.value
  const open = isSharedOpen()
  const items = (): MenuItem[] => [
    { label: 'New shared folder…', disabled: !sharing.value.actions, onSelect: openNewShared },
  ]
  const longPress = useLongPress(items, () => 'Shared')
  return (
    <>
      <Row
        target={{ kind: 'shared' }}
        icon={<IconPeople size={15} />}
        name={
          <>
            Shared
            {folders.length > 0 && <Disclose open={open} onToggle={setSharedOpen} of="Shared" />}
          </>
        }
        count={open ? undefined : folders.length}
        badge={inviteCount.value}
        longPress={longPress}
        onContextMenu={(e) => {
          e.preventDefault()
          openMenu(e, items(), 'Shared')
        }}
      />
      {open &&
        folders.map((f) => {
          const node = folderNode(f.path)
          return node && <FolderRow key={f.id} node={node} depth={1} />
        })}
    </>
  )
}

export function Sidebar() {
  const tree = ownFolderTree.value
  const openTasks = tasks.value.filter((t) => !t.done).length
  const trash = trashItems().length
  const unlinked = unresolvedLinks.value.size

  return (
    <div class="sidebar-scroll">
      <div class="side-group">
        <Row
          target={{ kind: 'all' }}
          icon={<IconNotes size={15} />}
          name="All Notes"
          count={contentNotes.value.length}
          /* The vault root is a folder like any other as far as a drop goes. */
          drop=""
        />
        <Row target={{ kind: 'tasks' }} icon={<IconCheck size={15} />} name="Tasks" count={openTasks} />
        <Row
          target={{ kind: 'files' }}
          icon={<IconPaperclip size={15} />}
          name="Files"
          count={attachments.value.length}
        />
        {unlinked > 0 && (
          <Row
            target={{ kind: 'unlinked' }}
            icon={<IconLink size={15} />}
            name="Unlinked"
            count={unlinked}
          />
        )}
        <Row
          target={{ kind: 'trash' }}
          icon={<IconTrash size={15} />}
          name="Deleted"
          count={trash}
        />
        {canShare.value && <SharedRows />}
      </div>

      <SideGroup
        title="Folders"
        collapsed={settings.value.collapseFolders}
        onToggle={() => update({ collapseFolders: !settings.value.collapseFolders })}
        count={tree.children.length}
        add={{
          label: 'New folder',
          onSelect: newTopFolder,
        }}
      >
        {tree.children.length === 0 ? (
          <p class="side-hint">No folders yet.</p>
        ) : (
          tree.children.map((c) => <FolderRow key={c.path} node={c} depth={0} />)
        )}
      </SideGroup>

      <SideGroup
        title="Tag Folders"
        collapsed={settings.value.collapseTagFolders}
        onToggle={() => update({ collapseTagFolders: !settings.value.collapseTagFolders })}
        count={smartFolders.value.length}
        add={{
          label: 'New Tag Folder',
          onSelect: () => {
            update({ collapseTagFolders: false })
            openTagFolderDialog()
          },
        }}
      >
        {smartFolders.value.length === 0 ? (
          <p class="side-hint">
            Saved rules like <code>#work AND #active</code> that gather notes automatically.
          </p>
        ) : (
          smartFolderTree.value.map((n) => <SmartFolderRow key={n.folder.id} node={n} />)
        )}
      </SideGroup>

      {allTags.value.length > 0 && (
        <SideGroup
          title="Tags"
          collapsed={settings.value.collapseTags}
          onToggle={() => update({ collapseTags: !settings.value.collapseTags })}
          count={allTags.value.length}
        >
          <div class="tag-cloud">
            {allTags.value.slice(0, 80).map((t) => {
              const current = scope.value.kind === 'tag' && scope.value.tag === t.tag
              return (
                <button
                  key={t.tag}
                  class="tag-chip"
                  aria-current={current}
                  onClick={() => select({ kind: 'tag', tag: t.tag })}
                  title={`${t.count} note${t.count === 1 ? '' : 's'}`}
                >
                  <IconTag size={11} />
                  {t.tag}
                </button>
              )
            })}
          </div>
        </SideGroup>
      )}
    </div>
  )
}
