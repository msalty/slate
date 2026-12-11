/**
 * Attaching the sync targets.
 *
 * The failure these guard against looked like this from outside: the status
 * bar counting edits as pending, Settings saying "Not connected", and "Connect
 * and test" listing every file on the server and changing nothing — because
 * the folder had failed to restore at boot, the cloud backend was never
 * attached, and every later call believed it already had been.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RemoteAdapter } from '../core/types'

vi.mock('../core/foldersync', () => ({
  folderName: { value: '' },
  setFolderPollSec: vi.fn(),
  restoreFolder: vi.fn(async () => {}),
}))
vi.mock('../core/vaults', () => ({ setVaultTargets: vi.fn(async () => {}) }))
vi.mock('../core/devices', () => ({ setLocalDevice: vi.fn() }))
vi.mock('../core/sync', () => ({
  setAdapter: vi.fn(),
  setDeviceLabel: vi.fn(),
  startAutoSync: vi.fn(),
  stopAutoSync: vi.fn(),
  sync: vi.fn(async () => {}),
}))

/**
 * A fresh copy of the module for each test: what it remembers about the last
 * settings it applied is exactly what is under test, and must not leak.
 */
async function load() {
  vi.resetModules()
  const backend = await import('./backend')
  const folder = await import('../core/foldersync')
  const sync = await import('../core/sync')
  const { settings } = await import('../core/settings')
  const useServer = (url: string) => {
    settings.value = {
      ...settings.value,
      backend: 'webdav',
      autoSync: true,
      webdav: { url, username: 'me', password: 'pw', root: '' },
    }
  }
  /** The server the cloud engine was last handed, or undefined for none. */
  const attached = () => {
    const calls = vi.mocked(sync.setAdapter).mock.calls
    const last = calls.at(-1)?.[0] as RemoteAdapter | undefined
    return calls.length ? (last?.describe() ?? null) : 'never attached'
  }
  return {
    connect: backend.connectBackend,
    restoreFolder: vi.mocked(folder.restoreFolder),
    setAdapter: vi.mocked(sync.setAdapter),
    useServer,
    attached,
  }
}

function deferred() {
  let resolve!: () => void
  let reject!: (e: Error) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

beforeEach(() => {
  // The mocks outlive `resetModules`; their call records must not.
  vi.clearAllMocks()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

describe('connectBackend', () => {
  it('attaches the server even when the folder cannot be restored', async () => {
    const t = await load()
    t.useServer('https://dav.example.com')
    t.restoreFolder.mockRejectedValueOnce(new Error('the folder handle is gone'))

    await expect(t.connect()).resolves.toBeUndefined()
    expect(t.attached()).toBe('dav.example.com/')
  })

  /* What "Connect and test" does after its own test has succeeded. */
  it('tries again with the same settings after a call that did not finish', async () => {
    const t = await load()
    t.useServer('https://dav.example.com')
    t.setAdapter.mockImplementationOnce(() => {
      throw new Error('boom')
    })

    await expect(t.connect()).resolves.toBeUndefined()
    await t.connect()
    expect(t.setAdapter).toHaveBeenCalledTimes(2)
    expect(t.attached()).toBe('dav.example.com/')
  })

  /*
   * Typing a server address in Settings is a call per keystroke, and the
   * folder restore in each one takes as long as it takes. The one that ends
   * last must not be the one that wins.
   */
  it('lets newer settings win over an older call that finishes after them', async () => {
    const t = await load()
    const slow = deferred()
    t.restoreFolder.mockReturnValueOnce(slow.promise)

    t.useServer('https://old.example.com')
    const older = t.connect()
    t.useServer('https://new.example.com')
    await t.connect()
    expect(t.attached()).toBe('new.example.com/')

    slow.resolve()
    await older
    expect(t.attached()).toBe('new.example.com/')
    expect(t.setAdapter).toHaveBeenCalledTimes(1)
  })

  /* And an older call failing late must not undo what the newer one did. */
  it('keeps newer settings applied when an overtaken call fails', async () => {
    const t = await load()
    const slow = deferred()
    t.restoreFolder.mockReturnValueOnce(slow.promise)

    t.useServer('https://old.example.com')
    const older = t.connect()
    t.useServer('https://new.example.com')
    await t.connect()

    slow.reject(new Error('late failure'))
    await older
    await t.connect() // the same, newer settings again: nothing to do
    expect(t.setAdapter).toHaveBeenCalledTimes(1)
    expect(t.attached()).toBe('new.example.com/')
  })

  it('does the work once when the same settings arrive twice', async () => {
    const t = await load()
    t.useServer('https://dav.example.com')
    await Promise.all([t.connect(), t.connect()])
    expect(t.restoreFolder).toHaveBeenCalledTimes(1)
    expect(t.setAdapter).toHaveBeenCalledTimes(1)
  })
})
