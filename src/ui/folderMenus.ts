/**
 * What can be done to a folder, a Tag Folder and a tag: the menus, and the
 * actions in them that a phone also gives a button of its own.
 *
 * The sidebar and the phone's Browse tab show the same things in two shapes,
 * and these are what a long press or a right-click means in both.
 */

import {
  canNudgeSmartFolder,
  createFolder,
  deleteSmartFolder,
  deleteSmartFolderTree,
  folderExists,
  isGroupFolder,
  moveSmartFolder,
  nudgeSmartFolder,
  renameFolder,
  smartFolderAncestors,
  smartFolderById,
  smartFolderList,
  type FolderNode,
  type SmartFolder,
  type SmartNode,
} from '../core/folders'
import { setFolderOpen } from '../core/disclosure'
import { parseQuery, tagsInQuery, folderInQuery } from '../core/tagquery'
import { settings, update } from '../core/settings'
import { isWithin, sharedAt, sharedWith } from '../core/shared'
import {
  assignedTemplate,
  hasTemplates,
  resolvedTemplate,
  setFolderTemplate,
  templatableFolder,
  templateNotes,
} from '../core/templates'
import { newNoteInFolder } from './EditorPane'
import { closeDrawer, layoutMode } from './layout'
import { menuAnchor, openMenu, type MenuItem } from './Menu'
import { openPrompt } from './PromptDialog'
import { openPeople } from './SharedView'
import { removeFolderFlow } from './sharedUi'
import { notify, scope, setScope, settlePlaces, type Scope } from './state'
import { openTagFolderDialog } from './TagFolderDialog'

/**
 * Show what was just made or renamed. Beside a sidebar that is the list going
 * to it; on a phone the screen it was made from already lists it, and being
 * carried into a folder you only meant to make is a trip back out.
 */
function select(s: Scope) {
  if (layoutMode.value === 'compact') return
  setScope(s)
  closeDrawer()
}

/** Leave behind the screens of folders and Tag Folders that are no longer there. */
function settleDeleted() {
  settlePlaces((at) =>
    (at.kind === 'folder' && !folderExists(at.path)) || (at.kind === 'smart' && !smartFolderById(at.id))
      ? undefined
      : at,
  )
}

/**
 * Choose the template a folder's new notes start from.
 *
 * Only offered when the vault actually has templates — a vault with no
 * `Templates/` folder never sees this item, which is the whole of what makes
 * the feature optional: there is nothing to turn off, and nothing to explain
 * to somebody who does not want it.
 */
function templateMenu(node: FolderNode) {
  const current = assignedTemplate(node.path)
  const items: MenuItem[] = [
    {
      label: current ? 'Stop using a template' : 'No template',
      checked: !current,
      onSelect: () => void setFolderTemplate(node.path, undefined),
    },
    ...templateNotes.value.map((t, i) => ({
      label: t.title,
      separated: i === 0,
      checked: current === t.path,
      onSelect: async () => {
        await setFolderTemplate(node.path, t.path)
        notify(`New notes in "${node.name}" start from "${t.title}"`)
      },
    })),
  ]
  return items
}

/** A folder's menu is headed by its name, and by who else is in it. */
export function folderTitle(node: FolderNode): string {
  const shared = sharedAt(node.path)
  return shared ? `${node.name} · shared ${sharedWith(shared)}` : node.name
}

