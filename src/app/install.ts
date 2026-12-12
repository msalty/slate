/**
 * Installing the app.
 *
 * Why it matters enough for a banner: Safari, on iOS and on the Mac, deletes
 * everything a site stores — IndexedDB included, which is where the notes are —
 * after seven days of use without a visit to it. A web app on the Home Screen
 * or in the Dock is not Safari and keeps its own count, which only moves on
 * days it is used. Chromium has no such clock, but an installed app is far
 * more likely to be granted persistent storage, opens in a window of its own,
 * and is one tap from the launcher.
 *
 * There are two ways to install, and they need different banners:
 *
 *  - **Chromium** (Chrome, Edge, Brave, Samsung Internet, on desktop and
 *    Android) fires `beforeinstallprompt` once the page meets its install
 *    criteria. Holding on to that event lets a button of ours open the
 *    browser's own install dialog. No event means it is not installable here —
 *    already installed, criteria not met, or turned off by policy — and then
 *    there is nothing to offer.
 *  - **Safari** has no event and no API. A page can only say where the menu
 *    item is: Share › Add to Home Screen on iOS and iPadOS (other browsers on
 *    iOS 16.4 and later have the same item in their share menu), File › Add to
 *    Dock on macOS Sonoma and later.
 *
 * A trap on the Safari side, stated in the banner rather than discovered: the
 * Home Screen or Dock app gets storage of its own, empty, separate from
 * Safari's. Notes that exist only in a Safari tab do not come along — they
 * reach the app through sync, or not at all.
 *
 * Firefox on the desktop cannot install web apps, and gets no banner.
 */

import { signal } from '@preact/signals'

/** Chromium's install event. Not in TypeScript's DOM library. */
interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

export type InstallWay =
  /** Chromium: our button opens the browser's install dialog. */
  | 'prompt'
  /** iOS or iPadOS: Share, then Add to Home Screen. */
  | 'ios'
  /** Safari 17+ on a Mac: File, then Add to Dock. */
  | 'mac'

/** What the browser reports about itself, so detection can be tested. */
export interface Browser {
  userAgent: string
  maxTouchPoints: number
  /** Running as an installed app already. */
  standalone: boolean
  /** HTTPS or localhost, without which nothing installs. */
  secure: boolean
  /** Service workers exist; without one an installed app is not offline. */
  serviceWorker: boolean
}

/**
 * Whether this browser installs by a menu item only Safari has, and which.
 *
 * iPadOS reports a Mac's user agent by default, so an iPad is told apart by its
 * touch screen: no Mac has one. On iOS every browser is WebKit, and since 16.4
 * the share menu of Chrome, Edge and Firefox has Add to Home Screen too, so
 * those count. An app's in-app browser (a link opened inside a social app)
 * does not: it has no share menu of its own, and its user agent leaves out
 * the `Safari/` token that every real browser on iOS sends.
 */
export function manualWay(b: Browser): InstallWay | undefined {
  if (b.standalone || !b.secure || !b.serviceWorker) return undefined
  const ua = b.userAgent
  const touchMac = /Macintosh/.test(ua) && b.maxTouchPoints > 1
  if (/iPhone|iPad|iPod/.test(ua) || touchMac) {
    return /Safari\//.test(ua) ? 'ios' : undefined
  }
  if (/Macintosh/.test(ua) && !/Chrome|Chromium|Edg|Firefox|OPR/.test(ua)) {
    const v = /Version\/(\d+)/.exec(ua)
    if (v && Number(v[1]) >= 17 && /Safari\//.test(ua)) return 'mac'
  }
  return undefined
}

/** True when this window is the installed app, on any platform. */
export function runningInstalled(): boolean {
  if (typeof window === 'undefined') return false
  if ((navigator as Navigator & { standalone?: boolean }).standalone === true) return true
  return ['standalone', 'window-controls-overlay', 'minimal-ui', 'fullscreen'].some(
    (m) => window.matchMedia?.(`(display-mode: ${m})`).matches,
  )
}

function browser(): Browser {
  return {
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints ?? 0,
    standalone: runningInstalled(),
    secure: window.isSecureContext,
    serviceWorker: 'serviceWorker' in navigator,
  }
}

let deferred: BeforeInstallPromptEvent | undefined

/** How this browser installs Slate, or undefined when it cannot or already has. */
export const installWay = signal<InstallWay | undefined>(
  typeof window === 'undefined' ? undefined : manualWay(browser()),
)

/**
 * Listen for Chromium's install event.
 *
 * Called at the top of boot, before the first render: the event fires once the
 * service worker is in place, which can be moments after load, and an event
 * that fires before anyone is listening is gone. `preventDefault()` keeps
 * Chrome's own mini-infobar off the screen on Android, so the banner is the
 * only thing asking.
 */
export function watchInstall(): void {
  if (typeof window === 'undefined') return
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault()
    deferred = e as BeforeInstallPromptEvent
    installWay.value = 'prompt'
  })
  window.addEventListener('appinstalled', () => {
    deferred = undefined
    installWay.value = undefined
  })
}

/**
 * Open the browser's install dialog. True if the person accepted.
 *
 * The event can be used once: whichever way they answer, it is spent, and
 * Chromium fires a fresh one later if the app is still installable.
 */
export async function promptInstall(): Promise<boolean> {
  const e = deferred
  if (!e) return false
  deferred = undefined
  installWay.value = undefined
  await e.prompt()
  const { outcome } = await e.userChoice
  return outcome === 'accepted'
}

/* ---- "Not now" ---------------------------------------------------------- */

const DISMISSED_KEY = 'slate.install.dismissed'

/** How long "Not now" keeps the banner away. */
export const SNOOZE_MS = 30 * 24 * 60 * 60 * 1000

/** When "Not now" was last chosen, if ever. Device-local, like the choice. */
function dismissedAt(): number {
  try {
    return Number(localStorage.getItem(DISMISSED_KEY)) || 0
  } catch {
    return 0
  }
}

/** True while a "Not now" is still in force. */
export function snoozed(now = Date.now(), at = dismissedAt()): boolean {
  return at > 0 && now - at < SNOOZE_MS
}

/** Bumped by `snooze()` so the banner can react to it. */
export const snoozeTick = signal(0)

export function snooze(now = Date.now()): void {
  try {
    localStorage.setItem(DISMISSED_KEY, String(now))
  } catch {
    // Private mode: asked again next launch, which is harmless.
  }
  snoozeTick.value++
}

/**
 * What to say about the installed app's empty storage, if anything.
 *
 * Only Safari's apps start empty; a Chromium install shares the browser's
 * storage and opens on the same notes. With sync set up, the app needs the
 * same server entered again. Without it, notes kept only in this tab would be
 * left behind, so they are worth a warning before anyone installs — and an
 * empty vault, which has nothing to leave behind, is worth no sentence at all.
 */
export function emptyAppNote(
  way: InstallWay,
  syncing: boolean,
  notes: number,
): string | undefined {
  if (way === 'prompt') return undefined
  if (syncing) return 'It starts empty: connect it to the same sync server.'
  if (notes > 0) return 'It starts empty, so set up sync first to bring these notes along.'
  return undefined
}
