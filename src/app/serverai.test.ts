import { beforeEach, describe, expect, it, vi } from 'vitest'

const location = { origin: 'https://notes.example.com', href: 'https://notes.example.com/' }
vi.stubGlobal('location', location)
vi.stubGlobal('navigator', { onLine: true, userAgent: '' })

const act = vi.fn()
let adapter: unknown
vi.mock('../core/sync', async (real) => ({ ...(await real<object>()), currentAdapter: () => adapter }))

import { authHeaders, completionUrl, explainFailure, isConfigured, preflight, readServerAi } from '../core/llm'
import { settings, updateAi, updateWebdav } from '../core/settings'
import { activeAi, askServerAi, serverOffer, useServerAi } from './serverai'

const relay = {
  name: 'Home', mode: 'relay', provider: 'gemini', path: '/account/ai/gemini',
  textModel: 'small', visionModel: '', contextTokens: 8000,
}
const direct = {
  name: 'Paid', mode: 'direct', provider: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-theirs',
  textModel: 'small', visionModel: 'seer', contextTokens: 8000,
}
const start = JSON.stringify(settings.value)

beforeEach(() => {
  settings.value = JSON.parse(start)
  settings.value = { ...settings.value, backend: 'webdav' }
  updateWebdav({ url: `${location.origin}/dav/alice/`, username: 'alice', password: 'pässword', root: '' })
  serverOffer.value = undefined
  adapter = { act }
  act.mockReset()
})
const offers = (ai: unknown) => act.mockResolvedValue({ ok: true, ai })

describe('reading an offer', () => {
  it('refuses what it does not understand', () => {
    expect(readServerAi(relay)?.name).toBe('Home')
    expect(readServerAi(null)).toBeUndefined()
    for (const change of [
      { provider: 'toString' }, { mode: 'other' }, { path: 'https://evil.example/' }, { path: '//evil.example' },
      { path: '/account/ai/../../dav' },
    ])
      expect(readServerAi({ ...relay, ...change })).toBeUndefined()
    expect(readServerAi({ ...direct, baseUrl: '' })).toBeUndefined()
  })
})

describe('AI from the server', () => {
  it('changes nothing until it is used', async () => {
    updateAi({ provider: 'openai', baseUrl: 'https://mine.example/v1', apiKey: 'sk-mine', textModel: 'mine' })
    const before = settings.value.ai
    offers(relay)
    await askServerAi()
    expect(serverOffer.value?.name).toBe('Home')
    expect(settings.value.ai).toEqual(before)
    expect(activeAi.value).toBe(settings.value.ai)
  })

  it('sends a relay the vault’s sign-in, and never a key', () => {
    updateAi({ apiKey: 'sk-mine', sendDecrypted: true })
    useServerAi(readServerAi(relay)!)
    const ai = activeAi.value
    expect(settings.value.ai.sendDecrypted).toBe(false)
    expect(completionUrl(ai, { stream: true })).toBe(
      `${location.origin}/account/ai/gemini/models/small:streamGenerateContent?alt=sse`,
    )
    expect(authHeaders(ai)).toEqual({
      Authorization: `Basic ${btoa(unescape(encodeURIComponent('alice:pässword')))}`,
      'X-Slate-Action': '1',
    })
    expect(JSON.stringify(ai)).not.toContain('sk-mine')
    expect(isConfigured(ai, 'text')).toBe(true)
    expect(isConfigured(ai, 'vision')).toBe(false)
    expect(preflight(ai, location.origin).ok).toBe(true)
    expect(explainFailure(ai, location.origin, 502, 'Home refused this server’s key.')).toBe('Home refused this server’s key.')
    expect(explainFailure(ai, location.origin, 401)).toContain('password')
  })

  it('has no relay on another origin, or without the vault’s server', () => {
    useServerAi(readServerAi(relay)!)
    updateWebdav({ url: 'https://elsewhere.example/dav/alice/' })
    expect(activeAi.value.provider).toBe('none')
    expect(isConfigured(activeAi.value)).toBe(false)
    updateWebdav({ url: `${location.origin}/dav/alice/` })
    settings.value = { ...settings.value, backend: 'none' }
    expect(isConfigured(activeAi.value)).toBe(false)
  })

  it('goes straight to the provider with a direct one, which never sees the vault’s password', () => {
    updateAi({ apiKey: 'sk-mine' })
    useServerAi(readServerAi(direct)!)
    expect(authHeaders(activeAi.value)).toEqual({ Authorization: 'Bearer sk-theirs' })
    // Somebody's own key for another service is never sent in its place.
    useServerAi(readServerAi({ ...direct, apiKey: '' })!)
    expect(isConfigured(activeAi.value)).toBe(false)
    updateAi({ serverKey: 'sk-own' })
    expect(authHeaders(activeAi.value)).toEqual({ Authorization: 'Bearer sk-own' })
  })

  it('follows the server, and takes back consent and key when it is somebody else’s', async () => {
    useServerAi(readServerAi({ ...direct, apiKey: '' })!)
    updateAi({ serverKey: 'sk-own', sendDecrypted: true })
    offers({ ...direct, apiKey: '', textModel: 'newer' })
    await askServerAi()
    expect(activeAi.value.textModel).toBe('newer')
    expect(settings.value.ai).toMatchObject({ serverKey: 'sk-own', sendDecrypted: true })
    offers({ ...direct, apiKey: '', baseUrl: 'https://other.example/v1' })
    await askServerAi()
    expect(settings.value.ai).toMatchObject({ serverKey: '', sendDecrypted: false })
    offers(null)
    await askServerAi()
    expect(settings.value.ai.server).toBeUndefined()
    expect(isConfigured(activeAi.value)).toBe(false)
  })

  it('keeps what it has when the server cannot be asked', async () => {
    useServerAi(readServerAi(direct)!)
    act.mockRejectedValue(new Error('offline'))
    await askServerAi()
    expect(isConfigured(activeAi.value)).toBe(true)
  })

  it('asks only a Slate container it was opened from', async () => {
    for (const url of ['https://elsewhere.example/dav/alice/', `${location.origin}/webdav/alice/`]) {
      updateWebdav({ url })
      await askServerAi()
    }
    expect(act).not.toHaveBeenCalled()
  })
})
