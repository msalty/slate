/** Settings: backend connection, sync behaviour, editor and image preferences. */

import { useEffect, useRef, useState } from 'preact/hooks'
import { settings, update, updateAi, updateGdrive, updateWebdav } from '../core/settings'
import {
  isConfigured,
  modelFor,
  preflight,
  presetFor,
  PRESETS,
  type Capability,
  type LlmProvider,
  type OwnProvider,
} from '../core/llm'
import { listModels } from '../adapters/llm'
import { buildAdapter, connectBackend } from '../app/backend'
import { activeAi, askServerAi, serverOffer, useServerAi } from '../app/serverai'
import { askServer, server, vaultUser } from '../app/server'
import { AccountRow, ServerSignIn } from './ServerCard'
import { AiOffer, whereItGoes } from './AiOffer'
import { currentAdapter, status, sync } from '../core/sync'
import { requestPersistence, storageEstimate } from '../core/db'
import { listAll } from '../core/vault'
import { InstallRow } from './InstallBanner'
import { formatBytes } from '../core/util'
import { connectLink, notify, settingsOpen, settingsTab } from './state'
import type { ConnectLink } from '../core/connectlink'
import type { AppSettings } from '../core/types'
import { apply, BUILD_ID, check, reinstall, updateReady } from '../app/update'
import { IconClose, IconWarn } from './Icons'
import { FolderCard } from './FolderCard'
import { VaultsCard } from './VaultsCard'
import { encryptionStatus } from '../core/encryption'
import { EncryptionCard } from './EncryptionCard'
import { vaults } from '../core/vaults'
import { createFolder } from '../core/folders'
import { createNote } from '../core/vault'
import {
  assignedTemplate,
  hasTemplates,
  setFolderTemplate,
  TEMPLATES_FOLDER,
  templateNotes,
} from '../core/templates'
import { STARTER_TEMPLATES } from '../core/starters'
import { hasSnippets, snippets, SNIPPETS_NOTE } from '../core/snippets'
import { openNote } from './state'
import { claimEscape, useModalLayer } from './modal'

type Tab = 'vaults' | 'sync' | 'editor' | 'files' | 'ai' | 'encryption' | 'about'

/**
 * The features, and what each of them needs to be switched on.
 *
 * Only the first two want a model that can see. The rest are text, which is why
 * they are offered to somebody who has never filled the vision field in — and
 * why this list says so rather than leaving it to be inferred from an empty
 * screen.
 */
const AI_FEATURES: Array<{ label: string; capability: Capability; missing: string }> = [
  { label: 'Transcribe', capability: 'vision', missing: 'needs a vision model' },
  { label: 'Suggest a name, for pictures', capability: 'vision', missing: 'needs a vision model' },
  { label: 'Suggest a name, for text and PDFs', capability: 'text', missing: 'needs a model' },
  { label: 'Change this passage', capability: 'text', missing: 'needs a model' },
  { label: 'Summarise these notes', capability: 'text', missing: 'needs a model' },
  { label: 'Ask your notes', capability: 'text', missing: 'needs a model' },
]

const TAB_LABEL: Record<Tab, string> = {
  vaults: 'Vaults',
  sync: 'Sync',
  editor: 'Editor',
  files: 'Images',
  ai: 'AI',
  encryption: 'Encryption',
  about: 'About',
}

/**
 * Make `Templates/` and fill it with the starter set, then open the first one.
 *
 * The only path in the app that creates this folder, and it runs from a button
 * nobody presses by accident. Everything else about templates asks whether the
 * folder is there and does nothing when it is not.
 *
 * A set rather than a single example, because an empty folder — or one holding
 * a two-line demonstration — leaves the person who just asked for templates
 * exactly where they were: knowing the feature exists and not what to put in
 * it. They are ordinary notes, so the answer to "not like that" is to rewrite
 * or delete the one that is wrong.
 *
 * The daily note opens because it is the case this was built for, and because
 * a folder full of unopened notes is a worse first sight than one of them
 * already in the editor.
 */
async function startTemplates() {
  await createFolder('', TEMPLATES_FOLDER)
  let first: string | undefined
  for (const t of STARTER_TEMPLATES) {
    const path = await createNote(TEMPLATES_FOLDER, t.name, t.text)
    first ??= path
  }
  settingsOpen.value = false
  if (first) openNote(first)
  notify(
    `Templates/ created, with ${STARTER_TEMPLATES.length} to start from. Edit any of them, then pick one from a folder’s menu.`,
  )
}

/**
 * Write `Snippets.md`, with a few in it, and open it.
 *
 * The examples matter more than the button does. An empty note under a heading
 * that says "Snippets" leaves somebody who just asked for text expansion
 * exactly where they were: knowing the feature exists and not what the file is
 * supposed to look like. Three of them show the format, the multi-line case
 * and a date token in one glance — and they are ordinary markdown, so the
 * answer to "not like that" is to type over them.
 */
const STARTER_SNIPPETS = `# Snippets

Each \`##\` heading is a trigger. Type it in any note and press Tab — or tap the
suggestion — and it turns into whatever is written under it. Rewrite these,
delete them, add your own.

## wiki
https://en.wikipedia.org/wiki/

## sig
Thanks,
{{cursor}}

## today
{{date:DDDD, D MMMM YYYY}}
`

async function startSnippets() {
  const path = await createNote('', 'Snippets', STARTER_SNIPPETS)
  settingsOpen.value = false
  openNote(path)
  notify('Snippets.md created. Edit it like any other note — triggers work as soon as you save.')
}

