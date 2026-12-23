/**
 * Embedded pages: an `<iframe>` pasted into a note, read down to what is safe
 * to draw.
 *
 * The note keeps the snippet exactly as the site handed it over, because that
 * is what Obsidian and every other renderer reads. Slate never puts that markup
 * on the page. It takes an address, a size and a title out of it and builds a
 * frame of its own (see editor/frameWidget.ts), so a handler, a style or a
 * `srcdoc` written into a shared note has nowhere to go.
 */

export interface FrameSpec {
  /** Where the frame points: always https, never this app's own origin. */
  src: string
  /** Host, with a port if there is one: what the person is asked about. */
  host: string
  /** The site's name, when it is one of the ones Slate knows. */
  site?: string
  title: string
  /** CSS width: `560px`, `100%`. */
  width: string
  /** Fixed height in px, or undefined when the shape comes from `ratio`. */
  height?: number
  /** Width over height. */
  ratio?: number
  fullscreen: boolean
  /** The page to open in a tab, which is often not the one that embeds. */
  link: string
}

export interface FrameMatch {
  /** Offsets into the scanned text. Whole lines. */
  from: number
  to: number
  spec: FrameSpec
}

/**
 * Sites whose embeds load without asking, by host *and* path. The path matters:
 * www.google.com also serves redirects to anywhere, and only its map embeds are
 * what somebody means by a Google Maps frame.
 */
