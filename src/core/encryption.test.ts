/**
 * The vault's encryption state: setup, lock and unlock, auto-lock, staying
 * unlocked across a reload, other windows, and the keyring travelling between
 * devices by sync. See docs/encryption.md §3, §6 and §11.
 *
 * Each device is a fresh copy of the modules over its own database, as in
 * sync.test.ts, talking to one in-memory server.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryAdapter, MemoryServer } from '../adapters/memory'
import type { VaultKeys } from './crypto/keyring'

const FAST = { argon2: { m: 64, t: 1, p: 1 } }

type Device = {
  vault: typeof import('./vault')
  sync: typeof import('./sync')
  enc: typeof import('./encryption')
  settings: typeof import('./settings')
  token: typeof import('./crypto/token')
  keyring: typeof import('./crypto/keyring')
  db: typeof import('./db')
  stop: () => void
}

let seq = 0
const stops: Array<() => void> = []

afterEach(() => {
  for (const stop of stops.splice(0)) stop()
})

async function makeDevice(
  name: string,
  opts: { server?: MemoryServer; db?: string; vaultId?: string; before?: (d: Device) => void } = {},
): Promise<Device> {
  vi.resetModules()
  ;(globalThis as { __SLATE_DB__?: string }).__SLATE_DB__ = opts.db ?? `slate-enc-${name}-${++seq}`
  const vault = await import('./vault')
  const sync = await import('./sync')
  const devices = await import('./devices')
  const vaults = await import('./vaults')
  const d: Device = {
    vault,
    sync,
    enc: await import('./encryption'),
    settings: await import('./settings'),
    token: await import('./crypto/token'),
    keyring: await import('./crypto/keyring'),
    db: await import('./db'),
    stop: () => {},
  }
  // One channel per vault: two devices in one test process must not hear each other.
  vaults.activeVaultId.value = opts.vaultId ?? `${name}-${seq}`
  devices.setLocalDevice(`id-${name}`, name)
  await vault.initVault()
  if (opts.server) {
    sync.setAdapter(new MemoryAdapter(opts.server))
    sync.setDeviceLabel(name)
  }
  opts.before?.(d)
  d.stop = await d.enc.startEncryption()
  stops.push(d.stop)
  return d
}

async function setUp(d: Device, password = 'pw'): Promise<string> {
  const pending = await d.enc.prepareEncryption(password, FAST)
  await pending.finish()
  return pending.recoveryKey
}

async function roundTrip(keys: VaultKeys | null, d: Device): Promise<void> {
  expect(keys).not.toBeNull()
  const t = await d.token.encryptText(keys!, 'inline', 'secret')
  expect(await d.token.decryptText(keys!, 'inline', t)).toBe('secret')
}

const tick = () => new Promise((r) => setTimeout(r, 30))

describe('setting up encryption', () => {
  it('writes nothing until the recovery key has been seen', async () => {
    const d = await makeDevice('a')
    expect(d.enc.encryptionStatus.value).toBe('off')
    const pending = await d.enc.prepareEncryption('pw', FAST)
    expect(pending.recoveryKey).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){13}$/)
    expect(d.vault.getRaw(d.keyring.KEYRING_PATH)).toBeUndefined()
    expect(d.enc.encryptionStatus.value).toBe('off')

    await pending.finish()
    expect(d.enc.encryptionStatus.value).toBe('unlocked')
    await roundTrip(d.enc.vaultKeys.value, d)
  })

  it('writes the keyring and the recovery kit into backstage, out of sight', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    const at = (name: string) => d.vault.getRaw(`.backstage/encryption/${name}`)
    expect(at('keyring.json')).toMatchObject({ kind: 'note', mime: 'application/json' })
    expect(at('README.md')?.text).toMatch(/^<!-- slate-recovery-kit 2 -->/)
    expect(at('test-vectors.json')?.kind).toBe('note')
    // Stored as bytes, the way a pull would bring them back on another device.
    expect(at('decrypt.py')?.kind).toBe('attachment')
    const html = await at('decrypt.html')!.blob!.text()
    expect(html).toContain('hashwasm')
    expect(html).not.toContain('<!--ARGON2-->')
    expect(d.vault.notes.value.some((n) => n.path.startsWith('.backstage/'))).toBe(false)
    expect(d.vault.attachments.value).toEqual([])
  })

  it('is refused when the vault already has it', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    await expect(d.enc.prepareEncryption('again', FAST)).rejects.toMatchObject({ code: 'not-allowed' })
  })

  it('is refused at the last step if another device got there first', async () => {
    const server = new MemoryServer()
    const a = await makeDevice('a', { server })
    const b = await makeDevice('b', { server })
    const pending = await b.enc.prepareEncryption('mine', FAST)
    await setUp(a, 'theirs')
    await a.sync.sync()
    await b.sync.sync()
    await expect(pending.finish()).rejects.toMatchObject({ code: 'not-allowed' })
    expect(b.enc.encryptionStatus.value).toBe('locked')
    await b.enc.unlockVault({ password: 'theirs' })
    expect(b.enc.encryptionStatus.value).toBe('unlocked')
  })
})

describe('locking and unlocking', () => {
  it('locks, and unlocks with the password or the recovery key', async () => {
    const d = await makeDevice('a')
    const recoveryKey = await setUp(d)
    await d.enc.lockVault()
    expect(d.enc.encryptionStatus.value).toBe('locked')
    expect(d.enc.lastLock.value?.reason).toBe('manual')

    await expect(d.enc.unlockVault({ password: 'wrong' })).rejects.toMatchObject({ code: 'wrong-secret' })
    expect(d.enc.encryptionStatus.value).toBe('locked')

    await d.enc.unlockVault({ password: 'pw' })
    expect(d.enc.encryptionStatus.value).toBe('unlocked')
    await d.enc.lockVault()
    await d.enc.unlockVault({ recoveryKey })
    await roundTrip(d.enc.vaultKeys.value, d)
  })

  it('runs what has to happen before the keys go', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    const seen: Array<VaultKeys | null> = []
    d.enc.onBeforeLock(() => {
      seen.push(d.enc.vaultKeys.value)
    })
    await d.enc.lockVault()
    expect(seen).toHaveLength(1)
    expect(seen[0]).not.toBeNull()
  })

  it('locks itself after the set time without input, and never when set to 0', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    d.settings.update({ autoLockMinutes: 5 })
    d.enc.checkIdle(Date.now() + 4 * 60_000)
    expect(d.enc.encryptionStatus.value).toBe('unlocked')
    d.enc.checkIdle(Date.now() + 5 * 60_000 + 1000)
    await tick()
    expect(d.enc.encryptionStatus.value).toBe('locked')
    expect(d.enc.lastLock.value?.reason).toBe('idle')

    await d.enc.unlockVault({ password: 'pw' })
    d.settings.update({ autoLockMinutes: 0 })
    d.enc.checkIdle(Date.now() + 1e9)
    await tick()
    expect(d.enc.encryptionStatus.value).toBe('unlocked')
  })

  it('counts input as activity', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    d.settings.update({ autoLockMinutes: 5 })
    d.enc.markActive(Date.now() + 4 * 60_000)
    d.enc.checkIdle(Date.now() + 8 * 60_000)
    expect(d.enc.encryptionStatus.value).toBe('unlocked')
  })
})

describe('the password and the recovery key', () => {
  it('a password change keeps this device unlocked and takes the old password away', async () => {
    const d = await makeDevice('a')
    await setUp(d, 'old')
    await d.enc.changeVaultPassword({ password: 'old' }, 'new', FAST)
    expect(d.enc.encryptionStatus.value).toBe('unlocked')
    await d.enc.lockVault()
    await expect(d.enc.unlockVault({ password: 'old' })).rejects.toMatchObject({ code: 'wrong-secret' })
    await d.enc.unlockVault({ password: 'new' })
  })

  it('a new recovery key is written only when finished', async () => {
    const d = await makeDevice('a')
    const first = await setUp(d)
    const pending = await d.enc.prepareNewRecoveryKey({ password: 'pw' })
    await d.enc.lockVault()
    await d.enc.unlockVault({ recoveryKey: first })
    await pending.finish()
    await d.enc.lockVault()
    await expect(d.enc.unlockVault({ recoveryKey: first })).rejects.toMatchObject({ code: 'wrong-secret' })
    await d.enc.unlockVault({ recoveryKey: pending.recoveryKey })
  })
})

describe('staying unlocked on this device', () => {
  it('keeps the keys through a reload only when switched on', async () => {
    const db = `slate-enc-stay-${++seq}`
    const a = await makeDevice('a', { db, vaultId: 'stay' })
    await setUp(a)
    const t = await a.token.encryptText(a.enc.vaultKeys.value!, 'inline', 'kept')
    a.stop()

    // Off: a reload is locked.
    const off = await makeDevice('a', { db, vaultId: 'stay-off' })
    expect(off.enc.encryptionStatus.value).toBe('locked')
    await off.enc.unlockVault({ password: 'pw' })
    await off.enc.setStayUnlocked(true)
    off.stop()

    const on = await makeDevice('a', {
      db,
      vaultId: 'stay-on',
      before: (d) => d.settings.update({ stayUnlocked: true }),
    })
    expect(on.enc.encryptionStatus.value).toBe('unlocked')
    expect(await on.token.decryptText(on.enc.vaultKeys.value!, 'inline', t)).toBe('kept')
    for (const key of on.enc.vaultKeys.value!.keys.values()) expect(key.extractable).toBe(false)

    // Locking forgets them.
    await on.enc.lockVault()
    on.stop()
    const after = await makeDevice('a', {
      db,
      vaultId: 'stay-after',
      before: (d) => d.settings.update({ stayUnlocked: true }),
    })
    expect(after.enc.encryptionStatus.value).toBe('locked')
  })

  it('does not bring back keys the auto-lock would have taken', async () => {
    const db = `slate-enc-stale-${++seq}`
    const a = await makeDevice('a', { db, vaultId: 'stale', before: (d) => d.settings.update({ stayUnlocked: true }) })
    await setUp(a)
    const kept = await a.db.getMeta<{ lastActive: number }>('encryption.keys')
    expect(kept).toBeDefined()
    await a.db.setMeta('encryption.keys', { ...kept, lastActive: Date.now() - 60 * 60_000 })
    a.stop()
    const b = await makeDevice('a', {
      db,
      vaultId: 'stale-2',
      before: (d) => d.settings.update({ stayUnlocked: true, autoLockMinutes: 15 }),
    })
    expect(b.enc.encryptionStatus.value).toBe('locked')
  })

  it('turning it off forgets the keys', async () => {
    const d = await makeDevice('a', { before: (d) => d.settings.update({ stayUnlocked: true }) })
    await setUp(d)
    expect(await d.db.getMeta('encryption.keys')).toBeDefined()
    await d.enc.setStayUnlocked(false)
    expect(await d.db.getMeta('encryption.keys')).toBeUndefined()
  })
})

describe('other windows', () => {
  it('a window that opens later is handed the keys, and a lock reaches every window', async () => {
    const db = `slate-enc-windows-${++seq}`
    const first = await makeDevice('a', { db, vaultId: 'shared' })
    await setUp(first)
    const second = await makeDevice('a', { db, vaultId: 'shared' })
    await vi.waitFor(() => expect(second.enc.encryptionStatus.value).toBe('unlocked'))
    await roundTrip(second.enc.vaultKeys.value, second)

    await second.enc.lockVault()
    await vi.waitFor(() => expect(first.enc.encryptionStatus.value).toBe('locked'))
    expect(first.enc.lastLock.value?.reason).toBe('other-window')

    await first.enc.unlockVault({ password: 'pw' })
    await vi.waitFor(() => expect(second.enc.encryptionStatus.value).toBe('unlocked'))
  })

  it('a window in another vault hears nothing', async () => {
    const a = await makeDevice('a', { vaultId: 'one' })
    const b = await makeDevice('b', { vaultId: 'two' })
    await setUp(a)
    await setUp(b)
    await b.enc.lockVault()
    await tick()
    expect(a.enc.encryptionStatus.value).toBe('unlocked')
  })
})

describe('the keyring, by sync', () => {
  it('reaches another device, which unlocks with the same password', async () => {
    const server = new MemoryServer()
    const a = await makeDevice('a', { server })
    const b = await makeDevice('b', { server })
    await setUp(a)
    await a.sync.sync()
    await b.sync.sync()
    expect(b.enc.encryptionStatus.value).toBe('locked')
    await b.enc.unlockVault({ password: 'pw' })
    const t = await a.token.encryptText(a.enc.vaultKeys.value!, 'inline', 'across')
    expect(await b.token.decryptText(b.enc.vaultKeys.value!, 'inline', t)).toBe('across')
    expect(b.vault.getRaw('.backstage/encryption/decrypt.html')?.kind).toBe('attachment')
  })

  it('a password changed on two devices at once merges instead of conflicting', async () => {
    const server = new MemoryServer()
    const a = await makeDevice('a', { server })
    const b = await makeDevice('b', { server })
    await setUp(a, 'start')
    await a.sync.sync()
    await b.sync.sync()
    await b.enc.unlockVault({ password: 'start' })

    await a.enc.changeVaultPassword({ password: 'start' }, 'from-a', FAST)
    await new Promise((r) => setTimeout(r, 5))
    await b.enc.changeVaultPassword({ password: 'start' }, 'from-b', FAST)
    await a.sync.sync()
    await b.sync.sync()
    await a.sync.sync()

    const text = (d: Device) => d.vault.getText(d.keyring.KEYRING_PATH)
    expect(text(a)).toBe(text(b))
    const conflicts = (d: Device) => d.vault.listAll().filter((f) => /conflict/i.test(f.path))
    expect(conflicts(a)).toEqual([])
    expect(conflicts(b)).toEqual([])
    // Both stayed unlocked: a password change does not change the keys.
    expect(a.enc.encryptionStatus.value).toBe('unlocked')
    expect(b.enc.encryptionStatus.value).toBe('unlocked')
    // Merged by meaning: one wrap of each kind, the newer password's.
    const merged = a.keyring.parseKeyring(text(a)!)
    expect(merged.keys[0].wraps.map((w) => w.type).sort()).toEqual(['password', 'recovery'])
    await a.enc.lockVault()
    await expect(a.enc.unlockVault({ password: 'from-a' })).rejects.toMatchObject({ code: 'wrong-secret' })
    await a.enc.unlockVault({ password: 'from-b' })
  })

  it('a key changed elsewhere locks this device rather than encrypting under the old one', async () => {
    const server = new MemoryServer()
    const a = await makeDevice('a', { server })
    const b = await makeDevice('b', { server })
    await setUp(a)
    await a.sync.sync()
    await b.sync.sync()
    await b.enc.unlockVault({ password: 'pw' })

    // A rotation, written the way phase 5 will write it.
    const current = a.keyring.parseKeyring(a.vault.getText(a.keyring.KEYRING_PATH)!)
    const rotated = await a.keyring.rotateKey(current, { password: 'pw' }, 'pw', FAST)
    await a.vault.writeBackstageText('encryption/keyring.json', a.keyring.serializeKeyring(rotated.keyring))
    await a.sync.sync()
    await b.sync.sync()

    await vi.waitFor(() => expect(b.enc.encryptionStatus.value).toBe('locked'))
    expect(b.enc.lastLock.value?.reason).toBe('keyring-changed')
    await b.enc.unlockVault({ password: 'pw' })
    expect(b.enc.vaultKeys.value?.keys.size).toBe(2)
  })

  it('two devices that set up encryption before ever syncing end up with one keyring', async () => {
    const server = new MemoryServer()
    const a = await makeDevice('a', { server })
    const b = await makeDevice('b', { server })
    await setUp(a, 'same')
    await new Promise((r) => setTimeout(r, 5))
    await setUp(b, 'same')
    await a.sync.sync()
    await b.sync.sync()
    await a.sync.sync()

    expect(a.vault.getText(a.keyring.KEYRING_PATH)).toBe(b.vault.getText(b.keyring.KEYRING_PATH))
    const merged = a.keyring.parseKeyring(a.vault.getText(a.keyring.KEYRING_PATH)!)
    expect(merged.keys).toHaveLength(2)
    expect(merged.current).toBe(b.enc.vaultKeys.value?.current)
    // A's key is no longer current, so A locked; the shared password opens both keys.
    await vi.waitFor(() => expect(a.enc.encryptionStatus.value).toBe('locked'))
    const keys = await a.enc.unlockVault({ password: 'same' })
    expect(keys.missing).toEqual([])
    expect(keys.keys.size).toBe(2)
  })
})

describe('the recovery kit', () => {
  it('is written over an older kit and never over a newer one', async () => {
    const d = await makeDevice('a')
    await setUp(d)
    const readme = '.backstage/encryption/README.md'
    await d.vault.writeBackstageText('encryption/README.md', '<!-- slate-recovery-kit 99 -->\nfrom the future')
    expect(await d.enc.writeRecoveryKit()).toBe(false)
    expect(d.vault.getText(readme)).toContain('from the future')

    await d.vault.writeBackstageText('encryption/README.md', 'no marker at all')
    expect(await d.enc.writeRecoveryKit()).toBe(true)
    expect(d.vault.getText(readme)).toMatch(/^<!-- slate-recovery-kit 2 -->/)
  })
})
