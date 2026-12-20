/**
 * Rotating the vault key (docs/encryption.md §3.4): a new current key, a new
 * password and recovery key, and every note encrypted again under it, while
 * old keys stay so older ciphertext still opens.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryAdapter, MemoryServer } from '../adapters/memory'

const FAST = { argon2: { m: 64, t: 1, p: 1 } }

type Device = {
  vault: typeof import('./vault')
  sync: typeof import('./sync')
  enc: typeof import('./encryption')
  sealed: typeof import('./sealed')
}

let seq = 0
const stops: Array<() => void> = []

afterEach(() => {
  for (const stop of stops.splice(0)) stop()
})

async function makeDevice(name: string, server?: MemoryServer, db?: string): Promise<Device> {
  vi.resetModules()
  ;(globalThis as { __SLATE_DB__?: string }).__SLATE_DB__ = db ?? `slate-rotate-${name}-${++seq}`
  const vault = await import('./vault')
  const sync = await import('./sync')
  const devices = await import('./devices')
  const vaults = await import('./vaults')
  const d: Device = { vault, sync, enc: await import('./encryption'), sealed: await import('./sealed') }
  vaults.activeVaultId.value = db ?? `${name}-${seq}`
  devices.setLocalDevice(`id-${name}`, name)
  await vault.initVault()
  if (server) {
    sync.setAdapter(new MemoryAdapter(server))
    sync.setDeviceLabel(name)
  }
  stops.push(await d.enc.startEncryption())
  return d
}

const keyIds = (text: string) => [...text.matchAll(/slate-enc:\d+:(?:note|inline):([0-9a-f]{8}):/g)].map((m) => m[1])

/** A vault with an encrypted note, a plain note with a secret, and an encrypted note with one. */
async function vaultWithSecrets(d: Device) {
  const pending = await d.enc.prepareEncryption('old password', FAST)
  await pending.finish()
  const whole = await d.vault.createNote('', 'Whole', '---\ntags: [a]\n---\nAll of this.\n')
  await d.vault.setNoteEncrypted(whole, true)
  const mixed = await d.vault.createNote('', 'Mixed', 'Pin: 1234, door: 5678.\n')
  let text = d.vault.getText(mixed)!
  let at = text.indexOf('1234')
  text = (await d.sealed.sealSelection(text, at, at + 4)).text
  await d.vault.saveNote(mixed, text)
  const both = await d.vault.createNote('', 'Both', 'Code: 9999 here.\n')
  text = d.vault.getText(both)!
  at = text.indexOf('9999')
  await d.vault.saveNote(both, (await d.sealed.sealSelection(text, at, at + 4)).text)
  await d.vault.setNoteEncrypted(both, true)
  return { whole, mixed, both }
}

