/**
 * Print a note — to paper, or to a PDF through the print dialog's own "Save as
 * PDF", which every desktop browser and the iOS share sheet already offer.
 *
 * What goes to the page is the note as it reads in Slate: callouts, tables,
 * diagrams, embedded images and ticked tasks, drawn by the same editor that
 * draws them on screen, so a printout can never disagree with the note. It is
 * the reading form of it — rich text with nothing revealed, no caret, the
 * properties left off — on a white page whatever the screen's theme is.
 *
 * Three things stand between "print the editor" and that, and are the reason
 * this is more than `window.print()`:
 *
 *   1. **The editor only draws what is on screen.** A long note's lower half
 *      is placeholder space until scrolled to. So the note is drawn again in a
 *      frame of its own, off screen, made as tall as the note: the editor sees
 *      all of it as visible and draws every line.
 *   2. **Some of it arrives late.** A diagram's renderer loads on demand and an
 *      image decodes when it decodes. Printing the moment the dialog opens
 *      would catch them half-done, so the frame is waited on until they are in.
 *   3. **The page around it is an app.** Sidebars, a note list and a status
 *      bar are not what anybody wants on paper. The finished note is copied
 *      out of the frame into a sheet of its own, and while printing that sheet
 *      is the only thing in the document (see `.print-sheet` in shell.css).
 *
 * The page title is the note's while the dialog is open, because that is what
 * a browser offers as the PDF's file name and prints in the page header.
 */

import { StateEffect } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { livePreview } from '../editor/livePreview'
import { createEditorState } from '../editor/setup'
import { staticFrames } from '../editor/frameWidget'
import { settings } from '../core/settings'
import { getEntry, getRaw, getText } from '../core/vault'
import { titleFromPath } from '../core/util'
import { notify } from './state'

/**
 * The text of a note as it is on screen right now.
 *
 * The editor saves a moment after typing stops, so the vault can be a few
 * keystrokes behind the buffer — and ⌘P straight after typing is exactly when
 * that matters. The pane registers the one it is showing; see EditorPane.
 */
let liveBuffer: (() => { path: string; text: string } | undefined) | undefined

export function registerLiveBuffer(get: typeof liveBuffer): () => void {
  liveBuffer = get
  return () => {
    if (liveBuffer === get) liveBuffer = undefined
  }
}

function textOf(path: string): string | undefined {
  const live = liveBuffer?.()
  if (live && live.path === path) return live.text
  const f = getRaw(path)
  // As it reads: an encrypted note's decrypted text, which is what is on screen.
  return f && f.kind === 'note' && !f.deleted ? (getText(path) ?? '') : undefined
}

/**
 * Roughly a printed page's text width, in CSS pixels. It only steers what is
 * laid out to a width — a diagram choosing to run down rather than across, a
 * table's columns — since the copy reflows to the real page anyway.
 */
const PAGE_WIDTH = 700

/** How long to wait for diagrams and images before printing what there is. */
const SETTLE_MS = 6000

/** True while a note is being prepared — not while the dialog is open. */
let printing = false
/** Clears the last sheet, if its dialog never said it had closed. */
let leftover: (() => void) | undefined

export async function printNote(path: string): Promise<void> {
  if (printing) return
  leftover?.()
  if (getEntry(path)?.encrypted === 'sealed') {
    notify('Unlock the vault to print this encrypted note.', 'error')
    return
  }
  const text = textOf(path)
  if (text === undefined) {
    notify('Open a note to print it.', 'error')
    return
  }
  printing = true
  let frame: HTMLIFrameElement | undefined
  try {
    frame = await openFrame()
    const sheet = await renderSheet(frame, path, text)
    frame.remove()
    frame = undefined
    printSheet(sheet, titleFromPath(path))
  } catch (e) {
    console.warn('[slate] could not print', e)
    notify(`Could not prepare the note for printing: ${(e as Error).message}`, 'error')
    printing = false
  } finally {
    frame?.remove()
  }
}

/* ------------------------------------------------------------------- frame */

/**
 * An off-screen frame dressed like the app — the same stylesheets — in the
 * light theme, since a page is paper whatever the screen is doing.
 */
