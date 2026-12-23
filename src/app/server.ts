/**
 * The server this app came from, when that is Slate's own container
 * (docs/hosting.md). On any other host there is none of this: one small request
 * finds nothing, and nothing is offered.
 *
 * Three things follow from knowing it: signing in takes only a name and a
 * password, Settings can link to the person's own page there, and the server
 * can list which devices sync with it.
 */

import { computed, effect, signal, untracked } from '@preact/signals'
import { basicAuth } from '../adapters/webdav'
import { settings } from '../core/settings'
import { currentAdapter, status } from '../core/sync'
import { SNOOZE_MS, runningInstalled } from './install'
import { BUILD_ID } from './update'

/** What the server says of itself to anybody, at /account/server. */
export interface ServerInfo {
  /** Whether somebody can make an account by themselves. */
  signUp: boolean
  /** The one address it is meant to be used at, if it is kept to one. */
  url?: string
}

/** The container this app was opened from, as of the last time it was asked. */
export const server = signal<ServerInfo | undefined>(undefined)

export function readServerInfo(raw: unknown): ServerInfo | undefined {
  const r = raw as { slate?: unknown; signUp?: unknown; url?: unknown } | null
  if (!r || typeof r !== 'object' || r.slate !== 1) return undefined
  let url: string | undefined
  try {
    const u = new URL(String(r.url))
    if (u.protocol === 'https:' || u.protocol === 'http:') url = u.origin
  } catch {
    // Not set there.
  }
  return { signUp: r.signUp === true, url }
}

export async function askServer(): Promise<void> {
  try {
    const res = await fetch(new URL('/account/server', location.origin), { credentials: 'omit', cache: 'no-store' })
    // Another host may answer any address at all with a page of its own.
    const json = /^application\/json/.test(res.headers.get('Content-Type') ?? '')
    server.value = res.ok && json ? readServerInfo(await res.json()) : undefined
  } catch {
    // Not reached, which says nothing about what it is.
  }
}

/**
 * The origin and sign-in of the server this vault syncs with, when Slate was
 * opened from that same server. The password goes nowhere else.
 */
export function ownServer(): { origin: string; auth: string; container: boolean } | undefined {
  const { backend, webdav } = settings.value
  if (backend !== 'webdav' || !webdav.url) return undefined
  try {
    const at = new URL(webdav.url, location.href)
    if (at.origin !== location.origin) return undefined
    return {
      origin: at.origin,
      auth: basicAuth(webdav.username, webdav.password),
      container: /^\/dav\/[^/]+/.test(at.pathname),
    }
  } catch {
    return undefined
  }
}

/** A user's WebDAV address on the container this app came from. */
export function vaultUrl(username: string): string {
  return `${location.origin}/dav/${encodeURIComponent(username)}/`
}

/** The name in such an address, if that is what it is. */
export function vaultUser(url: string): string | undefined {
  try {
    const at = new URL(url)
    const m = /^\/dav\/([a-z0-9][a-z0-9_-]{0,31})\/?$/.exec(at.pathname)
    return at.origin === location.origin ? m?.[1] : undefined
  } catch {
    return undefined
  }
}

/** The person's own page on the server this vault syncs with. */
export const accountUrl = computed<string | undefined>(() =>
  server.value && ownServer()?.container ? `${server.value.url ?? location.origin}/account/` : undefined,
)

/** The address this copy should have been opened at, if it is another one. */
export const movedTo = computed<string | undefined>(() => {
  const url = server.value?.url
  return url && url !== location.origin ? url : undefined
})

/* ------------------------------------------------- opening the real browser */

export interface Where {
  userAgent: string
  maxTouchPoints: number
  /** Running as an installed app. */
  installed: boolean
}

function here(): Where {
  return {
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints ?? 0,
    installed: runningInstalled(),
  }
}

/**
 * The address to link to so that `url` opens in the browser and not in the
 * installed app.
 *
 * No web standard says this. The page is on the app's own origin, which the
 * system counts as part of the app, so on a phone an ordinary link opens it
 * inside. Each has its own way out: Safari's address scheme on iOS, and on
 * Android an intent that names the browser the app was installed with. On a
 * computer a new tab is the best there is, and a browser set to keep an app's
 * links in the app may still do so. Hence the Copy link button beside it.
 */
export function browserLink(url: string, w: Where = here()): string {
  if (!w.installed) return url
  const ua = w.userAgent
  if (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && w.maxTouchPoints > 1)) {
    return url.startsWith('https://') ? `x-safari-${url}` : url
  }
  if (/Android/.test(ua)) {
    const { protocol, host, pathname } = new URL(url)
    const app = /SamsungBrowser/.test(ua)
      ? 'com.sec.android.app.sbrowser'
      : /EdgA/.test(ua)
        ? 'com.microsoft.emmx'
        : 'com.android.chrome'
    return (
      `intent://${host}${pathname}#Intent;scheme=${protocol.slice(0, -1)};action=android.intent.action.VIEW;` +
      `package=${app};S.browser_fallback_url=${encodeURIComponent(url)};end`
    )
  }
  return url
}

/* ------------------------------------------------------------ the check-in */

/** How often a device that keeps syncing says so. */
export const CHECK_IN_MS = 15 * 60 * 1000

let last = { at: 0, as: '' }

export function platform(userAgent: string, maxTouchPoints: number): string {
  const ua = userAgent
  if (/iPhone|iPod/.test(ua)) return 'iPhone'
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && maxTouchPoints > 1)) return 'iPad'
  if (/Android/.test(ua)) return 'Android'
  if (/Macintosh/.test(ua)) return 'Mac'
  if (/Windows/.test(ua)) return 'Windows'
  if (/CrOS/.test(ua)) return 'ChromeOS'
  if (/Linux/.test(ua)) return 'Linux'
  return ''
}

/**
 * Tell the server that this device has just synced, so that its owner can see
 * which devices do. Nothing waits for it, and nothing depends on it: a server
 * too old to know it refuses, and is asked again a while later.
 */
export async function checkIn(now = Date.now()): Promise<void> {
  const own = ownServer()
  const adapter = currentAdapter()
  if (!own?.container || !adapter?.act) return
  const { deviceId, deviceName } = settings.peek()
  const w = here()
  const me = {
    id: deviceId,
    name: deviceName,
    platform: platform(w.userAgent, w.maxTouchPoints),
    app: w.installed,
    build: BUILD_ID,
  }
  const as = JSON.stringify([own.auth, me])
  if (as === last.as && now - last.at < CHECK_IN_MS) return
  last = { at: now, as }
  try {
    await adapter.act('/account/api/device', me)
  } catch {
    // Said again next time.
  }
}

/** Check in after each sync that finishes. Called once, at start. */
export function watchCheckIns(): () => void {
  return effect(() => {
    // Only the sync: read inside, every letter of a new name would be sent.
    if (status.value.lastSyncAt) untracked(() => void checkIn())
  })
}

/* ---------------------------------------------------------------- "Not now" */

/** Bumped by `putOff` so a banner can react to it. */
export const putOffTick = signal(0)

export type Notice = 'signin' | 'moved'

export function isPutOff(what: Notice, now = Date.now()): boolean {
  try {
    const at = Number(localStorage.getItem(`slate.server.${what}`)) || 0
    return at > 0 && now - at < SNOOZE_MS
  } catch {
    return false
  }
}

export function putOff(what: Notice, now = Date.now()): void {
  try {
    localStorage.setItem(`slate.server.${what}`, String(now))
  } catch {
    // Private mode: asked again next launch.
  }
  putOffTick.value++
}
