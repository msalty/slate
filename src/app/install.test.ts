/**
 * Who is asked to install, and how.
 *
 * The user agents are real ones, copied from the browsers named. Chromium
 * browsers never take the manual path: they install through
 * `beforeinstallprompt`, which only a browser can fire.
 */

import { describe, expect, it } from 'vitest'
import { emptyAppNote, manualWay, snoozed, SNOOZE_MS, type Browser } from './install'

const UA = {
  iphoneSafari:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  iphoneChrome:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1',
  iphoneInApp:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/490.0.0.0]',
  // iPadOS asks for the desktop site by default and says it is a Mac.
  ipadSafari:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
  macSafari18:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
  macSafari16:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Safari/605.1.15',
  macChrome:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  macFirefox: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.7; rv:133.0) Gecko/20100101 Firefox/133.0',
  androidChrome:
    'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  windowsEdge:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
}

function b(userAgent: string, more: Partial<Browser> = {}): Browser {
  return { userAgent, maxTouchPoints: 0, standalone: false, secure: true, serviceWorker: true, ...more }
}

describe('manualWay', () => {
  it('sends iPhone browsers to Add to Home Screen', () => {
    expect(manualWay(b(UA.iphoneSafari, { maxTouchPoints: 5 }))).toBe('ios')
    expect(manualWay(b(UA.iphoneChrome, { maxTouchPoints: 5 }))).toBe('ios')
  })

  it('tells an iPad from a Mac by its touch screen', () => {
    expect(manualWay(b(UA.ipadSafari, { maxTouchPoints: 5 }))).toBe('ios')
    expect(manualWay(b(UA.macSafari18))).toBe('mac')
  })

  it('leaves out an in-app browser, which has no share menu of its own', () => {
    expect(manualWay(b(UA.iphoneInApp, { maxTouchPoints: 5 }))).toBeUndefined()
  })

  it('offers the Dock only from Safari 17 on', () => {
    expect(manualWay(b(UA.macSafari16))).toBeUndefined()
  })

  it('leaves Chromium to its install event, and Firefox out', () => {
    for (const ua of [UA.macChrome, UA.androidChrome, UA.windowsEdge, UA.macFirefox]) {
      expect(manualWay(b(ua))).toBeUndefined()
    }
  })

  it('asks nothing of an installed app, a plain-HTTP page or a browser without workers', () => {
    expect(manualWay(b(UA.iphoneSafari, { maxTouchPoints: 5, standalone: true }))).toBeUndefined()
    expect(manualWay(b(UA.iphoneSafari, { maxTouchPoints: 5, secure: false }))).toBeUndefined()
    expect(manualWay(b(UA.macSafari18, { serviceWorker: false }))).toBeUndefined()
  })
})

describe('snoozed', () => {
  const now = 1_800_000_000_000
  it('holds for a month after Not now, then lets go', () => {
    expect(snoozed(now, 0)).toBe(false)
    expect(snoozed(now, now - 1000)).toBe(true)
    expect(snoozed(now, now - SNOOZE_MS + 1000)).toBe(true)
    expect(snoozed(now, now - SNOOZE_MS)).toBe(false)
  })
})

describe('emptyAppNote', () => {
  it('says nothing for a Chromium install, which shares the browser’s storage', () => {
    expect(emptyAppNote('prompt', false, 40)).toBeUndefined()
  })
  it('points a syncing vault at the same server', () => {
    expect(emptyAppNote('ios', true, 40)).toMatch(/same sync server/)
    expect(emptyAppNote('mac', true, 0)).toMatch(/same sync server/)
  })
  it('warns before notes kept only in this tab are left behind', () => {
    expect(emptyAppNote('ios', false, 3)).toMatch(/set up sync first/)
  })
  it('has nothing to say about an empty vault with no sync', () => {
    expect(emptyAppNote('ios', false, 0)).toBeUndefined()
  })
})
