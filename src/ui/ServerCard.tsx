/**
 * What Slate shows when it was opened from its own container: signing in with a
 * name and a password, a way to the account page, and a word when this copy
 * was installed from an address the server is not used at. See app/server.ts.
 */

import { useEffect, useRef, useState } from 'preact/hooks'
import { installWay } from '../app/install'
import { accountUrl, browserLink, isPutOff, movedTo, putOff, putOffTick, server, vaultUrl } from '../app/server'
import type { WebdavConfig } from '../adapters/webdav'
import { settings } from '../core/settings'
import { pendingCount, status } from '../core/sync'
import { IconSync, IconWarn } from './Icons'
import { InstallSteps } from './InstallBanner'
import { notify, openSettings } from './state'

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    notify('Link copied. Paste it into your browser.')
  } catch {
    notify(text)
  }
}

/** A link that leaves the installed app for the browser, and a way to copy it. */
function BrowserLink({ url, label, primary, only }: { url: string; label: string; primary?: boolean; only?: boolean }) {
  const href = browserLink(url)
  return (
    <>
      <a
        class={`btn${primary ? ' btn-primary' : ''}`}
        href={href}
        // A scheme of the system's own goes straight to it; a tab would be left empty.
        {...(href === url ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
      >
        {label}
      </a>
      {!only && (
        <button class="btn" type="button" onClick={() => void copy(url)}>
          Copy link
        </button>
      )}
    </>
  )
}

/** In Settings › Sync, once this vault syncs with the container. */
export function AccountRow() {
  const url = accountUrl.value
  if (!url) return null
  return (
    <div class="field">
      <span>Your account</span>
      <div class="account-row">
        <BrowserLink url={url} label="Open your account page" />
      </div>
      <small>
        Your devices, shared folders and password on this server. It opens in your browser, where you
        sign in with the same username and password.
      </small>
    </div>
  )
}

/** In Settings › Sync, in place of the WebDAV form: the server is this one. */
export function ServerSignIn({
  username = '',
  root = '',
  busy,
  note,
  onSignIn,
  onOther,
}: {
  username?: string
  root?: string
  busy: boolean
  /** What connecting would change, if this vault syncs with something else. */
  note?: string
  onSignIn: (webdav: WebdavConfig) => void
  onOther: () => void
}) {
  const [name, setName] = useState(username)
  const [password, setPassword] = useState('')
  const [folder, setFolder] = useState(root)
  const passwordRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    setName(username)
    setFolder(root)
    if (username) passwordRef.current?.focus()
  }, [username, root])
  // Safari's installed app starts with storage of its own, so what is typed
  // here first would have to be typed there again.
  const way = installWay.value
  const user = name.trim().toLowerCase()

  return (
    <form
      class="server-signin"
      onSubmit={(e) => {
        e.preventDefault()
        if (user && password)
          onSignIn({ url: vaultUrl(user), username: user, password, root: folder.trim() })
      }}
    >
      <h4>Sign in to {location.host}</h4>
      {(way === 'ios' || way === 'mac') && (
        <div class="callout">
          <strong>Install Slate first.</strong> <InstallSteps way={way} /> Then open it from there and
          sign in: the app keeps its notes apart from Safari, and would ask you again.
        </div>
      )}
      {note && <div class="callout">{note}</div>}
      <div class="field-row">
        <label class="field">
          <span>Username</span>
          <input
            type="text"
            required
            autocomplete="username"
            autocapitalize="none"
            spellcheck={false}
            value={name}
            onInput={(e) => setName((e.target as HTMLInputElement).value)}
          />
        </label>
        <label class="field">
          <span>Password</span>
          <input
            type="password"
            required
            autocomplete="current-password"
            ref={passwordRef}
            value={password}
            onInput={(e) => setPassword((e.target as HTMLInputElement).value)}
          />
        </label>
      </div>
      <label class="field">
        <span>Vault folder (optional)</span>
        <input
          type="text"
          value={folder}
          onInput={(e) => setFolder((e.target as HTMLInputElement).value)}
        />
        <small>Only if you were given one. Leave it blank to sync your whole vault.</small>
      </label>
      <div class="account-row">
        <button class="btn btn-primary" disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
        {server.value?.signUp && !username && (
          <BrowserLink url={`${server.value.url ?? location.origin}/account/sign-up`} label="Create an account" only />
        )}
        <button class="btn" type="button" onClick={onOther}>
          Sync another way
        </button>
      </div>
    </form>
  )
}

/** Which banner about the server there is something to say in, if any. */
export function serverNotice(): 'moved' | 'signin' | undefined {
  void putOffTick.value
  if (movedTo.value && !isPutOff('moved')) return 'moved'
  // Where installing comes first, the banner for that says so instead.
  const way = installWay.value
  if (server.value && settings.value.backend === 'none' && way !== 'ios' && way !== 'mac' && !isPutOff('signin'))
    return 'signin'
  return undefined
}

export function ServerBanner({ what }: { what: 'moved' | 'signin' }) {
  void status.value
  const to = movedTo.value
  if (what === 'moved' && to) {
    const waiting = pendingCount()
    const syncs = settings.value.backend !== 'none'
    return (
      <div class="conflict-banner install-banner" role="region" aria-label="This server has another address">
        <IconWarn size={16} class="install-icon" />
        <span class="install-text">
          <b>Slate on this server is used at {new URL(to).host}.</b> This copy is from {location.host} and
          keeps its notes apart. Install Slate from the other address and sign in there, then remove this
          one.{' '}
          {!syncs
            ? 'Notes here are only on this device, so sync them first.'
            : waiting > 0
              ? `Sync first: ${waiting} ${waiting === 1 ? 'change' : 'changes'} here ${waiting === 1 ? 'is' : 'are'} not on the server yet.`
              : ''}
        </span>
        <span class="install-actions">
          <BrowserLink url={`${to}/`} label="Open it" primary />
          <button class="status-btn" onClick={() => putOff('moved')}>
            Not now
          </button>
        </span>
      </div>
    )
  }
  return (
    <div class="conflict-banner install-banner" role="region" aria-label="Sync with this server">
      <IconSync size={16} class="install-icon" />
      <span class="install-text">
        <b>Sign in to sync with {location.host}.</b> Until then, your notes are only on this device.
      </span>
      <span class="install-actions">
        <button class="btn btn-primary install-go" onClick={() => openSettings('sync')}>
          Sign in
        </button>
        <button class="status-btn" onClick={() => putOff('signin')}>
          Not now
        </button>
      </span>
    </div>
  )
}
