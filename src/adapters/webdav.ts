/**
 * WebDAV adapter.
 *
 * Works against Nextcloud/ownCloud, Synology WebDAV Server, Apache mod_dav,
 * `rclone serve webdav`, and anything else that speaks the protocol. Nothing
 * leaves the browser except to the server the user names.
 *
 * Two things about WebDAV in a browser are worth knowing, because they are the
 * only realistic ways this fails to connect:
 *   1. CORS. The server must allow the origin the PWA is served from, allow the
 *      PROPFIND/PUT/DELETE/MKCOL methods, allow the Authorization/If-Match/Depth
 *      headers, and expose the ETag header. README has the config snippets.
 *   2. Depth: infinity. Apache disables it by default, so listing walks the
 *      tree with Depth: 1 instead, which every server supports.
 */

import { BACKSTAGE, NotFound, PreconditionFailed, type RemoteAdapter, type RemoteEntry } from '../core/types'
import { normPath } from '../core/util'
import { REQUEST_TIMEOUT_MS, bodySize, isTimeout, timeoutSignal, transferTimeout } from './net'

/**
 * How deep the tree walk will go.
 *
 * Reaching it is not a listing that stops early: sync reads a listing as the
 * whole truth about the remote, so anything the walk did not reach would look
 * exactly like a file another device had deleted. The walk therefore fails
 * rather than answering with part of the vault — see `list`.
 */
const MAX_DEPTH = 24

export interface WebdavConfig {
  url: string
  username: string
  password: string
  root: string
}

/** A path with its %-escapes undone, or as it is if they are malformed. */
function decoded(p: string): string {
  try {
    return decodeURIComponent(p)
  } catch {
    return p
  }
}

function encodePath(p: string): string {
  return p
    .split('/')
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/')
}

export function basicAuth(username: string, password: string): string {
  return `Basic ${btoa(unescape(encodeURIComponent(`${username}:${password}`)))}`
}

export class WebdavAdapter implements RemoteAdapter {
  readonly id = 'webdav'
  readonly label = 'WebDAV'
  private base: string
  private auth: string
  private connected = false

  constructor(private cfg: WebdavConfig) {
    const trimmed = cfg.url.replace(/\/+$/, '')
    const root = encodePath(normPath(cfg.root))
    this.base = root ? `${trimmed}/${root}` : trimmed
    this.auth =
      cfg.username || cfg.password
        ? basicAuth(cfg.username, cfg.password)
        : ''
  }

  target(): string {
    return `webdav:${this.base}`
  }

  describe(): string {
    try {
      const u = new URL(this.base)
      return `${u.host}${u.pathname}`
    } catch {
      return this.cfg.url
    }
  }

  isConnected(): boolean {
    return this.connected
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const h: Record<string, string> = { ...extra }
    if (this.auth) h.Authorization = this.auth
    return h
  }

  private urlFor(path: string): string {
    const p = encodePath(path)
    return p ? `${this.base}/${p}` : this.base
  }

  private async request(
    method: string,
    path: string,
    init: RequestInit & { headers?: Record<string, string>; timeoutMs?: number } = {},
  ): Promise<Response> {
    const { timeoutMs = REQUEST_TIMEOUT_MS, ...rest } = init
    let res: Response
    try {
      res = await fetch(this.urlFor(path), {
        ...rest,
        method,
        headers: this.headers(init.headers),
        // Basic auth is supplied explicitly; never attach ambient cookies.
        credentials: 'omit',
        cache: 'no-store',
        signal: timeoutSignal(timeoutMs),
      })
    } catch (e) {
      if (isTimeout(e))
        throw new Error(
          `${this.describe()} did not answer within ${Math.round(timeoutMs / 1000)}s (${method} ${path || '/'}). The next sync will try again.`,
        )
      // A network-level failure here is almost always CORS or an offline device.
      throw new Error(
        `Could not reach ${this.describe()}. If the server is up, this is usually a CORS problem — see the WebDAV section of the README. (${(e as Error).message})`,
      )
    }
    if (res.status === 401 || res.status === 403)
      throw new Error('WebDAV rejected the username or password.')
    if (res.status === 404) throw new NotFound(`${path} not found on the server`)
    if (res.status === 412) throw new PreconditionFailed()
    // Nextcloud and nginx both cap upload size by default, so this is the
    // ordinary way a large attachment fails — worth saying plainly rather than
    // reporting a bare status nobody can act on. It is the server's limit, not
    // ours, so the remedy is on the server.
    if (res.status === 413)
      throw new Error(
        `${this.describe()} refused ${path || '/'}: the file is larger than the server's upload limit.`,
      )
    if (res.status === 507) throw new Error('The WebDAV server is out of space.')
    if (!res.ok && res.status !== 207)
      throw new Error(`WebDAV ${method} ${path || '/'} failed: ${res.status} ${res.statusText}`)
    return res
  }

