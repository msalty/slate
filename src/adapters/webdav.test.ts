// @vitest-environment jsdom
/**
 * Writes that a WebDAV server accepted but did not make.
 *
 * copyparty, with its default settings, answers an upload to a name that
 * already exists by keeping both: the upload is stored as
 * `Note.md-<unix time>.<fraction>-<random>.md` and the PUT reports success.
 * Believed, the real file never changed, nothing looked pending, and every
 * edit added another renamed copy that every device pulled in as a note.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebdavAdapter } from './webdav'

type Row = { body: string; etag: string; mtime: number }

/** Just enough of a WebDAV server, behind `fetch`. */
function fakeServer(onExisting: 'replace' | 'keep-both') {
  const files = new Map<string, Row>()
  let n = 0
  const base = 'https://dav.example.com/notes'
  const stamp = () => ({ etag: `e${++n}`, mtime: Date.UTC(2026, 10, 30, 6, 25, n) })

  const entry = (path: string, r: Row) =>
    `<d:response><d:href>/notes/${encodeURI(path)}</d:href><d:propstat><d:prop>` +
    `<d:getetag>"${r.etag}"</d:getetag><d:getlastmodified>${new Date(r.mtime).toUTCString()}</d:getlastmodified>` +
    `<d:getcontentlength>${new Blob([r.body]).size}</d:getcontentlength><d:resourcetype/>` +
    `</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`

  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const path = decodeURIComponent(url.slice(base.length).replace(/^\//, ''))
    const h = (init.headers ?? {}) as Record<string, string>
    if (init.method === 'PROPFIND') {
      const rows =
        h.Depth === '0'
          ? files.has(path) ? [entry(path, files.get(path)!)] : path ? [] : ['']
          : [...files].map(([p, r]) => entry(p, r))
      if (h.Depth === '0' && path && !files.has(path)) return new Response('', { status: 404 })
      return new Response(
        `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${rows.join('')}</d:multistatus>`,
        { status: 207 },
      )
    }
    if (init.method === 'MKCOL') return new Response('', { status: 405 })
    if (init.method === 'PUT') {
      const body = typeof init.body === 'string' ? init.body : await (init.body as Blob).text()
      const cur = files.get(path)
      const match = h['If-Match']?.replace(/"/g, '')
      if (match && cur?.etag !== match) return new Response('', { status: 412 })
      if (cur && onExisting === 'keep-both') {
        const renamed = `${path}-1796019915.623431-XUPAdR9v.md`
        files.set(renamed, { body, ...stamp() })
        return new Response('', { status: 201 })
      }
      const r = { body, ...stamp() }
      files.set(path, r)
      return new Response('', { status: 201, headers: { ETag: `"${r.etag}"` } })
    }
    return new Response('', { status: 405 })
  })
  return { files, adapter: new WebdavAdapter({ url: base, username: '', password: '', root: '' }) }
}

afterEach(() => vi.unstubAllGlobals())

describe('a WebDAV write', () => {
  it('is recorded with the revision of the file it replaced', async () => {
    const { files, adapter } = fakeServer('replace')
    const first = await adapter.put('Plan.md', 'v1\n', 'text/markdown', undefined)
    const second = await adapter.put('Plan.md', 'v2\n', 'text/markdown', first.rev)
    expect(files.get('Plan.md')?.body).toBe('v2\n')
    expect(second.rev).toBe(files.get('Plan.md')?.etag)
  })

  it('fails, naming the cause, when the server kept both instead of replacing', async () => {
    const { files, adapter } = fakeServer('keep-both')
    const first = await adapter.put('Plan.md', 'v1\n', 'text/markdown', undefined)

    await expect(adapter.put('Plan.md', 'v2\n', 'text/markdown', first.rev)).rejects.toThrow(
      /did not store it under that name/,
    )
    // The real file is untouched, which is exactly what must not read as success.
    expect(files.get('Plan.md')?.body).toBe('v1\n')
  })

  /* Same length, so only the revision can tell — and it did not move. */
  it('notices an edit that kept its length', async () => {
    const { adapter } = fakeServer('keep-both')
    const first = await adapter.put('Plan.md', 'aaaa\n', 'text/markdown', undefined)
    await expect(adapter.put('Plan.md', 'bbbb\n', 'text/markdown', first.rev)).rejects.toThrow(
      /did not store it under that name/,
    )
  })
})

/**
 * A server with folders, whose listings leave out every dot-name but which
 * serves them when asked by name: copyparty without the "dots" volume flag.
 */
function dotHidingServer(files: Record<string, string>) {
  const base = 'https://dav.example.com/notes'
  const dirs = new Set<string>([''])
  for (const p of Object.keys(files)) {
    const segs = p.split('/')
    for (let i = 1; i < segs.length; i++) dirs.add(segs.slice(0, i).join('/'))
  }
  const asked: string[] = []
  const row = (p: string, isDir: boolean) =>
    `<d:response><d:href>/notes/${encodeURI(p)}${isDir ? '/' : ''}</d:href><d:propstat><d:prop>` +
    (isDir ? '<d:resourcetype><d:collection/></d:resourcetype>' : `<d:getetag>"${p}"</d:getetag><d:resourcetype/>`) +
    `</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const path = decodeURIComponent(url.slice(base.length).replace(/^\//, '')).replace(/\/$/, '')
    if (init.method !== 'PROPFIND') return new Response('', { status: 405 })
    asked.push(path)
    if (!dirs.has(path)) return new Response('', { status: 404 })
    const child = (p: string) => {
      const parent = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : ''
      const name = p.slice(parent.length ? parent.length + 1 : 0)
      return parent === path && !name.startsWith('.')
    }
    const rows = [
      ...[...dirs].filter((d) => d && child(d)).map((d) => row(d, true)),
      ...Object.keys(files).filter(child).map((f) => row(f, false)),
    ]
    return new Response(
      `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${rows.join('')}</d:multistatus>`,
      { status: 207 },
    )
  })
  return { asked, adapter: new WebdavAdapter({ url: base, username: '', password: '', root: '' }) }
}

describe('a WebDAV listing', () => {
  it('looks inside .backstage/ even when the server leaves it out of the root listing', async () => {
    const { adapter } = dotHidingServer({
      'Note.md': 'hi',
      '.backstage/config.json': '{}',
      '.backstage/calendar/2026/Standup.md': 'x',
      '.obsidian/app.json': '{}',
    })
    const paths = (await adapter.list()).filter((e) => !e.isDir).map((e) => e.path)
    expect(paths.sort()).toEqual(['.backstage/calendar/2026/Standup.md', '.backstage/config.json', 'Note.md'])
  })

  it('takes a server without the folder as having none', async () => {
    const { adapter, asked } = dotHidingServer({ 'Note.md': 'hi' })
    const paths = (await adapter.list()).map((e) => e.path)
    expect(paths).toEqual(['Note.md'])
    expect(asked).toContain('.backstage')
  })

  it('finds the files under a vault folder or address with a space in it', async () => {
    for (const [url, root, prefix] of [
      ['https://dav.example.com/dav/alice/', 'My Notes', '/dav/alice/My%20Notes'],
      ['https://dav.example.com/dav/Jane%20Doe', '', '/dav/Jane%20Doe'],
    ]) {
      vi.stubGlobal('fetch', async (u: string) => {
        const dir = new URL(u).pathname.replace(/\/$/, '')
        const rows =
          dir === prefix
            ? [`${prefix}/`, `${prefix}/Hello%20there.md`, `${prefix}/Sub%20folder/`]
            : dir === `${prefix}/Sub%20folder`
              ? [`${prefix}/Sub%20folder/`, `${prefix}/Sub%20folder/Deep.md`]
              : null
        if (!rows) return new Response('', { status: 404 })
        const xml = rows
          .map(
            (h) =>
              `<d:response><d:href>${h}</d:href><d:propstat><d:prop>` +
              (h.endsWith('/') ? '<d:resourcetype><d:collection/></d:resourcetype>' : `<d:getetag>"${h}"</d:getetag>`) +
              `</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`,
          )
          .join('')
        return new Response(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${xml}</d:multistatus>`, {
          status: 207,
        })
      })
      const adapter = new WebdavAdapter({ url, username: '', password: '', root })
      const paths = (await adapter.list()).filter((e) => !e.isDir).map((e) => e.path)
      expect(paths.sort(), url + root).toEqual(['Hello there.md', 'Sub folder/Deep.md'])
    }
  })
})
