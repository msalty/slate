import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type ForeignWrap,
  type Keyring,
  type VaultKeys,
  changePassword,
  createKeyring,
  mergeKeyrings,
  parseKeyring,
  replaceRecoveryKey,
  rotateKey,
  serializeKeyring,
  unlock,
} from './keyring'
import { decryptText, encryptText } from './token'

const argon = vi.hoisted(() => ({ calls: 0 }))

vi.mock('hash-wasm', async (importOriginal) => {
  const real = await importOriginal<typeof import('hash-wasm')>()
  return {
    ...real,
    argon2id: (options: Parameters<typeof real.argon2id>[0]) => {
      argon.calls++
      return real.argon2id(options)
    },
  }
})

/** Real Argon2id, at a cost tests can afford. */
const FAST = { argon2: { m: 64, t: 1, p: 1 } }

beforeEach(() => {
  argon.calls = 0
})

async function roundTrips(keys: VaultKeys, token: string, text: string) {
  expect(await decryptText(keys, 'inline', token)).toBe(text)
}

describe('createKeyring', () => {
  it('unlocks with the password and with the recovery key', async () => {
    const { keyring, recoveryKey, keys } = await createKeyring('pw', FAST)
    const token = await encryptText(keys, 'inline', 'secret')
    await roundTrips(await unlock(keyring, { password: 'pw' }), token, 'secret')
    await roundTrips(await unlock(keyring, { recoveryKey }), token, 'secret')
  })

  it('hands back keys that cannot be exported', async () => {
    const { keys } = await createKeyring('pw', FAST)
    for (const key of keys.keys.values()) expect(key.extractable).toBe(false)
  })

  it('survives being written and read back', async () => {
    const { keyring } = await createKeyring('pw', FAST)
    expect(parseKeyring(serializeKeyring(keyring))).toEqual(keyring)
  })

  it('refuses an empty password', async () => {
    await expect(createKeyring('', FAST)).rejects.toMatchObject({ code: 'not-allowed' })
  })

  it('uses the default Argon2id cost when none is given', async () => {
    const { keyring } = await createKeyring('pw')
    const wrap = keyring.keys[0].wraps.find((w) => w.type === 'password')!
    expect(wrap.kdf).toMatchObject({ alg: 'argon2id', v: 19, m: 65536, t: 3, p: 1 })
  }, 30_000)
})

describe('unlock', () => {
  it('says when the password is wrong', async () => {
    const { keyring } = await createKeyring('pw', FAST)
    await expect(unlock(keyring, { password: 'nope' })).rejects.toMatchObject({ code: 'wrong-secret' })
  })

  it('tells a mistyped recovery key from a wrong one', async () => {
    const { keyring, recoveryKey } = await createKeyring('pw', FAST)
    const other = (await createKeyring('pw', FAST)).recoveryKey
    await expect(unlock(keyring, { recoveryKey: other })).rejects.toMatchObject({ code: 'wrong-secret' })
    const typo = (recoveryKey[0] === 'A' ? 'B' : 'A') + recoveryKey.slice(1)
    await expect(unlock(keyring, { recoveryKey: typo })).rejects.toMatchObject({ code: 'checksum' })
  })

  it('normalizes the password, so either spelling of a character works', async () => {
    const { keyring } = await createKeyring('Ångström', FAST)
    await expect(unlock(keyring, { password: 'Ångström' })).resolves.toBeDefined()
  })

  it('runs Argon2id once, however many keys there are', async () => {
    let { keyring } = await createKeyring('pw', FAST)
    for (let i = 0; i < 3; i++) keyring = (await rotateKey(keyring, { password: 'pw' }, 'pw', FAST)).keyring
    expect(keyring.keys).toHaveLength(4)
    argon.calls = 0
    const keys = await unlock(keyring, { password: 'pw' })
    expect(keys.keys.size).toBe(4)
    expect(argon.calls).toBe(1)
  })
})

