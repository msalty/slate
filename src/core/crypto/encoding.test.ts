import { describe, expect, it } from 'vitest'
import { fromBase32, fromBase64, fromHex, fromUtf8, toBase32, toBase64, toHex, utf8 } from './encoding'
import { pad, unpad } from './padding'
import { formatRecoveryKey, generateRecoveryKey, parseRecoveryKey } from './recovery'
import { EncryptionError } from './errors'

describe('base64', () => {
  it('round-trips every byte value, at every length mod 3', () => {
    const all = Uint8Array.from({ length: 256 }, (_, i) => i)
    for (const n of [0, 1, 2, 3, 255, 256]) {
      const bytes = all.subarray(0, n)
      expect(fromBase64(toBase64(bytes))).toEqual(bytes)
    }
  })

  it('handles more than one chunk', () => {
    const big = Uint8Array.from({ length: 100_000 }, (_, i) => i * 7)
    expect(fromBase64(toBase64(big))).toEqual(big)
  })

  it('refuses anything not strictly base64', () => {
    for (const bad of ['QQ', 'QQ=', 'Q===', 'QU JD', 'QUJD\n', 'QUJ-', 'QUJ_']) {
      expect(fromBase64(bad)).toBeUndefined()
    }
  })
})

describe('utf8', () => {
  it('keeps a leading byte-order mark', () => {
    expect(fromUtf8(utf8('﻿hi'))).toBe('﻿hi')
  })

  it('refuses invalid UTF-8', () => {
    expect(fromUtf8(Uint8Array.of(0xff, 0xfe))).toBeUndefined()
  })
})

describe('hex', () => {
  it('round-trips and refuses odd lengths', () => {
    expect(toHex(Uint8Array.of(0, 15, 255))).toBe('000fff')
    expect(fromHex('000fff')).toEqual(Uint8Array.of(0, 15, 255))
    expect(fromHex('abc')).toBeUndefined()
  })
})

describe('Crockford base32', () => {
  it('matches a hand-worked value', () => {
    // 0xFF 0x00 = 11111 11100 00000 0(0000)
    expect(toBase32(Uint8Array.of(0xff, 0x00))).toBe('ZW00')
    expect(fromBase32('ZW00')).toEqual(Uint8Array.of(0xff, 0x00))
  })

  it('refuses non-zero padding bits and letters outside the alphabet', () => {
    expect(fromBase32('ZW01')).toBeUndefined()
    expect(fromBase32('ZWU0')).toBeUndefined()
  })
})

describe('padding', () => {
  it('always adds at least the marker, to a whole block', () => {
    expect(pad(new Uint8Array(0), 32)).toHaveLength(32)
    expect(pad(new Uint8Array(31), 32)).toHaveLength(32)
    expect(pad(new Uint8Array(32), 32)).toHaveLength(64)
  })

  it('round-trips, including data that ends in zeros', () => {
    const data = Uint8Array.of(1, 0x80, 0, 0)
    expect(unpad(pad(data, 32))).toEqual(data)
  })

  it('refuses padding without its marker', () => {
    expect(unpad(new Uint8Array(32))).toBeUndefined()
    expect(unpad(Uint8Array.of(1, 2, 3))).toBeUndefined()
  })
})

describe('recovery key', () => {
  it('is 14 groups of 4, and parses back to the same bytes', async () => {
    const { bytes, text } = await generateRecoveryKey()
    expect(text).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){13}$/)
    expect(await parseRecoveryKey(text)).toEqual(bytes)
  })

  it('forgives case, spacing, and letters that look like digits', async () => {
    const bytes = new Uint8Array(32)
    const text = await formatRecoveryKey(bytes)
    expect(text.startsWith('0000-0000')).toBe(true)
    const sloppy = text.toLowerCase().replace(/-/g, ' ').replace(/0/g, 'o')
    expect(await parseRecoveryKey(sloppy)).toEqual(bytes)
  })

  it('catches a typo before anything is decrypted', async () => {
    const { text } = await generateRecoveryKey()
    for (const at of [0, 20, 40, 60]) {
      if (text[at] === '-') continue
      const typo = text.slice(0, at) + (text[at] === 'A' ? 'B' : 'A') + text.slice(at + 1)
      await expect(parseRecoveryKey(typo)).rejects.toMatchObject({ code: 'checksum' })
    }
  })

  it('says when the length is wrong', async () => {
    const err = await parseRecoveryKey('ABCD-EFGH').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(EncryptionError)
    expect((err as EncryptionError).code).toBe('format')
  })
})
