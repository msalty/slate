/**
 * Shared: the folders this vault shares with other people, in one place.
 *
 * Invitations first, since they are waiting for an answer, then the folders.
 * Making one, inviting to it and leaving it are all here, so that nobody needs
 * the server's own page for it. What a shared folder is: core/shared.ts.
 *
 * Only on a server that can share (`canShare`); anywhere else none of this is
 * ever on screen.
 */

import { useEffect, useRef, useState } from 'preact/hooks'
import { computed, signal } from '@preact/signals'
import { folderNode, type FolderNode } from '../core/folders'
import { setSharedOpen } from '../core/disclosure'
import { sharedFolders, sharedWith, sharing, type SharedFolder, type SharedInvite } from '../core/shared'
import {
  acceptInvite,
  createShared,
  declineInvite,
  inviteTo,
  people,
  removeMember,
  takeBackInvite,
} from '../core/sharedactions'
import { IconClose, IconPeople, IconPlus } from './Icons'
import { openMenu, useLongPress, type MenuItem } from './Menu'
import { claimEscape, useModalLayer } from './modal'
import { folderDropProps } from './dragNote'
import { removeFolderFlow } from './sharedUi'
import { notify, setScope } from './state'

/** How many invitations are waiting: the badge on Shared. */
export const inviteCount = computed(() => sharing.value.invites.length)

type Open = { kind: 'new' } | { kind: 'people'; id: string }
const open = signal<Open | null>(null)

export const openNewShared = () => void (open.value = { kind: 'new' })
export const openPeople = (f: SharedFolder) => void (open.value = { kind: 'people', id: f.id })

/** Go to a folder that has just arrived, with its row on screen in the sidebar. */
function goToNew(path: string) {
  setSharedOpen(true)
  setScope({ kind: 'folder', path })
}

const failed = (e: unknown) => notify((e as Error).message, 'error')

/** What a shared folder's menu has beyond any other folder's. */
export function sharedMenu(f: SharedFolder, node: FolderNode | undefined): MenuItem[] {
  return [
    { label: 'Open', onSelect: () => setScope({ kind: 'folder', path: f.path }) },
    { label: f.mine ? 'Invite people…' : 'See who is in it…', onSelect: () => openPeople(f) },
    {
      label: 'Leave shared folder…',
      danger: true,
      separated: true,
      disabled: !node,
      onSelect: () => node && removeFolderFlow(node, () => setScope({ kind: 'shared' })),
    },
  ]
}

/* ------------------------------------------------------------ the list */

export function SharedView() {
  const { invites, actions } = sharing.value
  const folders = sharedFolders.value
  return (
    <>
      {invites.length > 0 && <div class="section-label">Invitations</div>}
      {invites.map((i) => (
        <InviteRow key={i.id} invite={i} />
      ))}
      {folders.length > 0 && <div class="section-label">Shared folders</div>}
      {folders.map((f) => (
        <SharedRow key={f.id} f={f} />
      ))}
      {!folders.length && !invites.length && (
        <div class="empty">
          Nothing is shared yet.
          <br />
          Notes you put in a shared folder can be read and changed by everyone in it.
        </div>
      )}
      {actions && (
        <div class="shared-new">
          <button class="btn" onClick={openNewShared}>
            <IconPlus size={14} /> New shared folder
          </button>
        </div>
      )}
    </>
  )
}