describe('changePassword', () => {
  it('swaps the password and leaves what was encrypted readable', async () => {
    const { keyring, keys } = await createKeyring('old', FAST)
    const token = await encryptText(keys, 'inline', 'secret')
    const next = await changePassword(keyring, { password: 'old' }, 'new', FAST)
    await expect(unlock(next, { password: 'old' })).rejects.toMatchObject({ code: 'wrong-secret' })
    await roundTrips(await unlock(next, { password: 'new' }), token, 'secret')
  })

  it('is how a forgotten password is replaced, using the recovery key', async () => {
    const { keyring, recoveryKey } = await createKeyring('forgotten', FAST)
    const next = await changePassword(keyring, { recoveryKey }, 'new', FAST)
    await expect(unlock(next, { password: 'new' })).resolves.toBeDefined()
    await expect(unlock(next, { recoveryKey })).resolves.toBeDefined()
  })

  it('needs the current secret', async () => {
    const { keyring } = await createKeyring('pw', FAST)
    await expect(changePassword(keyring, { password: 'guess' }, 'new', FAST)).rejects.toMatchObject({
      code: 'wrong-secret',
    })
  })
})

describe('replaceRecoveryKey', () => {
  it('retires the old recovery key and keeps the password', async () => {
    const first = await createKeyring('pw', FAST)
    const { keyring, recoveryKey } = await replaceRecoveryKey(first.keyring, { password: 'pw' }, FAST)
    expect(recoveryKey).not.toBe(first.recoveryKey)
    await expect(unlock(keyring, { recoveryKey: first.recoveryKey })).rejects.toMatchObject({
      code: 'wrong-secret',
    })
    await expect(unlock(keyring, { recoveryKey })).resolves.toBeDefined()
    await expect(unlock(keyring, { password: 'pw' })).resolves.toBeDefined()
  })
})

describe('rotateKey', () => {
  it('makes a new current key and keeps the old one for old text', async () => {
    const first = await createKeyring('old', FAST)
    const oldToken = await encryptText(first.keys, 'inline', 'before')
    const { keyring, recoveryKey, keys } = await rotateKey(first.keyring, { password: 'old' }, 'new', FAST)
    expect(keyring.current).not.toBe(first.keyring.current)
    expect(keyring.keys.map((k) => k.id)).toEqual([first.keyring.current, keyring.current])

    const newToken = await encryptText(keys, 'inline', 'after')
    expect(newToken).toContain(`:${keyring.current}:`)

    for (const secret of [{ password: 'new' }, { recoveryKey }]) {
      const opened = await unlock(keyring, secret)
      expect(opened.missing).toEqual([])
      await roundTrips(opened, oldToken, 'before')
      await roundTrips(opened, newToken, 'after')
    }
    await expect(unlock(keyring, { password: 'old' })).rejects.toMatchObject({ code: 'wrong-secret' })
    await expect(unlock(keyring, { recoveryKey: first.recoveryKey })).rejects.toMatchObject({
      code: 'wrong-secret',
    })
  })
})