async function openFrame(): Promise<HTMLIFrameElement> {
  const frame = document.createElement('iframe')
  frame.setAttribute('aria-hidden', 'true')
  frame.tabIndex = -1
  Object.assign(frame.style, {
    position: 'fixed',
    left: '-10000px',
    top: '0',
    width: `${PAGE_WIDTH}px`,
    height: '2000px',
    border: '0',
  })
  document.body.appendChild(frame)
  const doc = frame.contentDocument
  if (!doc) throw new Error('the browser would not open a frame to draw it in')
  doc.open()
  doc.write('<!doctype html><html data-theme="light"><head><meta charset="utf-8"></head><body></body></html>')
  doc.close()

  const loading: Promise<void>[] = []
  for (const el of document.querySelectorAll<HTMLLinkElement | HTMLStyleElement>(
    'link[rel="stylesheet"], style',
  )) {
    const copy = el.cloneNode(true) as HTMLLinkElement | HTMLStyleElement
    if (copy instanceof HTMLLinkElement) {
      copy.href = (el as HTMLLinkElement).href
      loading.push(
        new Promise((done) => {
          copy.onload = () => done()
          copy.onerror = () => done()
        }),
      )
    }
    doc.head.appendChild(copy)
  }
  Object.assign(doc.body.style, { margin: '0', background: '#fff' })
  await Promise.all(loading)
  return frame
}

/** Wait for the frame to lay out and paint. */
function frames(win: Window, n = 2): Promise<void> {
  /*
   * With a time limit: a browser may pause animation frames in a frame that is
   * off screen, and a wait on one that never comes would leave printing stuck
   * until a reload. Layout is forced by reading it anyway; the frames are only
   * a courtesy to anything that draws on one.
   */
  return Promise.race([
    new Promise<void>((done) => {
      const step = () => (--n <= 0 ? done() : win.requestAnimationFrame(step))
      win.requestAnimationFrame(step)
    }),
    wait(100 * n),
  ])
}

/* ------------------------------------------------------------------ render */

async function renderSheet(frame: HTMLIFrameElement, path: string, text: string): Promise<HTMLElement> {
  const doc = frame.contentDocument!
  const win = frame.contentWindow!
  const before = new Set(doc.head.children)

  const holder = doc.createElement('div')
  holder.className = 'print-note'
  doc.body.appendChild(holder)

  /*
   * Anything the editor trips over while drawing, kept rather than only logged.
   * CodeMirror answers an error in one of its parts by switching that part off
   * and carrying on, and for the part that draws rich text that means a page
   * of raw `# headings` beside perfectly good tables — a printout that looks
   * like a different mode rather than like a failure. Caught here, it is said.
   */
  const errors: unknown[] = []
  const base = createEditorState({
    doc: withTitle(text, titleFromPath(path)),
    path,
    mode: 'rich',
    fontSize: settings.value.fontSize,
    editable: false,
    onChange: () => {},
  })
  const view = new EditorView({
    root: doc,
    parent: holder,
    state: base.update({
      effects: StateEffect.appendConfig.of([
        EditorView.exceptionSink.of((e) => errors.push(e)),
        staticFrames.of(true),
      ]),
    }).state,
  })

  try {
    await settle(frame, view)
    if (errors.length || !view.plugin(livePreview)) {
      for (const e of errors) console.error('[slate] while drawing the note for printing:', e)
      const first = errors[0]
      const why = first instanceof Error ? first.message : first ? String(first) : 'rich text did not start'
      throw new Error(`the rich-text view failed (${why}). The details are in the browser console`)
    }
    // The editor's own styles, which it put in the frame's head when it was
    // made. The app's stylesheets are already in the document; these may not
    // be, if no editor has been opened in this session.
    const editorStyles = [...doc.head.children].filter((el) => !before.has(el) && el.tagName === 'STYLE')
    const sheet = document.createElement('div')
    sheet.className = 'print-sheet'
    sheet.setAttribute('aria-hidden', 'true')
    lightTheme(sheet, win)
    for (const s of editorStyles) sheet.appendChild(document.importNode(s, true))
    sheet.appendChild(snapshot(holder))
    return sheet
  } finally {
    view.destroy()
  }
}

/**
 * The note with its title as a first heading, unless it already opens with one.
 *
 * Slate shows a note's title in the header above it rather than in the text,
 * so a note that begins with its first paragraph would otherwise print with
 * no name at all. One that begins `# Something` has named itself already.
 *
 * Added to the text being printed — never to the note — so the editor draws it
 * as it draws any heading: the same type, the same margin as the lines below.
 * It goes after the properties, which rich text leaves off the page, so the
 * block they are in still opens the document and is still recognised as one.
 */