export function Settings() {
  const { isTop, root } = useModalLayer(settingsOpen.value)
  const [tab, setTab] = useState<Tab>('sync')
  const [testing, setTesting] = useState(false)
  /*
   * The connection fields, as typed and not yet used.
   *
   * They used to write straight into the settings, and every saved change
   * reconnects the sync target — so typing a password tried to sign in once a
   * letter, each attempt a failed login on the server (enough, on some, to lock
   * the account) and a sync run against a half-typed address. Now nothing
   * changes until "Connect and test", which tries the typed values first and
   * keeps them only if they work.
   */
  const [webdavDraft, setWebdavDraft] = useState(settings.value.webdav)
  const [gdriveDraft, setGdriveDraft] = useState({
    clientId: settings.value.gdrive.clientId,
    folderName: settings.value.gdrive.folderName,
  })
  /**
   * Details that came from a setup link (core/connectlink.ts), shown in the
   * form until "Connect and test" works. The form is the WebDAV one while a
   * link is pending, whatever the vault syncs with now: nothing is switched
   * until the details are proved, as with any other typed change.
   */
  const [linkInfo, setLinkInfo] = useState<ConnectLink>()
  /** Asked for the whole form, where signing in to this app's own server is offered. */
  const [otherServer, setOtherServer] = useState(false)
  const passwordRef = useRef<HTMLInputElement>(null)
  const [aiTesting, setAiTesting] = useState(false)
  const [models, setModels] = useState<string[]>([])
  const [usage, setUsage] = useState<{ usage: number; quota: number }>()
  const s = settings.value
  /** Just connected, so what the server offers is worth a word. */
  const [offerHere, setOfferHere] = useState(false)
  // What the AI features will use; its fields are typed in here unless the server's.
  const ai = activeAi.value
  const fromServer = s.ai.provider === 'server'
  const preset = presetFor(ai.provider)
  const pre = preflight(ai, location.origin)

  useEffect(() => {
    if (settingsOpen.value) void storageEstimate().then(setUsage)
  }, [settingsOpen.value, tab])

  useEffect(() => {
    if (settingsOpen.value && tab === 'ai') void askServerAi()
  }, [settingsOpen.value, tab])
  useEffect(() => {
    if (!settingsOpen.value) setOfferHere(false)
  }, [settingsOpen.value])

  /*
   * Somewhere asked for a particular tab — "Manage vaults…", say. Honoured once
   * and then cleared, so reopening Settings afterwards lands where it was left
   * rather than always on whichever tab last made a request.
   */
  useEffect(() => {
    const want = settingsTab.value
    if (!settingsOpen.value || !want) return
    if ((want as Tab) in TAB_LABEL) setTab(want as Tab)
    settingsTab.value = undefined
  }, [settingsOpen.value, settingsTab.value])

  // Start from what is saved each time Settings opens, and whenever the saved
  // values change underneath (another window of this vault, say).
  useEffect(() => {
    if (!settingsOpen.value) return
    const link = connectLink.value
    if (link) {
      connectLink.value = undefined
      setLinkInfo(link)
      setOtherServer(false)
      setWebdavDraft({ url: link.url, username: link.username, password: '', root: link.root })
      return
    }
    if (!linkInfo) setWebdavDraft(settings.value.webdav)
  }, [settingsOpen.value, connectLink.value, s.webdav.url, s.webdav.username, s.webdav.password, s.webdav.root])
  useEffect(() => {
    if (settingsOpen.value) void askServer()
    else {
      setLinkInfo(undefined)
      setOtherServer(false)
    }
  }, [settingsOpen.value])
  useEffect(() => {
    if (linkInfo && tab === 'sync') passwordRef.current?.focus()
  }, [linkInfo, tab])
  useEffect(() => {
    if (!settingsOpen.value) return
    setGdriveDraft({ clientId: settings.value.gdrive.clientId, folderName: settings.value.gdrive.folderName })
  }, [settingsOpen.value, s.gdrive.clientId, s.gdrive.folderName])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isTop() && claimEscape(e)) settingsOpen.value = false
    }
    if (settingsOpen.value) addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [settingsOpen.value])

  if (!settingsOpen.value) return null

  const backend = linkInfo ? 'webdav' : s.backend
  const gdriveChanged =
    gdriveDraft.clientId !== s.gdrive.clientId || gdriveDraft.folderName !== s.gdrive.folderName
  const draftChanged =
    backend !== s.backend ||
    (backend === 'webdav'
      ? JSON.stringify(webdavDraft) !== JSON.stringify(s.webdav)
      : backend === 'gdrive' && gdriveChanged)

  /** Signing in here takes a name and a password, and no address. */
  const signInHere = !otherServer && (linkInfo ? !!vaultUser(linkInfo.url) : !!server.value && s.backend === 'none')

  const test = async (backend: AppSettings['backend'], webdavDraft: AppSettings['webdav']) => {
    setTesting(true)
    try {
      const gdrive = gdriveChanged
        ? { ...s.gdrive, ...gdriveDraft, folderId: gdriveDraft.folderName === s.gdrive.folderName ? s.gdrive.folderId : '' }
        : s.gdrive
      const a = buildAdapter({ ...settings.value, backend, webdav: webdavDraft, gdrive })
      if (!a) {
        notify(backend === 'none' ? 'Choose a backend first.' : 'Fill in the server details first.', 'error')
        return
      }
      await a.connect()
      const list = await a.list()
      notify(`Connected. ${list.filter((e) => !e.isDir).length} files on the server.`)
      // Only now are the typed values kept, and the sync target follows them.
      if (backend !== s.backend) update({ backend })
      if (backend === 'webdav') updateWebdav(webdavDraft)
      if (backend === 'gdrive' && gdriveChanged) updateGdrive(gdrive)
      setLinkInfo(undefined)
      await connectBackend()
      void sync()
      if (backend === 'webdav') void askServerAi().then(() => setOfferHere(true))
    } catch (e) {
      notify((e as Error).message, 'error')
    } finally {
      setTesting(false)
    }
  }

  /**
   * Prove the address, the CORS configuration and the key in one request.
   *
   * Listing models rather than generating something: it is the cheapest call
   * that exercises all three, it costs nothing on a metered provider, and it
   * comes back with the list that fills the model field — so the test and the
   * only tedious part of the setup are the same button.
   *
   * The model itself is deliberately *not* verified here. Whether a given model
   * can see is not in the listing, and guessing from its name would be wrong
   * often enough to be worse than silence; the transcription says so plainly if
   * it turns out it cannot.
   */
  const testAi = async () => {
    setAiTesting(true)
    try {
      const found = await listModels(activeAi.value)
      setModels(found)
      if (!found.length) {
        notify('Connected, but the server listed no models.', 'error')
        return
      }
      const has = found.includes(activeAi.value.visionModel)
      if (!activeAi.value.visionModel) {
        notify(`Connected. ${found.length} models available — pick one that can read images.`)
      } else if (has) {
        notify(`Connected. ${activeAi.value.visionModel} is available.`)
      } else {
        notify(
          `Connected, but “${activeAi.value.visionModel}” is not in the ${found.length} models this server lists.`,
          'error',
        )
      }
    } catch (e) {
      notify((e as Error).message, 'error')
    } finally {
      setAiTesting(false)
    }
  }

  return (
    <div class="scrim" ref={root} onClick={() => (settingsOpen.value = false)}>
      <div class="dialog" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div class="dialog-head">
          <h2>Settings</h2>
          <span style={{ flex: 1 }} />
          <button class="icon-btn" onClick={() => (settingsOpen.value = false)} aria-label="Close">
            <IconClose />
          </button>
        </div>

        <div class="tabs" role="tablist">
          {(['vaults', 'sync', 'editor', 'files', 'ai', 'encryption', 'about'] as Tab[])
            .map((t) => (
            <button
              key={t}
              class="tab"
              role="tab"
              aria-selected={tab === t}
              onClick={() => setTab(t)}
            >
              {TAB_LABEL[t]}
            </button>
          ))}
        </div>

        <div class="dialog-body">
          {tab === 'vaults' && <VaultsCard />}

          {tab === 'encryption' && <EncryptionCard />}

          {tab === 'sync' && (
            <>
              <FolderCard />

              <hr class="settings-rule" />

              <AccountRow />

              {signInHere ? (
                <ServerSignIn
                  username={linkInfo?.username}
                  root={linkInfo?.root}
                  busy={testing}
                  note={
                    linkInfo && s.backend !== 'none'
                      ? `This vault already syncs with ${s.backend === 'gdrive' ? 'Google Drive' : s.webdav.url || 'a server'}; signing in moves it to this one. To keep it as it is, add a new vault in Settings → Vaults and open the link again.`
                      : undefined
                  }
                  onSignIn={(webdav) => void test('webdav', webdav)}
                  onOther={() => setOtherServer(true)}
                />
              ) : (
                <>
                  <label class="field">
                    <span>Backend</span>
                    <select
                      value={backend}
                      onChange={(e) => {
                        setLinkInfo(undefined)
                        update({ backend: (e.target as HTMLSelectElement).value as never })
                      }}
                    >
                      <option value="none">Local only — no sync</option>
                      <option value="webdav">WebDAV (Nextcloud, Synology, rclone, Apache…)</option>
                      <option value="gdrive">Google Drive</option>
                    </select>
                    <small>
                      Notes are always saved on this device first. The backend is how they reach your
                      other devices.
                    </small>
                  </label>

                  {backend === 'webdav' && (
                    <>
                      {linkInfo && (
                        <div class="callout">
                          Set up from a link for <strong>{linkInfo.username}</strong> on this server. Enter
                          the password, then press Connect and test.
                          {s.backend !== 'none' && (
                            <>
                              {' '}
                              This vault already syncs with{' '}
                              {s.backend === 'gdrive' ? 'Google Drive' : s.webdav.url || 'a server'}; connecting
                              moves it to the link's folder. To keep it as it is, add a new vault in
                              Settings → Vaults and open the link again.
                            </>
                          )}
                        </div>
                      )}
                      <label class="field">
                        <span>Server URL</span>
                        <input
                          type="url"
                          placeholder="https://cloud.example.com/remote.php/dav/files/mike"
                          value={webdavDraft.url}
                          onInput={(e) => setWebdavDraft({ ...webdavDraft, url: (e.target as HTMLInputElement).value })}
                        />
                      </label>
                      <div class="field-row">
                        <label class="field">
                          <span>Username</span>
                          <input
                            type="text"
                            autocomplete="username"
                            value={webdavDraft.username}
                            onInput={(e) =>
                              setWebdavDraft({ ...webdavDraft, username: (e.target as HTMLInputElement).value })
                            }
                          />
                        </label>
                        <label class="field">
                          <span>Password or app token</span>
                          <input
                            type="password"
                            autocomplete="current-password"
                            ref={passwordRef}
                            value={webdavDraft.password}
                            onInput={(e) =>
                              setWebdavDraft({ ...webdavDraft, password: (e.target as HTMLInputElement).value })
                            }
                          />
                        </label>
                      </div>
                      <label class="field">
                        <span>Vault folder on the server</span>
                        <input
                          type="text"
                          placeholder="Notes"
                          value={webdavDraft.root}
                          onInput={(e) => setWebdavDraft({ ...webdavDraft, root: (e.target as HTMLInputElement).value })}
                        />
                        <small>Leave blank to use the root of the WebDAV share.</small>
                      </label>
                      {!vaultUser(webdavDraft.url) && (
                        <div class="callout">
                          <strong>If the connection fails,</strong> it is almost always CORS. Your server
                          must allow this origin (<code>{location.origin}</code>), allow the{' '}
                          <code>PROPFIND, PUT, DELETE, MKCOL</code> methods, allow the{' '}
                          <code>Authorization, Depth, If-Match, Content-Type</code> headers, and expose{' '}
                          <code>ETag</code>. The README has copy-paste config for Nextcloud, Apache and
                          Caddy.
                        </div>
                      )}
                      <div class="callout">
                        Credentials are stored in this browser's local database and are sent only to the
                        server above. They are never written into the vault, so they never sync.
                      </div>
                    </>
                  )}

                  {backend === 'gdrive' && (
                    <>
                      <label class="field">
                        <span>OAuth client ID</span>
                        <input
                          type="text"
                          placeholder="1234567890-abcdef.apps.googleusercontent.com"
                          value={gdriveDraft.clientId}
                          onInput={(e) =>
                            setGdriveDraft({ ...gdriveDraft, clientId: (e.target as HTMLInputElement).value })
                          }
                        />
                        <small>
                          Create one free at console.cloud.google.com → APIs &amp; Services →
                          Credentials → OAuth client ID → Web application, with{' '}
                          <code>{location.origin}</code> as an authorized JavaScript origin. Full steps
                          are in the README.
                        </small>
                      </label>
                      <label class="field">
                        <span>Drive folder name</span>
                        <input
                          type="text"
                          value={gdriveDraft.folderName}
                          onInput={(e) =>
                            setGdriveDraft({ ...gdriveDraft, folderName: (e.target as HTMLInputElement).value })
                          }
                        />
                      </label>
                      <div class="callout">
                        This uses the <code>drive.file</code> scope, so the app can only see files it
                        created itself — not the rest of your Drive.
                      </div>
                      <div class="callout callout-danger">
                        <IconWarn size={13} style={{ verticalAlign: '-2px', marginRight: 4 }} />
                        Drive has no conditional-write support, so a same-second edit on two devices has
                        a small race window. Drive's own file version history is the backstop. WebDAV
                        does not have this caveat.
                      </div>
                    </>
                  )}

                  {backend !== 'none' && (
                    <div style={{ marginTop: 18, display: 'flex', gap: 8, alignItems: 'center' }}>
                      <button class="btn btn-primary" disabled={testing} onClick={() => void test(backend, webdavDraft)}>
                        {testing ? 'Connecting…' : 'Connect and test'}
                      </button>
                      <span style={{ fontSize: 12, color: 'var(--text-faint)' }}>
                        {draftChanged
                          ? 'Not saved yet: press Connect and test to use these details.'
                          : (currentAdapter()?.describe() ?? 'Not connected')}
                      </span>
                    </div>
                  )}

                </>
              )}

              {offerHere && <AiOffer onDismiss={() => setOfferHere(false)} />}

              <label class="check">
                <input
                  type="checkbox"
                  checked={s.autoSync}
                  onChange={(e) => update({ autoSync: (e.target as HTMLInputElement).checked })}
                />
                <span>
                  Sync automatically
                  <small>
                    Syncs on a timer, when the app becomes visible, and when the network comes back.
                    Turn this off to sync only when you press ⌘S.
                  </small>
                </span>
              </label>

              {s.autoSync && (
                <label class="field">
                  <span>Sync every</span>
                  <select
                    value={String(s.syncIntervalSec)}
                    onChange={(e) =>
                      update({ syncIntervalSec: Number((e.target as HTMLSelectElement).value) })
                    }
                  >
                    <option value="30">30 seconds</option>
                    <option value="60">1 minute</option>
                    <option value="300">5 minutes</option>
                    <option value="900">15 minutes</option>
                  </select>
                </label>
              )}

              {status.value.lastError && (
                <div class="callout callout-danger">
                  <strong>Last sync error:</strong> {status.value.lastError}
                </div>
              )}
            </>
          )}

          {tab === 'editor' && (
            <>
              <label class="field">
                <span>Default mode</span>
                <select
                  value={s.editorMode}
                  onChange={(e) =>
                    update({ editorMode: (e.target as HTMLSelectElement).value as never })
                  }
                >
                  <option value="rich">Rich text — formatting bar, no syntax</option>
                  <option value="live">Live preview — syntax on the line you're editing</option>
                  <option value="source">Markdown source</option>
                </select>
              </label>
              <label class="field">
                <span>Body width</span>
                <select
                  value={s.editorWidth}
                  onChange={(e) =>
                    update({ editorWidth: (e.target as HTMLSelectElement).value as never })
                  }
                >
                  <option value="full">Full width — the note fills the pane</option>
                  <option value="measure">Reading column — 760px, centred</option>
                </select>
                <small>
                  Full width starts the note at the left edge, so a wider window is wider text.
                </small>
              </label>
              <label class="field">
                <span>Theme</span>
                <select
                  value={s.theme}
                  onChange={(e) => update({ theme: (e.target as HTMLSelectElement).value as never })}
                >
                  <option value="system">Match system</option>
                  <option value="light">Light</option>
                  <option value="dark">Dark</option>
                </select>
              </label>
              <label class="field">
                <span>Text size — {s.fontSize}px</span>
                <input
                  type="range"
                  min="12"
                  max="22"
                  step="1"
                  value={String(s.fontSize)}
                  style={{ width: '100%', accentColor: 'var(--accent)' }}
                  onInput={(e) => update({ fontSize: Number((e.target as HTMLInputElement).value) })}
                />
              </label>
              <div class="field">
                <span>Templates</span>
                {hasTemplates.value ? (
                  <>
                    <small>
                      {templateNotes.value.length} template
                      {templateNotes.value.length === 1 ? '' : 's'} in <code>Templates/</code>.
                      Each one is an ordinary note — open it and edit it like any other.
                      Right-click a folder in the sidebar and choose <b>Template…</b> to say
                      which one its new notes start from.
                    </small>
                    {/*
                      * The vault root is the one folder with no row in the
                      * sidebar and so no menu to right-click, and it is where
                      * ⌘N puts a note when no folder is selected — and where a
                      * note created from a broken [[link]] always goes. That
                      * last one is the case `{{title}}` exists for, so without
                      * this control the field had nowhere it could be used.
                      */}
                    <label class="field">
                      <span>Notes outside any folder</span>
                      <select
                        value={assignedTemplate('') ?? ''}
                        onChange={(e) =>
                          void setFolderTemplate('', (e.target as HTMLSelectElement).value || undefined)
                        }
                      >
                        <option value="">No template</option>
                        {templateNotes.value.map((t) => (
                          <option key={t.path} value={t.path}>
                            {t.title}
                          </option>
                        ))}
                      </select>
                      <small>
                        Used by ⌘N with no folder selected, and by a note created from a broken{' '}
                        <code>[[link]]</code> — which is named for the link, so this is where{' '}
                        <code>{'{{title}}'}</code> earns its keep. It does not reach notes inside
                        folders; those follow their own folder, or no template at all.
                      </small>
                    </label>
                    <small>
                      Fields a template can fill in: <code>{'{{title}}'}</code>{' '}
                      <code>{'{{date}}'}</code> <code>{'{{time}}'}</code>{' '}
                      <code>{'{{year}}'}</code> <code>{'{{month}}'}</code>{' '}
                      <code>{'{{day}}'}</code> <code>{'{{weekday}}'}</code>, and{' '}
                      <code>{'{{cursor}}'}</code> for where writing should start. Dates take a
                      pattern — <code>{'{{date:DDDD, D MMMM YYYY}}'}</code> — built from{' '}
                      <code>YYYY MM DD HH mm ss</code>, with <code>MMM</code>/<code>MMMM</code>{' '}
                      for the month by name and <code>DDD</code>/<code>DDDD</code> for the day.
                    </small>
                    <small>
                      <code>{'{{title}}'}</code> is the note's name when it is made — the date
                      for a daily note, the link text for one created from a broken{' '}
                      <code>[[link]]</code>, and the literal word "Untitled" for one made with{' '}
                      <b>New note here</b>. For folders where you name notes yourself, leave the
                      heading empty and put <code>{'{{cursor}}'}</code> in it instead.
                    </small>
                  </>
                ) : (
                  <>
                    <small>
                      A folder can start its new notes from boilerplate: a daily note that
                      already has its date, a meeting note with the fields you always fill in.
                      Templates are ordinary notes in a <code>Templates/</code> folder, so there
                      is no template format and nothing new to learn — and nothing at all
                      happens until you make that folder.
                    </small>
                    <small>
                      Making it writes {STARTER_TEMPLATES.length} to start from —{' '}
                      {STARTER_TEMPLATES.map((t) => t.name).join(', ')} — as notes like any
                      other, to rewrite or delete.
                    </small>
                    <button
                      class="btn"
                      style={{ alignSelf: 'flex-start' }}
                      onClick={() => void startTemplates()}
                    >
                      Create the Templates folder
                    </button>
                  </>
                )}
              </div>
              <div class="field">
                <span>Snippets</span>
                {hasSnippets.value ? (
                  <>
                    <small>
                      {snippets.value.length} snippet{snippets.value.length === 1 ? '' : 's'} in{' '}
                      <code>{SNIPPETS_NOTE}</code>: {snippets.value.map((x) => x.trigger).join(', ')}.
                      Type a trigger in any note and press Tab — or tap the suggestion — to expand
                      it. The note is an ordinary note; open it and edit it like any other.
                    </small>
                    <small>
                      A snippet can fill in the same fields a template can —{' '}
                      <code>{'{{date}}'}</code>, <code>{'{{time}}'}</code>,{' '}
                      <code>{'{{weekday}}'}</code> — and <code>{'{{cursor}}'}</code> says where to
                      leave the caret once it has expanded.
                    </small>
                  </>
                ) : (
                  <>
                    <small>
                      The addresses and phrases you type over and over, behind a word you
                      choose. They live in a single note — <code>{SNIPPETS_NOTE}</code>, where a{' '}
                      <code>##</code> heading is the trigger and everything under it is what it
                      expands to — so there is no snippet format and nothing new to learn, and
                      nothing at all happens until you make that note.
                    </small>
                    <button
                      class="btn"
                      style={{ alignSelf: 'flex-start' }}
                      onClick={() => void startSnippets()}
                    >
                      Create the Snippets note
                    </button>
                  </>
                )}
              </div>
              {s.embedHosts.length > 0 && (
                <div class="field">
                  <span>Embedded sites</span>
                  <small>
                    Pages from these sites load in a note without asking, on this device. YouTube,
                    Vimeo, Google Maps, OpenStreetMap and Spotify always do.
                  </small>
                  {s.embedHosts.map((h) => (
                    <div key={h} style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                      <code style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{h}</code>
                      <button
                        class="btn"
                        aria-label={`Ask again for ${h}`}
                        onClick={() => update({ embedHosts: s.embedHosts.filter((x) => x !== h) })}
                      >
                        Ask again
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <label class="check">
                <input
                  type="checkbox"
                  checked={s.showRightRail}
                  onChange={(e) =>
                    update({ showRightRail: (e.target as HTMLInputElement).checked })
                  }
                />
                <span>
                  Show the calendar and tasks column
                  <small>⌘⇧R toggles it at any time.</small>
                </span>
              </label>
              <label class="field">
                <span>Clicking a day in the calendar</span>
                <select
                  value={s.calendarDayOpens}
                  onChange={(e) =>
                    update({ calendarDayOpens: (e.target as HTMLSelectElement).value as never })
                  }
                >
                  <option value="filter">Shows what is filed on that day</option>
                  <option value="daily">Opens that day's daily note</option>
                </select>
                <small>
                  Either way the day is selected and its notes are listed. Opening the daily note
                  asks first on a day that hasn't got one, and writes it to{' '}
                  <code>Daily/YYYY-MM-DD.md</code> — the same note the{' '}
                  <b>Create daily note</b> row makes.
                </small>
              </label>

              <h4 class="set-group">Quick add</h4>
              <label class="field">
                <span>A captured task goes to</span>
                <select
                  value={s.quickAddTaskTarget}
                  onChange={(e) =>
                    update({ quickAddTaskTarget: (e.target as HTMLSelectElement).value as never })
                  }
                >
                  <option value="daily">Today's daily note</option>
                  <option value="inbox">One Inbox note</option>
                </select>
                <small>
                  The daily note is where the rest of the app already looks: a task written there is
                  in the Tasks tab, in the calendar's counts and in any Tag Folder that gathers
                  tasks, straight away. <code>Inbox.md</code> is for a vault that doesn't keep a
                  journal.
                </small>
              </label>
              <label class="field">
                <span>Filed under the heading</span>
                <input
                  type="text"
                  value={s.quickAddTaskHeading}
                  placeholder="## Tasks"
                  onChange={(e) =>
                    update({ quickAddTaskHeading: (e.target as HTMLInputElement).value.trim() })
                  }
                />
                <small>
                  Written at the end of the note if it hasn't got that heading yet, so the second
                  capture of the day joins the first. Leave it empty to add to the end instead.
                </small>
              </label>
              <label class="field">
                <span>A captured note is created in</span>
                <input
                  type="text"
                  value={s.quickAddNoteFolder}
                  placeholder="All Notes"
                  onChange={(e) =>
                    update({ quickAddNoteFolder: (e.target as HTMLInputElement).value.trim() })
                  }
                />
                <small>
                  Empty is the top of the vault. The note is named after its first line, so quick
                  capture never leaves an <code>Untitled.md</code> behind.
                </small>
              </label>

            </>
          )}

          {tab === 'files' && (
            <>
              <label class="field">
                <span>Attachment folder</span>
                <input
                  type="text"
                  value={s.attachmentFolder}
                  onInput={(e) =>
                    update({ attachmentFolder: (e.target as HTMLInputElement).value })
                  }
                />
                <small>
                  Pasted files land in <code>{s.attachmentFolder}/YYYY/MM/</code> inside the vault.
                </small>
              </label>
              <label class="field">
                <span>Re-encode pasted images as</span>
                <select
                  value={s.imageFormat}
                  onChange={(e) =>
                    update({ imageFormat: (e.target as HTMLSelectElement).value as never })
                  }
                >
                  <option value="image/webp">WebP — smallest, universally supported now</option>
                  <option value="image/jpeg">JPEG — widest compatibility, no transparency</option>
                  <option value="original">Keep original format</option>
                </select>
                <small>
                  A full-screen PNG screenshot is typically 4–8 MB. WebP at these settings usually
                  brings it under 300 KB with no visible difference.
                </small>
              </label>
              <div class="field-row">
                <label class="field">
                  <span>Max edge (px)</span>
                  <input
                    type="number"
                    min="0"
                    max="8000"
                    step="100"
                    value={String(s.imageMaxEdge)}
                    onInput={(e) =>
                      update({ imageMaxEdge: Number((e.target as HTMLInputElement).value) })
                    }
                  />
                  <small>0 keeps the original dimensions.</small>
                </label>
                <label class="field">
                  <span>Quality — {Math.round(s.imageQuality * 100)}%</span>
                  <input
                    type="range"
                    min="0.4"
                    max="1"
                    step="0.02"
                    value={String(s.imageQuality)}
                    style={{ width: '100%', accentColor: 'var(--accent)' }}
                    onInput={(e) =>
                      update({ imageQuality: Number((e.target as HTMLInputElement).value) })
                    }
                  />
                </label>
              </div>
              <div class="callout">
                Originals are kept whenever re-encoding would make the file bigger, and animated
                GIFs and SVGs are never touched.
              </div>
            </>
          )}

          {tab === 'ai' && (
            <>
              <AiOffer />
              <label class="field">
                <span>Provider</span>
                <select
                  value={s.ai.provider}
                  onChange={(e) => {
                    const p = (e.target as HTMLSelectElement).value as LlmProvider
                    // The preset *is* the address: picking one and then being
                    // left with the last one's URL is the setting doing nothing.
                    if (p === 'server') {
                      if (serverOffer.value) useServerAi(serverOffer.value)
                    } else {
                      // Leaving the server's behind takes its key off this device.
                      updateAi({
                        provider: p,
                        baseUrl: presetFor(p)?.baseUrl ?? '',
                        server: undefined,
                        serverKey: '',
                        ...(fromServer ? { sendDecrypted: false } : {}),
                      })
                    }
                    setModels([])
                  }}
                >
                  <option value="none">None — no AI features</option>
                  {(fromServer || serverOffer.value) && (
                    <option value="server">
                      This server{(s.ai.server ?? serverOffer.value) && ` — ${(s.ai.server ?? serverOffer.value)!.name}`}
                    </option>
                  )}
                  {(Object.keys(PRESETS) as OwnProvider[]).map((p) => (
                    <option key={p} value={p}>
                      {PRESETS[p].label}
                    </option>
                  ))}
                </select>
                <small>
                  Off by default, and off is a complete state: with no provider, nothing in the app
                  changes and nothing can leave this device.
                </small>
              </label>

              {fromServer && !preset && (
                <div class="callout callout-danger">
                  {s.ai.server
                    ? 'This AI goes through the server Slate was opened from, and this vault does not sync with it.'
                    : 'This server offers you no AI at the moment. Choose another provider, or None.'}
                </div>
              )}

              {fromServer && preset && s.ai.server && (
                <>
                  <div class="callout" data-id="ai-from-server">
                    <strong>{s.ai.server.name}</strong> is set up on your Slate server, and follows
                    any change made there. {whereItGoes(s.ai.server)}
                    {s.ai.server.mode === 'relay' && ' It works while the server can be reached.'}
                  </div>
                  {s.ai.server.mode === 'direct' && !s.ai.server.apiKey && (
                    <label class="field">
                      <span>Your API key{preset.needsKey ? '' : ' (optional)'}</span>
                      <input
                        type="password"
                        autocomplete="off"
                        value={s.ai.serverKey ?? ''}
                        onInput={(e) => updateAi({ serverKey: (e.target as HTMLInputElement).value })}
                      />
                      <small>The server gives no key with this one. Yours stays on this device.</small>
                    </label>
                  )}
                </>
              )}

              {preset && (
                <>
                  {!fromServer && (
                  <>
                  <label class="field">
                    <span>API address</span>
                    <input
                      type="url"
                      placeholder={`e.g. ${preset.baseUrl || 'https://llm.example.com/v1'}`}
                      value={s.ai.baseUrl}
                      onInput={(e) => updateAi({ baseUrl: (e.target as HTMLInputElement).value })}
                    />
                    <small>
                      Ends in <code>/v1</code> for anything OpenAI-compatible; Slate adds it if you
                      leave it off a bare address.
                    </small>
                  </label>

                  <label class="field">
                    <span>API key{preset.needsKey ? '' : ' (optional)'}</span>
                    <input
                      type="password"
                      autocomplete="off"
                      value={s.ai.apiKey}
                      onInput={(e) => updateAi({ apiKey: (e.target as HTMLInputElement).value })}
                    />
                    {!preset.needsKey && <small>Ollama and LM Studio do not use one by default.</small>}
                  </label>

                  <label class="field">
                    <span>Vision model</span>
                    <input
                      type="text"
                      list="ai-models"
                      placeholder={preset.sampleModel ? `e.g. ${preset.sampleModel}` : 'Blank — nothing that reads pictures'}
                      value={s.ai.visionModel}
                      onInput={(e) => updateAi({ visionModel: (e.target as HTMLInputElement).value })}
                    />
                    <datalist id="ai-models">
                      {models.map((m) => (
                        <option key={m} value={m} />
                      ))}
                    </datalist>
                    <small>
                      Only <em>Transcribe</em>, and <em>Suggest a name</em> for a picture or a
                      scanned PDF, use this, and it has to be a model that can see — a
                      text-only one will take the picture and answer about nothing. Leave it blank
                      if you have no vision model; everything else still works.
                    </small>
                  </label>
                  </>
                  )}

                  <div class="field-row">
                    {!fromServer && (
                    <label class="field">
                      <span>Text model</span>
                      <input
                        type="text"
                        list="ai-models"
                        placeholder="Same as the vision model"
                        value={s.ai.textModel}
                        onInput={(e) => updateAi({ textModel: (e.target as HTMLInputElement).value })}
                      />
                      <small>
                        Rewriting, summarising and asking questions all use this. Falls back to the
                        vision model when blank, so one model in either field is enough.
                      </small>
                    </label>
                    )}
                    <label class="field">
                      <span>Notes per question</span>
                      <input
                        type="number"
                        min={1}
                        max={50}
                        value={s.ai.notesPerQuestion}
                        onInput={(e) =>
                          updateAi({
                            notesPerQuestion: Math.min(
                              50,
                              Math.max(1, Number((e.target as HTMLInputElement).value) || 1),
                            ),
                          })
                        }
                      />
                      <small>
                        How many of the notes a question matches are sent. The limit that usually
                        binds — every answer says how many matched and how many it could take.
                      </small>
                    </label>
                    {!fromServer && (
                    <label class="field">
                      <span>Context budget</span>
                      <input
                        type="number"
                        min={1000}
                        step={1000}
                        value={s.ai.contextTokens}
                        onInput={(e) =>
                          updateAi({
                            contextTokens: Math.max(
                              1000,
                              Number((e.target as HTMLInputElement).value) || 1000,
                            ),
                          })
                        }
                      />
                      <small>
                        Tokens the model can read at once. Decides how many passes a big summary
                        takes — 8000 for a small local model, 100000+ for a hosted one.
                      </small>
                    </label>
                    )}
                    {/*
                      * Only where there is something encrypted to send. Off by
                      * default, and asked on each device (docs/encryption.md §7).
                      */}
                    {encryptionStatus.value !== 'off' && (
                      <label class="check">
                        <input
                          type="checkbox"
                          checked={!!s.ai.sendDecrypted}
                          onChange={(e) => updateAi({ sendDecrypted: (e.target as HTMLInputElement).checked })}
                        />
                        <span>
                          Send decrypted content to AI
                          <small>
                            Lets Ask, Summarise and Change this passage read encrypted notes while
                            the vault is unlocked, which sends their text to the provider above
                            {ai.relayAuth && ' through your Slate server, whose owner could read it'}.
                            Anything made from them is saved encrypted. Off, encrypted notes are
                            sent as their properties alone.
                          </small>
                        </span>
                      </label>
                    )}
                  </div>

                  {/*
                    * Said before the request rather than after it. A page served
                    * over https cannot call http, and the browser's error for
                    * that is the same TypeError as four other problems — so the
                    * one failure that can be known in advance is reported in
                    * advance, while the address is still on screen to fix.
                    */}
                  {(pre.kind === 'blocked' || pre.kind === 'caution') && (
                    <div
                      class={pre.kind === 'blocked' ? 'callout callout-danger' : 'callout'}
                      style={{ whiteSpace: 'pre-wrap' }}
                    >
                      {pre.kind === 'blocked' && (
                        <IconWarn size={13} style={{ verticalAlign: '-2px', marginRight: 4 }} />
                      )}
                      {pre.message}
                    </div>
                  )}

                  {!ai.relayAuth && (
                  <div style={{ marginTop: 18, display: 'flex', gap: 8, alignItems: 'center' }}>
                    <button class="btn btn-primary" disabled={aiTesting} onClick={testAi}>
                      {aiTesting ? 'Testing…' : 'Test connection'}
                    </button>
                    <span style={{ fontSize: 12, color: 'var(--text-faint)' }}>
                      {models.length ? `${models.length} models available` : 'Not tested'}
                    </span>
                  </div>
                  )}

                  {preset.corsFix && !ai.relayAuth && (
                    <div class="callout">
                      <strong>If it cannot be reached,</strong> it is usually CORS — the server has
                      to allow this origin (<code>{location.origin}</code>).{' '}
                      {preset.corsFix(location.origin)}
                    </div>
                  )}

                  {!ai.relayAuth && (
                  <div class="callout">
                    The key and the address are stored in this browser's local database, beside the
                    WebDAV password and for the same reason: they are never written into the vault,
                    so they never sync to your other devices.
                  </div>
                  )}

                  <label class="field">
                    <span>Where generated notes go</span>
                    <input
                      type="text"
                      placeholder="The vault root"
                      value={s.generatedFolder}
                      onInput={(e) =>
                        update({ generatedFolder: (e.target as HTMLInputElement).value })
                      }
                    />
                    <small>
                      Summaries and conversations are written here. Leave blank for the vault root.
                      Unlike everything else on this tab, this one is a filing preference rather
                      than a secret, so it follows you to your other devices.
                    </small>
                  </label>

                  {/*
                    * What is actually on, right now, given what is in the fields
                    * above. This exists because of the way this went wrong once:
                    * a blank Vision model took every AI feature off the screen at
                    * the same moment, and with all of them gone there was nothing
                    * left to explain itself. A panel that states its own effect
                    * turns that from a mystery into a line of text.
                    */}
                  <div class="ai-status" role="status">
                    {AI_FEATURES.map((f) => {
                      const on = isConfigured(ai, f.capability)
                      return (
                        <div key={f.label} class="ai-status-row" data-on={on}>
                          <span class="ai-status-mark" aria-hidden="true">
                            {on ? '●' : '○'}
                          </span>
                          <span class="ai-status-name">{f.label}</span>
                          <span class="ai-status-why">
                            {on ? modelFor(ai, f.capability) : f.missing}
                          </span>
                        </div>
                      )
                    })}
                  </div>

                  <div class="callout">
                    <strong>What this switches on.</strong> A few things, each of which you start
                    and each of which shows you the result before anything is written:{' '}
                    <em>Transcribe</em> in the image viewer, <em>Suggest a name</em> in the menu of a
                    file in Files, <em>Change this passage</em> from the ✦
                    in a note's header (⌘⇧U), and <em>Summarise these notes</em> in the ⋯ menu
                    above the note list — which is also where <em>Ask your notes</em> starts a
                    conversation.
                    Nothing runs on its own and nothing is sent in the background — the only things
                    that ever leave this device are a picture or file you asked about, a passage
                    you selected, or notes you confirmed by count.
                  </div>
                </>
              )}
            </>
          )}

          {tab === 'about' && (
            <>
              <div class="field">
                <span>This device</span>
                <input
                  type="text"
                  value={s.deviceName}
                  onInput={(e) => update({ deviceName: (e.target as HTMLInputElement).value })}
                />
                <small>
                  Labels conflict copies, and names this device in the version history on
                  your other ones, and on your account page if you sync with Slate's own server.
                </small>
              </div>

              <div class="callout">
                <strong>Vault</strong>
                <br />
                {listAll().filter((f) => !f.deleted && f.kind === 'note').length} notes ·{' '}
                {listAll().filter((f) => !f.deleted && f.kind === 'attachment').length} files
                <br />
                {usage && (
                  <>
                    On-device storage: {formatBytes(usage.usage)}
                    {usage.quota ? ` of ${formatBytes(usage.quota)} available` : ''}
                    {/*
                      * The browser reports this per origin, not per vault, so
                      * with more than one it is the total — and saying "vault"
                      * about a figure that covers all of them would be a
                      * measurement of the wrong thing, quietly.
                      */}
                    {vaults.value.length > 1 && (
                      <>
                        <br />
                        <span style={{ color: 'var(--text-faint)' }}>
                          Shared by all {vaults.value.length} vaults on this device.
                        </span>
                      </>
                    )}
                  </>
                )}
              </div>

              <button
                class="btn"
                style={{ marginTop: 14 }}
                onClick={async () => {
                  const ok = await requestPersistence()
                  notify(
                    ok
                      ? 'This browser will keep your notes even under storage pressure.'
                      : 'The browser did not grant persistent storage. Install the app to improve the odds.',
                    ok ? 'info' : 'error',
                  )
                }}
              >
                Request persistent storage
              </button>

              <InstallRow />

              <UpdatePanel />

              {/*
               * This list said "⌘K on a selection makes a wikilink" long after
               * the wikilink moved to ⌘⇧K so that ⌘K could open the palette
               * from inside the editor too. A shortcut list that is wrong is
               * worse than no list, since the whole point of it is to be
               * believed — so it now also says where the live one is, which is
               * generated from the commands themselves and cannot drift.
               */}
              <div class="callout" style={{ marginTop: 18 }}>
                <strong>Keyboard</strong>
                <br />
                ⌘K palette · ⌘N new note · ⌘S sync · ⌘, settings · ⌘\ sidebar · ⌘⇧R calendar ·
                ⌘⇧F focus mode · ⌘⇧M source mode · ⌘F find in note · ⌘B bold · ⌘I italic ·
                ⌘⇧K wikilink from the selection
                <br />
                <small>
                  Every command, with the shortcut it answers to, is in the palette: press ⌘K and
                  type <code>&gt;</code>.
                </small>
              </div>
            </>
          )}
        </div>

        <div class="dialog-foot">
          <button class="btn btn-primary" onClick={() => (settingsOpen.value = false)}>
            Done
          </button>
        </div>
      </div>
    </div>
  )
}

/* ---------------------------------------------------------------- updating */

/**
 * What the browser is actually giving us to lay out in.
 *
 * An installed iOS PWA cannot be inspected — no dev tools, no URL bar — so when
 * the shell sits wrong on a device there is otherwise nothing to go on but a
 * photograph. These are the three numbers that decide it: the viewport, the
 * safe-area insets, and whether the shell's box ends flush with the bottom of
 * the screen. A non-zero overhang there means the insets are being counted
 * twice, which is exactly what a bar floating too high looks like.
 */
function displayInfo() {
  // env() values are not readable directly; resolve them through the used
  // padding of a throwaway element.
  const el = document.createElement('div')
  el.style.cssText =
    'position:fixed;top:0;left:0;width:0;height:0;visibility:hidden;' +
    'padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) ' +
    'env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px)'
  document.body.append(el)
  const cs = getComputedStyle(el)
  const inset = {
    top: Math.round(parseFloat(cs.paddingTop) || 0),
    right: Math.round(parseFloat(cs.paddingRight) || 0),
    bottom: Math.round(parseFloat(cs.paddingBottom) || 0),
    left: Math.round(parseFloat(cs.paddingLeft) || 0),
  }
  el.remove()

  const app = document.getElementById('app')?.getBoundingClientRect()
  const installed = matchMedia('(display-mode: standalone)').matches
  /*
   * How much shorter the web view is than the screen. In a browser tab this is
   * just the chrome and means nothing; installed, it is the band of dead space
   * below the app that no amount of CSS can paint into, because the page was
   * never handed those pixels. That is a web-view sizing problem — on iOS,
   * apple-mobile-web-app-status-bar-style.
   */
  const short = installed ? Math.round(screen.height - innerHeight) : 0
  return {
    w: Math.round(innerWidth),
    h: Math.round(innerHeight),
    screenH: Math.round(screen.height),
    inset,
    overhang: app ? Math.round(app.bottom - innerHeight) : 0,
    short: short > 1 ? short : 0,
    installed,
  }
}

/** `20260831T201000Z` → `2026-08-31 20:10 UTC`. */
function formatBuild(id: string): string {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})/.exec(id)
  return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]} UTC` : id
}

/**
 * Check for, and install, a new build.
 *
 * This exists because the honest answer to "just reload" is that it does not
 * work: a newly installed service worker waits for the old one to lose control
 * of every open page, and reloading never releases it. Short of closing all
 * tabs or clearing site data, there is otherwise no way out of a stale build
 * from inside the app — which is exactly the corner this button unsticks.
 */
function UpdatePanel() {
  const [busy, setBusy] = useState<'check' | 'reinstall' | undefined>(undefined)
  const [said, setSaid] = useState<string>()
  const waiting = updateReady.value
  const d = displayInfo()

  const upgrade = async () => {
    setBusy('check')
    setSaid(undefined)
    try {
      // Something already waiting means the check is done — go straight to it.
      if (!waiting) {
        const r = await check()
        if (r === 'unsupported') {
          setSaid('This browser is not running Slate from a service worker, so there is nothing to update — a normal reload always gets the latest build.')
          return
        }
        if (r === 'current') {
          setSaid('Slate is already on the newest build.')
          return
        }
      }
      setSaid('New build installed — restarting…')
      await apply()
    } catch (e) {
      setSaid((e as Error).message || 'The update check failed.')
    } finally {
      setBusy(undefined)
    }
  }

  const force = async () => {
    setBusy('reinstall')
    setSaid(undefined)
    try {
      await reinstall()
    } catch (e) {
      setSaid((e as Error).message)
      setBusy(undefined)
    }
  }

  return (
    <div class="callout" style={{ marginTop: 18 }}>
      <strong>Version</strong>
      <br />
      Build {formatBuild(BUILD_ID)}
      <br />
      <span style={{ color: 'var(--text-faint)' }}>
        {d.w}×{d.h} of {d.screenH} · {d.installed ? 'installed' : 'browser tab'} · safe area{' '}
        {d.inset.top}/{d.inset.right}/{d.inset.bottom}/{d.inset.left}
        {d.short > 0 && (
          <span style={{ color: 'var(--danger)' }}> · view is {d.short}px short of the screen</span>
        )}
        {d.overhang !== 0 && (
          <span style={{ color: 'var(--danger)' }}> · shell overhangs by {d.overhang}px</span>
        )}
      </span>
      {waiting && (
        <>
          <br />
          <span style={{ color: 'var(--accent)' }}>A newer build is installed and ready.</span>
        </>
      )}
      {said && (
        <>
          <br />
          {said}
        </>
      )}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
        <button class="btn btn-primary" onClick={() => void upgrade()} disabled={!!busy}>
          {busy === 'check' ? 'Updating…' : waiting ? 'Update and restart' : 'Check for updates'}
        </button>
        <button class="btn" onClick={() => void force()} disabled={!!busy}>
          {busy === 'reinstall' ? 'Reinstalling…' : 'Reinstall'}
        </button>
      </div>
      <small style={{ display: 'block', marginTop: 8, color: 'var(--text-faint)' }}>
        Reinstall throws away the cached copy of the app and downloads it again — the same effect as
        clearing the browser cache, without touching anything else the browser holds for this site.
        Your notes live in a separate database and are not affected. Needs a connection.{' '}
        <strong>On an installed app this does not refresh the icon, name, colours or how it fills
        the screen</strong> — those come from the manifest, which Android only re-reads when the app
        is removed from the launcher and installed again.
      </small>
    </div>
  )
}