export function folderMenu(node: FolderNode): MenuItem[] {
  const shared = sharedAt(node.path)
  return [
    ...(shared
      ? [{ label: shared.mine ? 'Invite people…' : 'See who is in it…', onSelect: () => openPeople(shared) }]
      : []),
    {
      label: 'New note here',
      onSelect: async () => {
        await newNoteInFolder(node.path)
      },
    },
    ...(hasTemplates.value && templatableFolder(node.path)
      ? [
          {
            /*
             * Names the template rather than just saying there is one, and
             * says so when the note it points at has been renamed or deleted
             * — otherwise the folder looks configured and quietly applies
             * nothing.
             */
            label: assignedTemplate(node.path)
              ? `Template: ${resolvedTemplate(node.path)?.title ?? 'missing'}…`
              : 'Use a template…',
            onSelect: () =>
              openMenu(menuAnchor(), templateMenu(node), `Template for "${node.name}"`),
          } as MenuItem,
        ]
      : []),
    { label: 'New subfolder…', onSelect: () => newSubfolder(node) },
    {
      label: 'Rename…',
      separated: true,
      onSelect: () =>
        openPrompt({
          title: 'Rename folder',
          label: 'Name',
          value: node.name,
          confirm: 'Rename',
          hint: shared
            ? 'Only in your vault. The other members keep their own name for it.'
            : 'Every note inside moves with it, and links to them follow.',
          onSubmit: async (name) => {
            if (name === node.name) return
            try {
              const dest = await renameFolder(node.path, name)
              settlePlaces((at) =>
                at.kind === 'folder' && isWithin(at.path, node.path)
                  ? { kind: 'folder', path: `${dest}${at.path.slice(node.path.length)}` }
                  : at,
              )
              select({ kind: 'folder', path: dest })
              notify('Folder renamed')
            } catch (e) {
              notify((e as Error).message, 'error')
            }
          },
        }),
    },
    {
      label: shared ? 'Leave shared folder…' : 'Delete folder',
      danger: true,
      onSelect: () =>
        removeFolderFlow(node, () => {
          settleDeleted()
          select({ kind: 'all' })
        }),
    },
  ]
}

/** Make a folder inside this one, named in a dialog. */
export function newSubfolder(node: { name: string; path: string }) {
  openPrompt({
    title: `New folder inside "${node.name}"`,
    label: 'Name',
    value: '',
    placeholder: 'Folder name',
    confirm: 'Create',
    onSubmit: async (name) => {
      const path = await createFolder(node.path, name)
      // A subfolder of a folded folder would be created out of sight, the
      // same way one inside a folded section would be.
      setFolderOpen(node.path, true)
      select({ kind: 'folder', path })
      notify(`Created ${path}`)
    },
  })
}

/** Make a folder at the top of the vault. */
export function newTopFolder() {
  openPrompt({
    title: 'New folder',
    label: 'Name',
    value: '',
    placeholder: 'Folder name',
    confirm: 'Create',
    onSubmit: async (name) => {
      const path = await createFolder('', name)
      // A new folder inside a folded section would be created out of
      // sight, so making one unfolds it.
      if (settings.value.collapseFolders) update({ collapseFolders: false })
      select({ kind: 'folder', path })
    },
  })
}

/** Start a note this Tag Folder will gather. */
export async function newNoteInTagFolder(sf: SmartFolder) {
  const parsed = parseQuery(sf.query)
  if (!parsed.node) return
  // Seed with every tag the folder's own rule requires, plus anything
  // inherited from its parents, so the new note actually lands in it.
  const inherited = smartFolderAncestors(sf.id)
    .filter(() => sf.inherit !== false)
    .flatMap((a) => {
      const p = parseQuery(a.query)
      return p.node ? tagsInQuery(p.node) : []
    })
  const tags = [...new Set([...inherited, ...tagsInQuery(parsed.node)])]
  const body = tags.length ? `${tags.map((t) => `#${t}`).join(' ')}\n\n` : ''
  await newNoteInFolder(folderInQuery(parsed.node) ?? '', 'Untitled', { seed: body })
}