export function withTitle(text: string, title: string): string {
  const props = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/.exec(text)?.[0] ?? ''
  const body = text.slice(props.length)
  const first = body.split('\n').find((l) => l.trim())
  if (first && /^\s{0,3}#{1,6}\s/.test(first)) return text
  return `${props}# ${title}\n\n${body.replace(/^\s*\n/, '')}`
}

/**
 * Grow the frame until the whole note is drawn, then wait for what loads late.
 *
 * Finished when the editor's drawn range is the whole document, no diagram is
 * still waiting for its renderer, every image has loaded, and the height has
 * stopped moving — or when `SETTLE_MS` runs out, in which case what there is
 * gets printed rather than nothing.
 */
async function settle(frame: HTMLIFrameElement, view: EditorView): Promise<void> {
  const doc = frame.contentDocument!
  const win = frame.contentWindow!
  const until = Date.now() + SETTLE_MS
  let lastHeight = -1
  while (Date.now() < until) {
    await frames(win)
    const height = Math.ceil(doc.body.scrollHeight)
    if (height + 400 > frame.offsetHeight) {
      frame.style.height = `${height + 2000}px`
      view.requestMeasure()
      lastHeight = -1
      continue
    }
    const whole = view.viewport.from === 0 && view.viewport.to === view.state.doc.length
    const diagrams = !doc.querySelector('.cm-fence-loading')
    const images = [...doc.images].every((img) => img.complete)
    if (whole && diagrams && images && height === lastHeight) break
    lastHeight = height
    if (!images) await Promise.race([imagesLoaded(doc), wait(300)])
  }
  await doc.fonts?.ready
}

function imagesLoaded(doc: Document): Promise<void> {
  return Promise.all(
    [...doc.images].map((img) =>
      img.complete ? undefined : new Promise<void>((done) => {
        img.addEventListener('load', () => done(), { once: true })
        img.addEventListener('error', () => done(), { once: true })
      }),
    ),
  ).then(() => undefined)
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/**
 * Copy the light theme's colours onto the sheet.
 *
 * The app's colours are custom properties on the root, and the screen's root
 * may be dark. The frame was opened light, so its values are the ones a page
 * wants; set on the sheet they win over the root's for everything inside it,
 * and the screen behind the dialog never changes theme.
 */
function lightTheme(sheet: HTMLElement, win: Window) {
  const cs = win.getComputedStyle(win.document.documentElement)
  for (let i = 0; i < cs.length; i++) {
    const name = cs[i]
    if (name.startsWith('--')) sheet.style.setProperty(name, cs.getPropertyValue(name))
  }
  sheet.style.colorScheme = 'light'
}

/**
 * A copy of the drawn note that no longer needs the editor.
 *
 * Two things a copy of the DOM does not carry, put back by hand: whether a
 * checkbox is ticked (a property, not an attribute), and what a canvas has
 * drawn — the first page of an embedded PDF, for one.
 */
function snapshot(root: HTMLElement): HTMLElement {
  const copy = document.importNode(root, true) as HTMLElement
  const fromInputs = root.querySelectorAll('input')
  copy.querySelectorAll('input').forEach((input, i) => {
    const src = fromInputs[i]
    if (src?.checked) input.setAttribute('checked', '')
    else input.removeAttribute('checked')
  })
  const fromCanvases = root.querySelectorAll('canvas')
  copy.querySelectorAll('canvas').forEach((canvas, i) => {
    const src = fromCanvases[i]
    if (!src) return
    try {
      const img = document.createElement('img')
      img.src = src.toDataURL('image/png')
      img.className = canvas.className
      img.style.cssText = canvas.style.cssText
      img.style.width = `${src.getBoundingClientRect().width || src.width}px`
      canvas.replaceWith(img)
    } catch {
      /* a canvas we may not read: it prints blank rather than not at all */
    }
  })
  return copy
}

/* ------------------------------------------------------------------- print */

function printSheet(sheet: HTMLElement, title: string) {
  const was = document.title
  let done = false
  const cleanup = () => {
    if (done) return
    done = true
    sheet.remove()
    document.body.classList.remove('printing')
    document.title = was
    if (leftover === cleanup) leftover = undefined
  }
  leftover = cleanup
  document.body.appendChild(sheet)
  document.body.classList.add('printing')
  document.title = title
  addEventListener('afterprint', cleanup, { once: true })
  try {
    window.print()
  } finally {
    // The note is prepared and handed over; another may be asked for now. If
    // this dialog never reports closing, the next print clears its sheet.
    printing = false
  }
  /*
   * Some browsers never send `afterprint`, and in some `print()` returns while
   * the dialog is still open. The sheet is invisible on screen either way, so
   * it is cleared at the next chance the person is back in the app.
   */
  addEventListener('focus', () => setTimeout(cleanup, 1000), { once: true })
}
