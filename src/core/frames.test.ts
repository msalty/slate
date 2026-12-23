// @vitest-environment jsdom
/** Embedded pages: what is read out of a pasted iframe, and what is refused. */

import { describe, expect, it } from 'vitest'
import { findFrames, isFrameSnippet } from './frames'
import { excerptOf } from './markdown'

const YOUTUBE =
  '<iframe width="560" height="315" src="https://www.youtube.com/embed/G1toYWm_vOA?si=abc" title="YouTube video player" frameborder="0" allow="accelerometer; autoplay" referrerpolicy="strict-origin-when-cross-origin" allowfullscreen></iframe>'
const MAPS =
  '<iframe src="https://www.google.com/maps/embed?pb=!1m18!1m12!1m3!1d2624.9!2d2.29!3d48.85!2m3!1f0!2f0!3f0!3m2!1i1024!2i768!4f13.1!3m3!1m2!1s0x47e66e2964e34e2d%3A0x8ddca9ee380ef7e0!2sEiffel%20Tower!5e0!3m2!1sen!2sfr" width="600" height="450" style="border:0;" allowfullscreen="" loading="lazy"></iframe>'
const VIMEO =
  '<div style="padding:75% 0 0 0;position:relative;"><iframe src="https://player.vimeo.com/video/76979871?h=8272103f6e&amp;badge=0" frameborder="0" allow="autoplay; fullscreen" style="position:absolute;top:0;left:0;width:100%;height:100%;" title="The New Vimeo Player"></iframe></div><script src="https://player.vimeo.com/api/player.js"></script>'
const OSM =
  '<iframe width="425" height="350" src="https://www.openstreetmap.org/export/embed.html?bbox=2.0%2C48.0%2C3.0%2C49.0&amp;layer=mapnik" style="border: 1px solid black"></iframe><br/><small><a href="https://www.openstreetmap.org/#map=12/48/2">View Larger Map</a></small>'
const SPOTIFY =
  '<iframe style="border-radius:12px" src="https://open.spotify.com/embed/track/abc?utm_source=generator" width="100%" height="352" frameBorder="0" allowfullscreen=""></iframe>'

const one = (html: string) => {
  const found = findFrames(html)
  expect(found).toHaveLength(1)
  return found[0].spec
}
const framed = (src: string) => findFrames(`<iframe src="${src}"></iframe>`)

describe('what the sites hand out', () => {
  it.each([YOUTUBE, MAPS, VIMEO, OSM, SPOTIFY])('takes the whole snippet: %.60s', (html) => {
    expect(isFrameSnippet(`${html}\n`)).toBe(true)
  })

  it('reads a YouTube embed', () => {
    expect(one(YOUTUBE)).toMatchObject({
      src: 'https://www.youtube.com/embed/G1toYWm_vOA?si=abc',
      site: 'YouTube',
      title: 'YouTube',
      width: '560px',
      height: undefined,
      ratio: 560 / 315,
      fullscreen: true,
      link: 'https://www.youtube.com/watch?v=G1toYWm_vOA',
    })
  })

  it('links a map to the place, since the embed address will not open', () => {
    expect(one(MAPS)).toMatchObject({
      site: 'Google Maps',
      link: 'https://www.google.com/maps/search/Eiffel%20Tower/@48.85,2.29,15z',
    })
  })

  it('takes its shape from the wrapper Vimeo sizes with, and decodes the address', () => {
    expect(one(VIMEO)).toMatchObject({
      src: 'https://player.vimeo.com/video/76979871?h=8272103f6e&badge=0',
      title: 'The New Vimeo Player',
      width: '100%',
      ratio: 100 / 75,
      fullscreen: true,
      link: 'https://vimeo.com/76979871/8272103f6e',
    })
  })

  it('reads OpenStreetMap and Spotify', () => {
    expect(one(OSM).link).toBe('https://www.openstreetmap.org/#map=14/48.5/2.5')
    expect(one(SPOTIFY)).toMatchObject({
      width: '100%',
      height: 352,
      ratio: undefined,
      link: 'https://open.spotify.com/track/abc',
    })
  })

  it('reads one written over several lines', () => {
    expect(one('<iframe\n  src="https://a.example/x"\n  width="300"\n></iframe>').host).toBe('a.example')
  })
})

describe('which sites are known', () => {
  it('goes by the path as well as the host', () => {
    expect(framed('https://www.google.com/url?q=https://evil.example')[0].spec.site).toBeUndefined()
    expect(framed('https://www.youtube.com/redirect?q=x')[0].spec.site).toBeUndefined()
    expect(framed('https://www.google.com/maps/embedded-evil')[0].spec.site).toBeUndefined()
  })

  it('is not taken in by a host that looks like one', () => {
    expect(framed('https://www.youtube.com.evil.example/embed/x')[0].spec.site).toBeUndefined()
    expect(framed('https://www.youtube.com:8443/embed/x')[0].spec.site).toBeUndefined()
  })
})

describe('what is refused', () => {
  it.each([
    'javascript:alert(1)',
    'java\nscript:alert(1)',
    'data:text/html,hi',
    'blob:https://a.example/1',
    'http://a.example/',
    'page.html',
    '/dav/me/page.html',
    'https://user:pass@a.example/',
    '',
  ])('%s', (src) => {
    expect(framed(src)).toEqual([])
  })

  it('this app’s own origin', () => {
    const was = window.location.href
    const dom = (globalThis as unknown as { jsdom?: { reconfigure(o: { url: string }): void } }).jsdom
    dom!.reconfigure({ url: 'https://notes.example/slate/' })
    try {
      expect(framed('https://notes.example/slate/')).toEqual([])
      expect(framed('//notes.example/dav/x.html')).toEqual([])
      expect(framed('https://other.example/')).toHaveLength(1)
    } finally {
      dom!.reconfigure({ url: was })
    }
  })

  it('a frame with no address, whatever else it carries', () => {
    expect(findFrames('<iframe srcdoc="<script>alert(1)</script>"></iframe>')).toEqual([])
  })

  it('one that shares its line with writing, which would be hidden', () => {
    expect(findFrames(`Watch this: ${YOUTUBE}`)).toEqual([])
    expect(findFrames(`${YOUTUBE} and then`)).toEqual([])
    expect(isFrameSnippet(`${YOUTUBE}\nSome words`)).toBe(false)
  })

  it('one that is never closed', () => {
    expect(findFrames('<iframe src="https://a.example/">\nwords')).toEqual([])
  })
})

it('an embed is not the first words of a note', () => {
  expect(excerptOf(`# T\n\n${YOUTUBE}\n\nThe talk`)).toBe('The talk')
})