/** A Tag Folder's menu, headed by its name. */
export function tagFolderMenu(node: SmartNode): MenuItem[] {
  const sf = node.folder
  const hasKids = node.children.length > 0
  const group = isGroupFolder(sf.id)
  const items: MenuItem[] = [
    { label: 'Edit rule…', onSelect: () => openTagFolderDialog(sf) },
    {
      label: 'New folder inside…',
      onSelect: () => openTagFolderDialog(undefined, sf.id),
    },
    {
      label: 'New note with these tags',
      disabled: group,
      onSelect: () => newNoteInTagFolder(sf),
    },
    /*
     * Siblings sit in the order they were made until somebody says otherwise,
     * and "otherwise" is these two items rather than a drag: the sidebar is a
     * tree on a phone as well, where a drag is a scroll. A subtree travels with
     * its parent, so moving a folder up moves everything under it.
     */
    {
      label: 'Move up',
      separated: true,
      disabled: !canNudgeSmartFolder(sf.id, -1),
      onSelect: () => void nudgeSmartFolder(sf.id, -1),
    },
    {
      label: 'Move down',
      disabled: !canNudgeSmartFolder(sf.id, 1),
      onSelect: () => void nudgeSmartFolder(sf.id, 1),
    },
    {
      label: sf.parentId ? 'Move…' : 'Move into…',
      onSelect: () => {
        // Every folder except this one and its own descendants is a legal home.
        const options = smartFolderList.value
          .map((n) => n.folder)
          .filter((f) => f.id !== sf.id && !isUnder(f.id, sf.id))
        openMenu(
          { clientX: window.innerWidth / 2, clientY: window.innerHeight / 2 },
          [
            {
              label: 'Top level',
              disabled: !sf.parentId,
              onSelect: async () => {
                await moveSmartFolder(sf.id, undefined)
                notify('Moved to the top level')
              },
            },
            ...options.map((f) => ({
              label: `${'　'.repeat(smartFolderAncestors(f.id).length)}${f.icon ?? '🏷️'} ${f.name}`,
              disabled: f.id === sf.parentId,
              onSelect: async () => {
                await moveSmartFolder(sf.id, f.id)
                notify(`Moved into "${f.name}"`)
              },
            })),
          ],
          `Move "${sf.name}" into`,
        )
      },
    },
    {
      label: hasKids ? 'Delete, keeping what’s inside' : 'Delete Tag Folder',
      danger: true,
      separated: true,
      onSelect: async () => {
        const msg = hasKids
          ? `Delete "${sf.name}"? The ${node.children.length} folder${node.children.length === 1 ? '' : 's'} inside move up a level. No notes are affected.`
          : `Delete "${sf.name}"? The notes it gathers are not affected.`
        if (!confirm(msg)) return
        await deleteSmartFolder(sf.id)
        settleDeleted()
        if (layoutMode.value !== 'compact' && scope.value.kind === 'smart' && scope.value.id === sf.id)
          setScope({ kind: 'all' })
      },
    },
  ]

  if (hasKids) {
    items.push({
      label: 'Delete with everything inside',
      danger: true,
      onSelect: async () => {
        if (!confirm(`Delete "${sf.name}" and every folder inside it? No notes are affected.`)) return
        const n = await deleteSmartFolderTree(sf.id)
        settleDeleted()
        if (layoutMode.value !== 'compact' && scope.value.kind === 'smart') setScope({ kind: 'all' })
        notify(`Deleted ${n} Tag Folders`)
      },
    })
  }
  return items
}

/** What a tag offers: a note with it, and keeping it as a Tag Folder. */
export function tagMenu(tag: string): MenuItem[] {
  return [
    { label: 'New note with this tag', onSelect: () => newNoteWithTag(tag) },
    {
      label: 'Make a Tag Folder of it…',
      onSelect: () => openTagFolderDialog({ name: tag.split('/').pop() ?? tag, query: `#${tag}` }),
    },
  ]
}

export async function newNoteWithTag(tag: string) {
  await newNoteInFolder('', 'Untitled', { seed: `#${tag}\n\n` })
}

/** True when `id` sits anywhere beneath `ancestorId`. */
function isUnder(id: string, ancestorId: string): boolean {
  return smartFolderAncestors(id).some((a) => a.id === ancestorId)
}