function InviteRow({ invite }: { invite: SharedInvite }) {
  const [busy, setBusy] = useState(false)
  const answer = async (yes: boolean) => {
    setBusy(true)
    try {
      if (yes) {
        const path = await acceptInvite(invite)
        notify(`“${invite.name}” is now in your vault`)
        if (path) goToNew(path)
      } else {
        await declineInvite(invite)
        notify(`Declined “${invite.name}”`)
      }
    } catch (e) {
      failed(e)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div class="shared-invite">
      <strong>{invite.name}</strong>
      <p>
        {invite.owner} wants to share this folder with you. Everyone in it can read, change and delete what is in it.
      </p>
      <div class="shared-invite-actions">
        <button class="btn btn-primary" disabled={busy} onClick={() => void answer(true)}>
          {busy ? 'One moment…' : 'Accept'}
        </button>
        <button class="btn" disabled={busy} onClick={() => void answer(false)}>
          Decline
        </button>
      </div>
    </div>
  )
}

function SharedRow({ f }: { f: SharedFolder }) {
  const node = folderNode(f.path)
  const title = node?.name ?? f.name
  const menu = () => sharedMenu(f, node)
  const longPress = useLongPress(menu, () => title)
  const n = node?.count ?? 0
  return (
    <div class="shared-row">
      <button
        class="note-row"
        onClick={() => setScope({ kind: 'folder', path: f.path })}
        onContextMenu={(e) => {
          e.preventDefault()
          openMenu(e, menu(), title)
        }}
        {...folderDropProps(f.path)}
        {...longPress}
      >
        <span class="note-row-main">
          <span class="note-row-title">{title}</span>
          <span class="note-row-sub">
            <span class="note-row-excerpt">
              {n} note{n === 1 ? '' : 's'} · {f.mine ? '' : `${f.owner}’s, `}shared {sharedWith(f)}
              {f.invited.length > 0 && ` · ${f.invited.length} invited`}
            </span>
          </span>
        </span>
      </button>
      <button class="icon-btn" aria-label={`People in ${title}`} title="People" onClick={() => openPeople(f)}>
        <IconPeople size={17} />
      </button>
    </div>
  )
}

/* --------------------------------------------------------- the dialogs */

export function SharedDialogs() {
  const o = open.value
  if (!o) return null
  if (o.kind === 'new') return <NewShared key="new" />
  const f = sharedFolders.value.find((x) => x.id === o.id)
  return f ? <People key={o.id} f={f} /> : null
}

function Dialog({
  title,
  close,
  children,
  foot,
}: {
  title: string
  close: () => void
  children: preact.ComponentChildren
  foot: preact.ComponentChildren
}) {
  const { isTop, root } = useModalLayer(true)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isTop() && claimEscape(e)) close()
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [])
  return (
    <div class="scrim" ref={root} onClick={close}>
      <div
        class="dialog"
        style={{ width: 'min(440px, 100%)' }}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div class="dialog-head">
          <h2>{title}</h2>
          <span style={{ flex: 1 }} />
          <button class="icon-btn" onClick={close} aria-label="Close">
            <IconClose />
          </button>
        </div>
        <div class="dialog-body">{children}</div>
        <div class="dialog-foot">
          <span style={{ flex: 1 }} />
          {foot}
        </div>
      </div>
    </div>
  )
}

/** Who to invite: ticked from a list, or typed where the server keeps the names to itself. */
function Picker({
  leaveOut,
  chosen,
  onChange,
  none,
}: {
  leaveOut: readonly string[]
  chosen: string[]
  onChange: (users: string[]) => void
  none: string
}) {
  const [who, setWho] = useState<string[] | undefined | null>(null)
  const [error, setError] = useState('')
  const [typed, setTyped] = useState('')
  useEffect(() => {
    let live = true
    people().then(
      (p) => live && setWho(p),
      (e) => live && setError((e as Error).message),
    )
    return () => {
      live = false
    }
  }, [])
  if (error) return <p class="shared-error">{error}</p>
  if (who === null) return <p class="dialog-text">Asking the server who is here…</p>
  if (who === undefined)
    return (
      <input
        class="prompt-input"
        type="text"
        aria-label="User names"
        placeholder="User names, with spaces between"
        value={typed}
        autocapitalize="none"
        autocorrect="off"
        spellcheck={false}
        onInput={(e) => {
          const v = (e.target as HTMLInputElement).value
          setTyped(v)
          onChange([...new Set(v.split(/[\s,]+/).filter(Boolean))])
        }}
      />
    )
  const left = who.filter((u) => !leaveOut.includes(u))
  if (!left.length) return <p class="dialog-text">{none}</p>
  return (
    <div class="shared-people">
      {left.map((u) => (
        <label class="check" key={u}>
          <input
            type="checkbox"
            checked={chosen.includes(u)}
            onChange={(e) =>
              onChange((e.target as HTMLInputElement).checked ? [...chosen, u] : chosen.filter((c) => c !== u))
            }
          />
          <span>{u}</span>
        </label>
      ))}
    </div>
  )
}

