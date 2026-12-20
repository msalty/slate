/**
 * Setup links for the server Slate is served from, as the container's admin
 * page shows them in a QR code. What matters most is what they refuse: a
 * link must never point a vault at another server.
 */

import { describe, expect, it } from 'vitest'
import { parseConnectLink, withoutConnectLink } from './connectlink'

const ORIGIN = 'https://notes.example.com'
const parse = (search: string) => parseConnectLink(search, ORIGIN)

describe('a connect link', () => {
  it('fills in the address on this server, the user and the vault folder', () => {
    expect(parse('?connect=%2Fdav%2Fmike%2F&user=mike&folder=Work')).toEqual({
      url: 'https://notes.example.com/dav/mike/',
      username: 'mike',
      root: 'Work',
    })
  })

  it('takes an unencoded path, a folder with spaces, and no folder at all', () => {
    expect(parse('?connect=/dav/mike&user=mike')).toEqual({
      url: 'https://notes.example.com/dav/mike/',
      username: 'mike',
      root: '',
    })
    expect(parse('?connect=/dav/mike/&user=mike&folder=Work%20notes')?.root).toBe('Work notes')
  })

  it('is nothing without its parameter', () => {
    expect(parse('')).toBeUndefined()
    expect(parse('?vault=abc&user=mike')).toBeUndefined()
  })

  it('never points anywhere but this server', () => {
    for (const path of [
      'https://evil.example/dav/mike/',
      '//evil.example/dav/mike/',
      '/\\evil.example/dav/mike/',
      'dav/mike/',
      'javascript:alert(1)',
    ]) {
      expect(parse(`?connect=${encodeURIComponent(path)}&user=mike`), path).toBeUndefined()
    }
  })

  it('refuses a missing or odd user, and a folder that climbs out', () => {
    expect(parse('?connect=/dav/mike/')).toBeUndefined()
    expect(parse('?connect=/dav/mike/&user=%20')).toBeUndefined()
    expect(parse('?connect=/dav/mike/&user=mi%0Ake')).toBeUndefined()
    expect(parse(`?connect=/dav/mike/&user=${'m'.repeat(65)}`)).toBeUndefined()
    expect(parse('?connect=/dav/mike/&user=mike&folder=..%2Fbob')).toBeUndefined()
  })

  it('carries no password, whatever the link says', () => {
    const link = parse('?connect=/dav/mike/&user=mike&password=secret')
    expect(link).toBeDefined()
    expect(JSON.stringify(link)).not.toContain('secret')
  })

  it('is cleared from the address once read, leaving the rest', () => {
    expect(withoutConnectLink('?vault=abc&connect=/dav/mike/&user=mike&folder=Work')).toBe('?vault=abc')
    expect(withoutConnectLink('?connect=/dav/mike/&user=mike')).toBe('')
  })
})