describe('mergeKeyrings', () => {
  const at = (iso: string) => ({ ...FAST, now: new Date(iso) })

  it('keeps the newer password when one device changed it', async () => {
    const { keyring } = await createKeyring('old', at('2026-01-01T00:00:00Z'))
    const changed = await changePassword(keyring, { password: 'old' }, 'new', at('2026-02-01T00:00:00Z'))
    for (const merged of [mergeKeyrings(keyring, changed), mergeKeyrings(changed, keyring)]) {
      await expect(unlock(merged, { password: 'new' })).resolves.toBeDefined()
      await expect(unlock(merged, { password: 'old' })).rejects.toMatchObject({ code: 'wrong-secret' })
    }
  })

  it('gives the same answer whichever side it starts from', async () => {
    const { keyring } = await createKeyring('pw', at('2026-01-01T00:00:00Z'))
    const a = (await rotateKey(keyring, { password: 'pw' }, 'a', at('2026-02-01T00:00:00Z'))).keyring
    const b = await changePassword(keyring, { password: 'pw' }, 'b', at('2026-03-01T00:00:00Z'))
    expect(mergeKeyrings(a, b)).toEqual(mergeKeyrings(b, a))
  })

  it('a rotation on one device and a password change on another: the recovery key repairs it', async () => {
    const { keyring } = await createKeyring('pw', at('2026-01-01T00:00:00Z'))
    const rotated = await rotateKey(keyring, { password: 'pw' }, 'a', at('2026-02-01T00:00:00Z'))
    const changed = await changePassword(keyring, { password: 'pw' }, 'b', at('2026-03-01T00:00:00Z'))
    const merged = mergeKeyrings(rotated.keyring, changed)
    expect(merged.current).toBe(rotated.keyring.current)

    // The rotating device's password opens the current key; the older key went to the other password.
    const withA = await unlock(merged, { password: 'a' })
    expect(withA.missing).toEqual([keyring.current])
    await expect(unlock(merged, { password: 'b' })).rejects.toMatchObject({ code: 'wrong-secret' })

    // The rotation's recovery key opens everything, and a password change with it re-wraps everything.
    const repaired = await changePassword(merged, { recoveryKey: rotated.recoveryKey }, 'c', FAST)
    expect((await unlock(repaired, { password: 'c' })).missing).toEqual([])
  })

  it('takes the union of keys', async () => {
    const { keyring } = await createKeyring('pw', FAST)
    const rotated = (await rotateKey(keyring, { password: 'pw' }, 'pw', FAST)).keyring
    expect(mergeKeyrings(keyring, rotated).keys.map((k) => k.id)).toEqual(rotated.keys.map((k) => k.id))
  })
})

describe('reading a keyring', () => {
  async function sample(): Promise<Keyring> {
    return (await createKeyring('pw', FAST)).keyring
  }

  const read = (k: unknown) => () => parseKeyring(JSON.stringify(k))

  it('keeps wrap types it does not know, through every rewrite', async () => {
    const keyring = await sample()
    const foreign: ForeignWrap = { type: 'mlkem768x25519', created: '2030-01-01T00:00:00Z', ct: 'AAAA' }
    keyring.keys[0].wraps.push(foreign)
    const reread = parseKeyring(serializeKeyring(keyring))
    expect(reread.keys[0].wraps).toContainEqual(foreign)
    const changed = await changePassword(reread, { password: 'pw' }, 'new', FAST)
    expect(changed.keys[0].wraps).toContainEqual(foreign)
    expect(mergeKeyrings(changed, reread).keys[0].wraps).toContainEqual(foreign)
  })

  it('says so when a newer Slate wrote it', async () => {
    const keyring = await sample()
    expect(read({ ...keyring, version: 2 })).toThrow(expect.objectContaining({ code: 'newer-format' }))
    const wraps = keyring.keys[0].wraps.map((w) =>
      w.type === 'password' ? { ...w, kdf: { ...(w.kdf as object), alg: 'argon3' } } : w,
    )
    expect(read({ ...keyring, keys: [{ ...keyring.keys[0], wraps }] })).toThrow(
      expect.objectContaining({ code: 'newer-format' }),
    )
  })

  it('refuses a damaged one', async () => {
    const keyring = await sample()
    const key = keyring.keys[0]
    const withWrap = (patch: object) => ({
      ...keyring,
      keys: [{ ...key, wraps: key.wraps.map((w) => (w.type === 'password' ? { ...w, ...patch } : w)) }],
    })
    const bad = [
      'not json',
      { ...keyring, format: 'something-else' },
      { ...keyring, current: 'ffffffff' },
      { ...keyring, keys: [] },
      { ...keyring, keys: [key, key] },
      { ...keyring, keys: [{ ...key, id: 'XYZ' }], current: 'XYZ' },
      withWrap({ nonce: 'not base64!' }),
      withWrap({ wrapped: 'AAAA' }),
      withWrap({ kdf: { alg: 'argon2id', v: 19, m: 1 << 22, t: 3, p: 1, salt: 'AAAAAAAAAAAAAAAAAAAAAA==' } }),
    ]
    for (const k of bad) {
      expect(typeof k === 'string' ? () => parseKeyring(k) : read(k)).toThrow(
        expect.objectContaining({ code: 'format' }),
      )
    }
  })
})