function NewShared() {
  const [name, setName] = useState('')
  const [users, setUsers] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const field = useRef<HTMLInputElement>(null)
  const close = () => {
    if (!busy) open.value = null
  }
  useEffect(() => {
    requestAnimationFrame(() => field.current?.focus())
  }, [])
  const go = async () => {
    const want = name.trim()
    if (!want || busy) return
    setBusy(true)
    setError('')
    try {
      const path = await createShared(want, users)
      open.value = null
      if (path) goToNew(path)
      notify(
        users.length
          ? `Created “${want}”. ${users.length === 1 ? users[0] : `${users.length} people`} will see the invitation in Shared`
          : `Created “${want}”`,
      )
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }
  return (
    <Dialog
      title="New shared folder"
      close={close}
      foot={
        <>
          <button class="btn" onClick={close} disabled={busy}>
            Cancel
          </button>
          <button class="btn btn-primary" disabled={busy || !name.trim()} onClick={() => void go()}>
            {busy ? 'Creating…' : 'Create'}
          </button>
        </>
      }
    >
      <label class="field">
        <span>Name</span>
        <input
          ref={field}
          class="prompt-input"
          type="text"
          maxLength={60}
          value={name}
          placeholder="Family"
          onInput={(e) => setName((e.target as HTMLInputElement).value)}
          onKeyDown={(e) => e.key === 'Enter' && void go()}
        />
        <small>It starts empty. Drag notes into it to share them.</small>
      </label>
      <div class="field">
        <span>Invite</span>
        <Picker leaveOut={[]} chosen={users} onChange={setUsers} none="There is nobody else on this server yet." />
      </div>
      {error && <p class="shared-error">{error}</p>}
    </Dialog>
  )
}

function People({ f }: { f: SharedFolder }) {
  const [users, setUsers] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const close = () => void (open.value = null)
  const can = f.mine && !!sharing.value.actions
  const run = async (what: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try {
      await what()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      title={`People in “${f.name}”`}
      close={close}
      foot={
        <button class="btn" onClick={close}>
          Done
        </button>
      }
    >
      <ul class="shared-members">
        <li>
          <span>You</span>
          {f.mine && <small>Owner</small>}
        </li>
        {f.others.map((u) => (
          <li key={u}>
            <span>{u}</span>
            {u === f.owner && <small>Owner</small>}
            {can && (
              <button
                class="status-btn"
                disabled={busy}
                aria-label={`Remove ${u}`}
                onClick={() => {
                  if (confirm(`Remove ${u} from “${f.name}”?\n\nIts notes leave ${u}’s vault. Everyone else keeps them.`))
                    void run(() => removeMember(f, u))
                }}
              >
                Remove
              </button>
            )}
          </li>
        ))}
        {f.invited.map((u) => (
          <li key={u}>
            <span>{u}</span>
            <small>Invited</small>
            {can && (
              <button
                class="status-btn"
                disabled={busy}
                aria-label={`Cancel the invitation to ${u}`}
                onClick={() => void run(() => takeBackInvite(f, u))}
              >
                Cancel
              </button>
            )}
          </li>
        ))}
      </ul>
      {can ? (
        <div class="field">
          <span>Invite more people</span>
          <Picker
            leaveOut={[...f.others, ...f.invited]}
            chosen={users}
            onChange={setUsers}
            none="Everyone on this server is in it or invited."
          />
          {users.length > 0 && (
            <button
              class="btn btn-primary shared-invite-go"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await inviteTo(f, users)
                  setUsers([])
                })
              }
            >
              {busy ? 'Inviting…' : 'Invite'}
            </button>
          )}
        </div>
      ) : (
        !f.mine && <p class="dialog-text">Only {f.owner || 'the owner'} can invite or remove people.</p>
      )}
      {error && <p class="shared-error">{error}</p>}
    </Dialog>
  )
}