const KNOWN: Array<{ name: string; hosts: string[]; path: RegExp }> = [
  {
    name: 'YouTube',
    hosts: ['www.youtube.com', 'youtube.com', 'www.youtube-nocookie.com', 'youtube-nocookie.com'],
    path: /^\/embed\//,
  },
  { name: 'Vimeo', hosts: ['player.vimeo.com'], path: /^\/video\// },
  {
    name: 'Google Maps',
    hosts: ['www.google.com', 'google.com', 'maps.google.com'],
    path: /^\/maps\/(?:embed|d\/(?:u\/\d+\/)?embed)(?:\/|$)/,
  },
  { name: 'OpenStreetMap', hosts: ['www.openstreetmap.org'], path: /^\/export\/embed\.html$/ },
  { name: 'Spotify', hosts: ['open.spotify.com'], path: /^\/embed\// },
]

/** Titles that name the player rather than what is in it. */
const GENERIC_TITLE = /^(?:youtube|vimeo|spotify)(?: video)? (?:player|embed)\b/i

/*
 * An iframe with a line to itself, plus the wrapping the sites' own share
 * dialogs put round it: Vimeo's sizing <div> and player script, OpenStreetMap's
 * "View Larger Map" line. Anything else on the line is something the person
 * wrote, and hiding that behind a player would be losing it.
 */
const ATTRS = `(?:"[^"]*"|'[^']*'|[^'">])*`
const FRAME = new RegExp(
  `^ {0,3}(?:<div\\b${ATTRS}>[ \\t]*)?<iframe\\b${ATTRS}>[^<]*</iframe\\s*>` +
    `[ \\t]*(?:</div>)?[ \\t]*(?:<script\\b${ATTRS}></script>)?` +
    `[ \\t]*(?:<br ?/?>)?[ \\t]*(?:<small>[^\\n]*</small>)?[ \\t]*$`,
  'gim',
)

/** Every frame in a piece of HTML that Slate will draw. */
export function findFrames(html: string): FrameMatch[] {
  const out: FrameMatch[] = []
  if (!/<iframe/i.test(html)) return out
  for (const m of html.matchAll(FRAME)) {
    const spec = readFrame(m[0])
    if (spec) out.push({ from: m.index, to: m.index + m[0].length, spec })
  }
  return out
}

/** The text is one embed and nothing else: what a share dialog's copy gives. */
export function isFrameSnippet(text: string): boolean {
  const t = text.trim()
  const [only] = findFrames(t)
  return !!only && only.from === 0 && only.to === t.length
}

function readFrame(html: string): FrameSpec | undefined {
  // A document made this way is inert: nothing in it loads or runs.
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const el = doc.querySelector('iframe')
  if (!el) return undefined
  const url = frameUrl(el.getAttribute('src') ?? '')
  if (!url) return undefined

  const site = KNOWN.find((k) => k.hosts.includes(url.host) && k.path.test(url.pathname))?.name
  const title = (el.getAttribute('title') ?? '').trim()

  const w = length(el.getAttribute('width') || el.style.width)
  const h = length(el.getAttribute('height') || el.style.height)
  // The "responsive" snippet: a div whose padding holds the shape open.
  const pad = /padding(?:-(?:top|bottom))?:\s*(?:0 0 )?([\d.]+)%/i.exec(
    el.closest('div')?.getAttribute('style') ?? '',
  )
  const px = (l: typeof w, max: number) =>
    l?.unit === 'px' ? Math.min(max, Math.max(40, l.n)) : undefined
  const wide = px(w, 4000)
  const tall = px(h, 2000)
  const padded = pad ? Number(pad[1]) : 0

  let height: number | undefined
  let ratio: number | undefined
  if (tall && wide) ratio = wide / tall
  else if (tall) height = tall
  else ratio = padded >= 5 && padded <= 400 ? 100 / padded : 16 / 9

  return {
    src: url.href,
    host: url.host,
    site,
    title: title && !GENERIC_TITLE.test(title) ? title : (site ?? url.host),
    width: wide ? `${wide}px` : w?.unit === '%' ? `${Math.min(100, Math.max(10, w.n))}%` : '100%',
    height,
    ratio,
    fullscreen:
      el.hasAttribute('allowfullscreen') || /\bfullscreen\b/i.test(el.getAttribute('allow') ?? ''),
    link: pageFor(url, site),
  }
}

/**
 * The address, if it is one a frame may have.
 *
 * https alone: no `javascript:` or `data:`, and plain http is refused by the
 * browser inside an https page anyway. Never this app's own origin: a page
 * framed from here would share its storage, which is the notes and the server
 * password.
 */
function frameUrl(raw: string): URL | undefined {
  const s = raw.trim()
  if (!/^(?:https:)?\/\//i.test(s)) return undefined
  try {
    const url = new URL(s, 'https://slate.invalid')
    if (url.protocol !== 'https:' || url.username || url.password) return undefined
    if (typeof location !== 'undefined' && url.origin === location.origin) return undefined
    return url
  } catch {
    return undefined
  }
}

function length(raw: string | null): { n: number; unit: 'px' | '%' } | undefined {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(px|%)?\s*$/i.exec(raw ?? '')
  if (!m || !Number(m[1])) return undefined
  return { n: Number(m[1]), unit: m[2] === '%' ? '%' : 'px' }
}

/**
 * The ordinary page behind an embed. An embed address opened in a tab of its
 * own is often an error — Google Maps answers one with "must be used in an
 * iframe" — so the known sites are taken back to the page a person would visit.
 */
function pageFor(url: URL, site: string | undefined): string {
  const seg = url.pathname.split('/').filter(Boolean)
  const q = url.searchParams
  switch (site) {
    case 'YouTube': {
      const list = q.get('list')
      if (seg[1] === 'videoseries' && list)
        return `https://www.youtube.com/playlist?list=${encodeURIComponent(list)}`
      if (!seg[1]) break
      const start = q.get('start')
      return `https://www.youtube.com/watch?v=${seg[1]}${start ? `&t=${encodeURIComponent(start)}` : ''}`
    }
    case 'Vimeo': {
      const h = q.get('h')
      if (seg[1]) return `https://vimeo.com/${seg[1]}${h ? `/${encodeURIComponent(h)}` : ''}`
      break
    }
    case 'Spotify':
      return `https://open.spotify.com/${seg.slice(1).join('/')}`
    case 'Google Maps': {
      if (seg[1] === 'd') {
        const mid = q.get('mid')
        if (mid) return `https://www.google.com/maps/d/viewer?mid=${encodeURIComponent(mid)}`
        break
      }
      const pb = q.get('pb') ?? ''
      const name = /!1s0x[^!]*!2s([^!]+)/.exec(pb)?.[1]
      const lng = /!2d(-?[\d.]+)/.exec(pb)?.[1]
      const lat = /!3d(-?[\d.]+)/.exec(pb)?.[1]
      const at = lat && lng ? `@${lat},${lng},15z` : ''
      if (name) return `https://www.google.com/maps/search/${encodeURIComponent(name)}/${at}`
      if (at) return `https://www.google.com/maps/${at}`
      break
    }
    case 'OpenStreetMap': {
      const marker = q.get('marker')?.split(',').map(Number)
      const box = q.get('bbox')?.split(',').map(Number)
      if (marker?.length === 2 && marker.every(Number.isFinite))
        return `https://www.openstreetmap.org/?mlat=${marker[0]}&mlon=${marker[1]}`
      if (box?.length === 4 && box.every(Number.isFinite))
        return `https://www.openstreetmap.org/#map=14/${(box[1] + box[3]) / 2}/${(box[0] + box[2]) / 2}`
      break
    }
  }
  return url.href
}