describe('rotating the vault key', () => {
  it('re-encrypts every note and secret under a new key, and stays unlocked', async () => {
    const d = await makeDevice('a', new MemoryServer())
    const { whole, mixed, both } = await vaultWithSecrets(d)
    const before = Object.fromEntries([whole, mixed, both].map((p) => [p, d.vault.getText(p)]))
    const oldKey = d.enc.vaultKeys.peek()!.current

    const pending = await d.enc.prepareKeyRotation({ password: 'old password' }, 'new password', FAST)
    await pending.finish()
    expect(d.enc.encryptionStatus.peek()).toBe('unlocked')
    const newKey = d.enc.vaultKeys.peek()!.current
    expect(newKey).not.toBe(oldKey)
    expect(d.vault.staleEncrypted().sort()).toEqual([both, mixed, whole].sort())

    const progress: number[] = []
    expect(await d.vault.reencryptVault((done) => progress.push(done))).toEqual({ changed: 3, failed: 0 })
    expect(progress.at(-1)).toBe(3)
    expect(d.vault.staleEncrypted()).toEqual([])
    for (const p of [whole, mixed, both]) {
      expect(keyIds(d.vault.getRaw(p)!.text!).every((k) => k === newKey)).toBe(true)
      expect(d.vault.getText(p)!.replace(/`[^`]+`/g, 'T')).toBe(before[p]!.replace(/`[^`]+`/g, 'T'))
    }
    // The secret inside the encrypted body was made again too.
    const inner = d.vault.getText(both)!
    expect(keyIds(inner)).toEqual([newKey])
    expect(await d.sealed.openInline(/`([^`]+)`/.exec(inner)![1])).toBe('9999')

    // Running it again finds nothing to do.
    expect(await d.vault.reencryptVault()).toEqual({ changed: 0, failed: 0 })

    await d.enc.lockVault()
    await expect(d.enc.unlockVault({ password: 'old password' })).rejects.toMatchObject({ code: 'wrong-secret' })
    await d.enc.unlockVault({ password: 'new password' })
    await d.sealed.whenOpened()
    expect(d.vault.getText(whole)).toBe(before[whole])
  })

  it('keeps old keys, so a version from before still opens', async () => {
    const d = await makeDevice('a', new MemoryServer())
    const { whole } = await vaultWithSecrets(d)
    const old = d.vault.getRaw(whole)!.text!
    const pending = await d.enc.prepareKeyRotation({ password: 'old password' }, 'new password', FAST)
    await pending.finish()
    await d.vault.reencryptVault()
    expect(await d.sealed.openText(old)).toBe('---\ntags: [a]\n---\nAll of this.\n')
  })

  it('opens with the new recovery key, and not the old one', async () => {
    const d = await makeDevice('a', new MemoryServer())
    const first = await d.enc.prepareEncryption('old password', FAST)
    await first.finish()
    const pending = await d.enc.prepareKeyRotation({ password: 'old password' }, 'new password', FAST)
    await pending.finish()
    await d.enc.lockVault()
    await expect(d.enc.unlockVault({ recoveryKey: first.recoveryKey })).rejects.toMatchObject({ code: 'wrong-secret' })
    await d.enc.unlockVault({ recoveryKey: pending.recoveryKey })
  })

  it('counts a note that will not decrypt, and carries on', async () => {
    const d = await makeDevice('a', new MemoryServer())
    const { whole, mixed } = await vaultWithSecrets(d)
    const raw = d.vault.getRaw(whole)!.text!
    const broken = raw.replace(/(slate-enc:1:note:[0-9a-f]{8}:)(.)/, (_, p, c) => p + (c === 'A' ? 'B' : 'A'))
    // Written as it would arrive from elsewhere: as stored text, not through a writer.
    await d.vault.saveNote(whole, broken)
    const pending = await d.enc.prepareKeyRotation({ password: 'old password' }, 'new password', FAST)
    await pending.finish()
    const out = await d.vault.reencryptVault()
    expect(out.failed).toBe(1)
    expect(out.changed).toBe(2)
    expect(d.vault.staleEncrypted()).toEqual([whole])
    expect(keyIds(d.vault.getRaw(mixed)!.text!)).toEqual([d.enc.vaultKeys.peek()!.current])
  })

  it('locks another device holding the old keys, which opens again with the new password', async () => {
    const server = new MemoryServer()
    const a = await makeDevice('a', server)
    const { whole } = await vaultWithSecrets(a)
    await a.sync.sync()
    const b = await makeDevice('b', server)
    await b.sync.sync()
    await b.enc.unlockVault({ password: 'old password' })

    const pending = await a.enc.prepareKeyRotation({ password: 'old password' }, 'new password', FAST)
    await pending.finish()
    await a.vault.reencryptVault()
    await a.sync.sync()
    await b.sync.sync()

    await vi.waitFor(() => expect(b.enc.encryptionStatus.peek()).toBe('locked'))
    expect(b.enc.lastLock.peek()?.reason).toBe('keyring-changed')
    await b.enc.unlockVault({ password: 'new password' })
    await b.sealed.whenOpened()
    expect(b.vault.getText(whole)).toBe('---\ntags: [a]\n---\nAll of this.\n')
  })

  it('hands the new keys to another window, which takes them up instead of locking', async () => {
    const db = `slate-rotate-windows-${++seq}`
    const first = await makeDevice('a', undefined, db)
    const pending0 = await first.enc.prepareEncryption('old password', FAST)
    await pending0.finish()
    const second = await makeDevice('a', undefined, db)
    await vi.waitFor(() => expect(second.enc.encryptionStatus.peek()).toBe('unlocked'))

    const pending = await first.enc.prepareKeyRotation({ password: 'old password' }, 'new password', FAST)
    await pending.finish()
    const current = first.enc.vaultKeys.peek()!.current
    // The keys reach the second window first; then the keyring does, as the
    // mirror between windows would bring it.
    await new Promise((r) => setTimeout(r, 50))
    await second.vault.writeBackstageText('encryption/keyring.json', first.vault.getText('.backstage/encryption/keyring.json')!)
    second.vault.revision.value++
    await vi.waitFor(() => expect(second.enc.vaultKeys.peek()?.current).toBe(current))
    await new Promise((r) => setTimeout(r, 600))
    expect(second.enc.encryptionStatus.peek()).toBe('unlocked')
    expect(first.enc.encryptionStatus.peek()).toBe('unlocked')
    expect(second.enc.lastLock.peek()).toBeNull()
  })
})