  async connect(): Promise<void> {
    if (!this.cfg.url) throw new Error('No WebDAV URL configured.')
    // A Depth:0 PROPFIND on the root is the cheapest possible reachability check.
    const res = await this.request('PROPFIND', '', {
      headers: { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
      body: PROPFIND_BODY,
    })
    if (res.status !== 207)
      throw new Error(
        `The server answered ${res.status} to a PROPFIND. Is this a WebDAV endpoint?`,
      )
    this.connected = true
  }

  async list(): Promise<RemoteEntry[]> {
    const out: RemoteEntry[] = []
    const seen = new Set<string>()
    // Breadth-first with Depth:1, a level at a time, bounded concurrency.
    let frontier: string[] = ['']
    let depth = 0
    while (frontier.length && depth < MAX_DEPTH) {
      const dirs: string[] = []
      for (let i = 0; i < frontier.length; i += 6) {
        const batch = frontier.slice(i, i + 6)
        const results = await Promise.all(batch.map((d) => this.listOne(d)))
        for (const entries of results) {
          for (const e of entries) {
            if (seen.has(e.path)) continue
            seen.add(e.path)
            if (e.isDir) dirs.push(e.path)
            out.push(e)
          }
        }
      }
      /*
       * Look inside `.backstage/` whether or not the root listing showed it.
       * Some servers leave dot-names out of listings but serve them by name
       * (copyparty does, unless the volume has the "dots" flag), and a vault
       * listed without its own folder reads as a vault whose settings were
       * deleted elsewhere. A server that has no such folder answers 404, which
       * listOne takes as empty.
       */
      if (depth === 0 && !seen.has(BACKSTAGE)) dirs.push(BACKSTAGE)
      frontier = dirs
      depth++
    }
    // Fail closed. A short listing is not a smaller vault, it is a wrong one:
    // the sync engine would read every unvisited file as deleted elsewhere and
    // move the local copies to the trash.
    if (frontier.length)
      throw new Error(
        `The vault on ${this.describe()} is nested more than ${MAX_DEPTH} folders deep, so this listing would have been incomplete. Nothing was changed.`,
      )
    return out
  }

  private async listOne(dir: string): Promise<RemoteEntry[]> {
    let res: Response
    try {
      res = await this.request('PROPFIND', dir, {
        headers: { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
        body: PROPFIND_BODY,
      })
    } catch (e) {
      if (e instanceof NotFound) return []
      throw e
    }
    const xml = await res.text()
    return this.parseMultistatus(xml, dir)
  }

  private parseMultistatus(xml: string, dir: string): RemoteEntry[] {
    const doc = new DOMParser().parseFromString(xml, 'application/xml')
    if (doc.querySelector('parsererror'))
      throw new Error('The WebDAV server returned a response this client could not parse.')

    // Decoded, like each href below: compared encoded against decoded, a base
    // with a space in it ("My Notes", or a user name in the URL) matched no
    // entry at all, and the vault read as empty.
    const basePath = decoded(new URL(this.base, location.href).pathname).replace(/\/+$/, '')
    const out: RemoteEntry[] = []

    for (const resp of Array.from(doc.getElementsByTagNameNS('DAV:', 'response'))) {
      const hrefEl = resp.getElementsByTagNameNS('DAV:', 'href')[0]
      if (!hrefEl?.textContent) continue
      let href = hrefEl.textContent.trim()
      try {
        href = new URL(href, this.base).pathname
      } catch {
        /* already a path */
      }
      let rel = decoded(href)
      if (rel.startsWith(basePath)) rel = rel.slice(basePath.length)
      rel = normPath(rel)
      if (!rel || rel === normPath(dir)) continue // the collection itself

      // Only take direct children; some servers echo deeper entries.
      const parent = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ''
      if (normPath(parent) !== normPath(dir)) continue

      const ok = Array.from(resp.getElementsByTagNameNS('DAV:', 'propstat')).find((ps) =>
        (ps.getElementsByTagNameNS('DAV:', 'status')[0]?.textContent ?? '').includes('200'),
      )
      const prop = ok?.getElementsByTagNameNS('DAV:', 'prop')[0]
      const isDir =
        !!prop?.getElementsByTagNameNS('DAV:', 'collection').length || href.endsWith('/')
      const etag = prop?.getElementsByTagNameNS('DAV:', 'getetag')[0]?.textContent ?? undefined
      const lastMod = prop?.getElementsByTagNameNS('DAV:', 'getlastmodified')[0]?.textContent
      const len = prop?.getElementsByTagNameNS('DAV:', 'getcontentlength')[0]?.textContent

      out.push({
        path: rel,
        isDir,
        rev: etag ? etag.replace(/^W\//, '').replace(/"/g, '') : undefined,
        mtime: lastMod ? Date.parse(lastMod) || undefined : undefined,
        size: len ? Number(len) : undefined,
      })
    }
    return out
  }

  async getText(entry: RemoteEntry): Promise<{ text: string; rev?: string; mtime?: number }> {
    const res = await this.request('GET', entry.path)
    return {
      text: await res.text(),
      rev: cleanEtag(res.headers.get('ETag')) ?? entry.rev,
      mtime: parseDate(res.headers.get('Last-Modified')) ?? entry.mtime,
    }
  }

  async getBlob(entry: RemoteEntry): Promise<{ blob: Blob; rev?: string; mtime?: number }> {
    const res = await this.request('GET', entry.path, { timeoutMs: transferTimeout(entry.size) })
    return {
      blob: await res.blob(),
      rev: cleanEtag(res.headers.get('ETag')) ?? entry.rev,
      mtime: parseDate(res.headers.get('Last-Modified')) ?? entry.mtime,
    }
  }

  async put(
    path: string,
    body: Blob | string,
    mime: string,
    ifMatchRev: string | undefined,
  ): Promise<{ rev?: string; mtime?: number }> {
    await this.ensureDir(path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '')

    const headers: Record<string, string> = { 'Content-Type': mime }
    // If-Match makes the write conditional: the server refuses with 412 if
    // someone else changed the file since we last looked. This is the guarantee
    // that we never blindly overwrite another device's edit.
    if (ifMatchRev) headers['If-Match'] = `"${ifMatchRev}"`
    else headers['If-None-Match'] = '*' // create-only

    let res: Response
    try {
      res = await this.request('PUT', path, {
        headers,
        body,
        timeoutMs: transferTimeout(bodySize(body)),
      })
    } catch (e) {
      if (e instanceof PreconditionFailed) throw e
      // The folder may be gone since it was last made: ask for it again next time.
      this.ensured.clear()
      // Some servers answer If-None-Match:* with 405 rather than 412.
      if (!ifMatchRev && /failed: 40[59]/.test((e as Error).message)) throw new PreconditionFailed()
      throw e
    }

    /*
     * A 2xx says the server took the bytes, not that they are at `path`.
     * copyparty, among others, answers an upload to a name that already exists
     * by storing it under a new one — `Note.md-1796019915.623431-XUPAdR9v.md` —
     * and reporting success. Believed, that left the real file untouched, and
     * the sync record then described the untouched file: nothing looked
     * pending, other devices kept the old text, and each edit added a renamed
     * copy that every device pulled in as a note of its own.
     *
     * So the path is asked directly, and the revision kept is the one the file
     * *there* has — not the one in the response, which may describe a file
     * somewhere else.
     */
    const landed = await this.stat(path)
    const sent = bodySize(body)
    const elsewhere = storedElsewhere(res, this.urlFor(path))
    const unchanged = !!ifMatchRev && landed?.rev === ifMatchRev
    if (!landed || unchanged || (sent !== undefined && landed.size !== undefined && landed.size !== sent))
      throw new Error(
        `${this.describe()} accepted ${path} but did not store it under that name${
          elsewhere ? ` (it was saved as ${elsewhere})` : ''
        }. The server is probably set to keep both files rather than replace one: check that this account is allowed to overwrite and delete files (see the WebDAV section of the README). Nothing is lost: the note is still here and will be sent again.`,
      )
    return {
      rev: landed.rev ?? cleanEtag(res.headers.get('ETag')),
      mtime: landed.mtime ?? parseDate(res.headers.get('Last-Modified')),
    }
  }

  /** One file's entry, by a Depth:0 PROPFIND on it; undefined when it is not there. */
  private async stat(path: string): Promise<RemoteEntry | undefined> {
    const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
    let res: Response
    try {
      res = await this.request('PROPFIND', path, {
        headers: { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
        body: PROPFIND_BODY,
      })
    } catch (e) {
      if (e instanceof NotFound) return undefined
      throw e
    }
    return this.parseMultistatus(await res.text(), dir).find((e) => e.path === normPath(path))
  }

  /**
   * Delete, conditionally.
   *
   * `If-Match` is what makes replicating another device's delete safe: between
   * the listing this run is working from and this request, a third device may
   * have written to the file, and deleting it then would destroy content this
   * device has never seen. The server answers 412 instead, which the sync
   * engine reads as "resurrect it".
   */
  async remove(entry: RemoteEntry, ifMatchRev?: string): Promise<void> {
    const rev = ifMatchRev ?? entry.rev
    try {
      await this.request('DELETE', entry.path, {
        headers: rev ? { 'If-Match': `"${rev}"` } : {},
      })
    } catch (e) {
      if (e instanceof NotFound) return // already gone; that is success
      throw e
    }
  }

  /**
   * Ask Slate's container to do something about shared folders.
   *
   * Only from the address Slate itself is served from. The server insists on
   * it, and the password must never follow a path to another host.
   */
  async act(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { origin } = new URL(this.base, location.href)
    const at = new URL(path, origin)
    if (at.origin !== origin) throw new Error('The server named an address that is not its own.')
    if (origin !== location.origin)
      throw new Error(`This only works in the Slate that ${origin} serves. Open ${origin}/account/ to do it there.`)
    let res: Response
    try {
      res = await fetch(at, {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json', 'X-Slate-Action': '1' }),
        body: JSON.stringify(body),
        credentials: 'omit',
        cache: 'no-store',
        signal: timeoutSignal(REQUEST_TIMEOUT_MS),
      })
    } catch (e) {
      throw new Error(
        isTimeout(e)
          ? `${this.describe()} did not answer in time. It may still have gone through; the next sync will show.`
          : `Could not reach ${this.describe()}.`,
      )
    }
    const answer = (await res.json().catch(() => undefined)) as
      | { ok?: boolean; message?: string; [k: string]: unknown }
      | undefined
    if (res.ok && answer?.ok) {
      // Folders have come and gone.
      this.ensured.clear()
      return answer
    }
    if (res.status === 401) throw new Error('The server rejected the username or password.')
    throw new Error(answer?.message || `The server refused (${res.status}).`)
  }

  private ensured = new Set<string>()

  async ensureDir(path: string): Promise<void> {
    const p = normPath(path)
    if (!p || this.ensured.has(p)) return
    const parts = p.split('/')
    let cur = ''
    for (const seg of parts) {
      cur = cur ? `${cur}/${seg}` : seg
      if (this.ensured.has(cur)) continue
      try {
        const res = await fetch(this.urlFor(cur), {
          method: 'MKCOL',
          headers: this.headers(),
          credentials: 'omit',
          signal: timeoutSignal(REQUEST_TIMEOUT_MS),
        })
        // 405 = already exists, which is exactly what we want.
        if (!res.ok && res.status !== 405 && res.status !== 301)
          throw new Error(`Could not create folder "${cur}" (${res.status}).`)
      } catch (e) {
        if (e instanceof Error && e.message.startsWith('Could not create')) throw e
        // The request never got an answer, so whether the folder exists is
        // unknown. Nothing is remembered and nothing deeper is attempted: the
        // PUT that follows reports the real problem, and the next write asks
        // again rather than trusting a guess. Caching an uncertain "ensured"
        // here is how a single dropped connection stops a folder from ever
        // being created for the rest of the session.
        return
      }
      this.ensured.add(cur)
    }
  }
}

const PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:getetag/>
    <d:getlastmodified/>
    <d:getcontentlength/>
    <d:resourcetype/>
  </d:prop>
</d:propfind>`

/**
 * Where the server says it put an upload, when that is not where it was sent.
 * Only ever used to make the error message specific: a server that renames
 * quietly is caught by looking at the path itself.
 */
function storedElsewhere(res: Response, sentTo: string): string | undefined {
  const loc = res.headers.get('Location')
  if (!loc) return undefined
  try {
    const at = new URL(loc, sentTo)
    if (at.pathname === new URL(sentTo).pathname) return undefined
    return decodeURIComponent(at.pathname.split('/').pop() ?? '') || undefined
  } catch {
    return undefined
  }
}

function cleanEtag(v: string | null): string | undefined {
  if (!v) return undefined
  return v.replace(/^W\//, '').replace(/"/g, '') || undefined
}

function parseDate(v: string | null): number | undefined {
  if (!v) return undefined
  const t = Date.parse(v)
  return Number.isNaN(t) ? undefined : t
}
