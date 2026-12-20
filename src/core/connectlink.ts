/**
 * A link that fills in WebDAV sync for the server this app is served from.
 *
 *   https://notes.example.com/?connect=/dav/mike/&user=mike&folder=Work
 *
 * A host that serves Slate and WebDAV from one address, such as the `slate`
 * container, can hand one of these to a phone as a QR code: Slate opens on
 * Settings → Sync with the address, username and vault folder filled in, and
 * nothing happens until the password is typed and "Connect and test" pressed.
 * The password is never in the link.
 *
 * Only a path is accepted, resolved against this app's own address. A link
 * naming another server could otherwise point a vault's notes at it, or have
 * someone type a password into it, from nothing more than a scanned code. A
 * host serving WebDAV from somewhere else is set up by hand, as before.
 */

export type ConnectLink = {
  /** The WebDAV address, always on this app's own origin. */
  url: string
  username: string
  /** "Vault folder on the server"; empty for the top of the share. */
  root: string
}

/** The parameters a connect link consumes, cleared once it has been read. */
export const CONNECT_PARAMS = ['connect', 'user', 'folder'] as const

// Control characters have no business in a name, a folder or a URL path.
const CONTROL = /[\u0000-\u001f\u007f]/

export function parseConnectLink(search: string, origin: string): ConnectLink | undefined {
  const q = new URLSearchParams(search)
  const path = q.get('connect')
  if (path === null) return undefined
  const username = (q.get('user') ?? '').trim()
  const root = (q.get('folder') ?? '').trim()

  // A path on this origin: not `//other.host/` or `/\other.host/`, which a
  // browser reads as another server, and nothing a URL parser would bend.
  if (!path.startsWith('/') || path.startsWith('//') || path.startsWith('/\\')) return undefined
  if (CONTROL.test(path) || CONTROL.test(username) || CONTROL.test(root)) return undefined
  if (!username || username.length > 64 || root.length > 128) return undefined
  if (root.split(/[/\\]/).some((seg) => seg === '..')) return undefined

  let url: URL
  try {
    url = new URL(path, origin)
  } catch {
    return undefined
  }
  if (url.origin !== origin) return undefined
  url.search = ''
  url.hash = ''
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return { url: url.href, username, root }
}

/** The search string with a connect link's parameters taken out. */
export function withoutConnectLink(search: string): string {
  const q = new URLSearchParams(search)
  for (const k of CONNECT_PARAMS) q.delete(k)
  const rest = q.toString()
  return rest ? `?${rest}` : ''
}
