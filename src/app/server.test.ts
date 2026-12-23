import { beforeEach, describe, expect, it, vi } from 'vitest'

const location = { origin: 'https://notes.example.com', href: 'https://notes.example.com/', host: 'notes.example.com' }
vi.stubGlobal('location', location)
vi.stubGlobal('navigator', { onLine: true, userAgent: 'Mozilla/5.0 (Linux; Android 15) Chrome/140', maxTouchPoints: 5 })

const act = vi.fn()
vi.mock('../core/sync', async (real) => ({ ...(await real<object>()), currentAdapter: () => ({ act }) }))
vi.mock('./update', () => ({ BUILD_ID: 'test' }))

import { settings, update, updateWebdav } from '../core/settings'
import { status } from '../core/sync'
import {
  CHECK_IN_MS,
  accountUrl,
  askServer,
  browserLink,
  checkIn,
  movedTo,
  platform,
  readServerInfo,
  server,
  vaultUrl,
  vaultUser,
  watchCheckIns,
} from './server'

const start = JSON.stringify(settings.value)
let clock = Date.now()

beforeEach(() => {
  settings.value = { ...JSON.parse(start), backend: 'webdav', deviceId: 'd1', deviceName: 'My phone' }
  updateWebdav({ url: `${location.origin}/dav/alice/`, username: 'alice', password: 'secret', root: '' })
  server.value = undefined
  act.mockReset().mockResolvedValue({ ok: true })
  clock += 2 * CHECK_IN_MS
})

const responds = (body: string, type: string, code = 200) =>
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: code, headers: { 'Content-Type': type } })))

describe('knowing the server', () => {
  it('takes only what it understands', () => {
    expect(readServerInfo({ slate: 1, signUp: true })).toEqual({ signUp: true, url: undefined })
    expect(readServerInfo({ slate: 1, url: 'https://a.example' })).toEqual({ signUp: false, url: 'https://a.example' })
    for (const not of [null, 'x', [], {}, { slate: 2 }]) expect(readServerInfo(not)).toBeUndefined()
    expect(readServerInfo({ slate: 1, url: 'javascript:alert(1)' })?.url).toBeUndefined()
  })

  it('finds nothing on another host', async () => {
    responds('<html>', 'text/html')
    await askServer()
    expect(server.value).toBeUndefined()
    responds('{"error":"no"}', 'application/json', 404)
    await askServer()
    expect(server.value).toBeUndefined()
  })

  it('keeps what it knew when it cannot ask', async () => {
    responds('{"slate":1,"signUp":true}', 'application/json')
    await askServer()
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('offline'))))
    await askServer()
    expect(server.value?.signUp).toBe(true)
  })

  it('links to the account page only when this vault syncs there', () => {
    expect(accountUrl.value).toBeUndefined()
    server.value = { signUp: false }
    expect(accountUrl.value).toBe('https://notes.example.com/account/')
    updateWebdav({ url: 'https://cloud.example/dav/alice/' })
    expect(accountUrl.value).toBeUndefined()
  })

  it('says when this copy is from another address', () => {
    server.value = { signUp: false, url: location.origin }
    expect(movedTo.value).toBeUndefined()
    server.value = { signUp: false, url: 'https://other.example' }
    expect(movedTo.value).toBe('https://other.example')
  })

  it('knows a vault’s address on it', () => {
    expect(vaultUser(vaultUrl('alice'))).toBe('alice')
    for (const not of ['https://evil.example/dav/alice/', `${location.origin}/dav/`, `${location.origin}/dav/a/b/`, 'x'])
      expect(vaultUser(not)).toBeUndefined()
  })
})

describe('opening the browser', () => {
  const url = 'https://notes.example.com/account/'
  const iPhone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)'
  const android = 'Mozilla/5.0 (Linux; Android 15) Chrome/140 Mobile Safari/537.36'
  it('is an ordinary link in a browser and on a computer', () => {
    expect(browserLink(url, { userAgent: iPhone, maxTouchPoints: 5, installed: false })).toBe(url)
    expect(browserLink(url, { userAgent: 'Windows NT 10.0 Chrome/140', maxTouchPoints: 0, installed: true })).toBe(url)
    expect(browserLink(url, { userAgent: 'Macintosh Safari/600', maxTouchPoints: 0, installed: true })).toBe(url)
  })
  it('leaves the installed app on a phone', () => {
    expect(browserLink(url, { userAgent: iPhone, maxTouchPoints: 5, installed: true })).toBe(`x-safari-${url}`)
    const link = browserLink(url, { userAgent: android, maxTouchPoints: 5, installed: true })
    expect(link).toMatch(/^intent:\/\/notes\.example\.com\/account\/#Intent;scheme=https;.*package=com\.android\.chrome;.*end$/)
    expect(browserLink(url, { userAgent: `${android} EdgA/140`, maxTouchPoints: 5, installed: true })).toContain('com.microsoft.emmx')
  })
  it('names the platform, telling an iPad from a Mac', () => {
    expect(platform('Macintosh', 5)).toBe('iPad')
    expect(platform('Macintosh', 0)).toBe('Mac')
    expect(platform('X11; CrOS x86_64', 0)).toBe('ChromeOS')
  })
})

describe('checking in', () => {
  it('says what this device is, now and then', async () => {
    await checkIn(clock)
    expect(act).toHaveBeenCalledWith('/account/api/device', {
      id: 'd1', name: 'My phone', platform: 'Android', app: false, build: 'test',
    })
    await checkIn(clock + 1000)
    expect(act).toHaveBeenCalledTimes(1)
    update({ deviceName: 'Pixel' })
    await checkIn(clock + 2000)
    expect(act).toHaveBeenCalledTimes(2)
    await checkIn(clock + 2000 + CHECK_IN_MS)
    expect(act).toHaveBeenCalledTimes(3)
  })

  it('tells no other server', async () => {
    for (const url of ['https://elsewhere.example/dav/alice/', `${location.origin}/webdav/alice/`]) {
      updateWebdav({ url })
      await checkIn(clock)
    }
    update({ backend: 'none' })
    await checkIn(clock)
    expect(act).not.toHaveBeenCalled()
  })

  it('does not mind a server that refuses', async () => {
    act.mockRejectedValue(new Error('There is no such action.'))
    await expect(checkIn(clock)).resolves.toBeUndefined()
  })

  it('happens after a sync, and not for each letter of a new name', () => {
    const stop = watchCheckIns()
    expect(act).not.toHaveBeenCalled()
    status.value = { ...status.value, lastSyncAt: clock }
    const calls = act.mock.calls.length
    update({ deviceName: 'M' })
    update({ deviceName: 'Mi' })
    expect(act.mock.calls.length).toBe(calls)
    stop()
  })
})
