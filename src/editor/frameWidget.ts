/**
 * The widget that shows an embedded page — a video, a map — where its
 * `<iframe>` is written.
 *
 * What may be framed, and what is read out of the snippet, is decided in
 * core/frames.ts. This decides *when*: a site Slate knows loads by itself, any
 * other asks first, because a note can arrive from somebody else's hands and a
 * frame contacts its site the moment it is drawn.
 */

import { Facet } from '@codemirror/state'
import { type EditorView, WidgetType } from '@codemirror/view'
import { effect, signal } from '@preact/signals'
import type { FrameSpec } from '../core/frames'
import { settings } from '../core/settings'

/** Set where a live page is no use, which is paper: draw the link instead. */
export const staticFrames = Facet.define<boolean, boolean>({ combine: (v) => v.some(Boolean) })

/**
 * Pages let through with "Load", for as long as the app is open. Without it a
 * frame would ask again each time it was scrolled out of the drawn range.
 */
const letThrough = signal<ReadonlySet<string>>(new Set())

/**
 * What the page may do. It keeps its own origin, without which few players
 * work, and it is never ours (core/frames.ts refuses that). What is left out is
 * the point: it cannot navigate the app away from under the note.
 */
const SANDBOX = [
  'allow-scripts',
  'allow-same-origin',
  'allow-popups',
  'allow-popups-to-escape-sandbox',
  'allow-forms',
  'allow-presentation',
].join(' ')

type Shown = 'link' | 'offline' | 'ask' | 'frame'

const undo = new WeakMap<HTMLElement, () => void>()

export class FrameWidget extends WidgetType {
  constructor(readonly spec: FrameSpec) {
    super()
  }

  /* Not the position, which moves with every character typed above: a widget
     that compared unequal would restart the video on every keystroke. */
  eq(other: FrameWidget) {
    return JSON.stringify(other.spec) === JSON.stringify(this.spec)
  }

  get estimatedHeight() {
    const { height, ratio, width } = this.spec
    const w = width.endsWith('px') ? parseFloat(width) : 640
    return (height ?? w / (ratio ?? 16 / 9)) + 50
  }

  toDOM(view: EditorView): HTMLElement {
    const { spec } = this
    const wrap = document.createElement('div')
    wrap.className = 'cm-frame'
    wrap.setAttribute('contenteditable', 'false')
    const box = document.createElement('div')
    const paper = view.state.facet(staticFrames)
    wrap.append(box, foot(view, wrap, spec, paper))

    const online = signal(navigator.onLine !== false)
    let shown: Shown | undefined
    const stop = effect(() => {
      const allowed =
        !!spec.site ||
        settings.value.embedHosts.includes(spec.host) ||
        letThrough.value.has(spec.src)
      const next: Shown = paper ? 'link' : !allowed ? 'ask' : online.value ? 'frame' : 'offline'
      // Settings change for many reasons, and going offline is no reason to
      // take away a page that has already loaded.
      if (next === shown || (shown === 'frame' && next === 'offline')) return
      const first = shown === undefined
      shown = next
      draw(box, spec, next)
      if (!first) view.requestMeasure()
    })

    const sync = () => (online.value = navigator.onLine !== false)
    addEventListener('online', sync)
    addEventListener('offline', sync)
    undo.set(wrap, () => {
      stop()
      removeEventListener('online', sync)
      removeEventListener('offline', sync)
    })
    return wrap
  }

  destroy(dom: HTMLElement) {
    undo.get(dom)?.()
    undo.delete(dom)
  }
}

function draw(box: HTMLElement, spec: FrameSpec, shown: Shown) {
  box.textContent = ''
  box.className = shown === 'frame' ? 'cm-frame-page' : 'cm-frame-card'
  box.removeAttribute('style')

  if (shown === 'frame') {
    box.style.width = spec.width
    if (spec.height) box.style.height = `${spec.height}px`
    else box.style.aspectRatio = String(spec.ratio)
    const f = document.createElement('iframe')
    f.setAttribute('sandbox', SANDBOX)
    f.setAttribute(
      'allow',
      `encrypted-media; picture-in-picture${spec.fullscreen ? '; fullscreen' : ''}`,
    )
    // YouTube refuses to play for a page that will not say where it is.
    f.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin')
    f.setAttribute('loading', 'lazy')
    f.title = spec.title
    // Last, so the frame never starts loading without the rest in place.
    f.src = spec.src
    box.appendChild(f)
    return
  }

  const line = (text: string, cls: string) => {
    const el = document.createElement('div')
    el.className = cls
    el.textContent = text
    box.appendChild(el)
  }
  if (shown === 'link') {
    line(spec.link, 'cm-frame-note')
  } else if (shown === 'offline') {
    line('This embed needs a connection.', 'cm-frame-note')
  } else {
    line(`This note embeds a page from ${spec.host}`, 'cm-frame-ask')
    line('Loading it contacts that site.', 'cm-frame-note')
    const row = document.createElement('div')
    row.className = 'cm-frame-buttons'
    row.append(
      button('Load', () => (letThrough.value = new Set(letThrough.value).add(spec.src))),
      button(`Always load ${spec.host}`, () => {
        const s = settings.value
        if (!s.embedHosts.includes(spec.host))
          settings.value = { ...s, embedHosts: [...s.embedHosts, spec.host] }
      }),
    )
    box.appendChild(row)
  }
}

/**
 * What the embed is, and two ways out of it. A click on the page itself belongs
 * to the page, so editing has to be asked for beside it; and a site that
 * refuses to be framed cannot be detected, so the way to its page is always up.
 */
function foot(view: EditorView, wrap: HTMLElement, spec: FrameSpec, paper: boolean): HTMLElement {
  const el = document.createElement('div')
  el.className = 'cm-frame-foot'
  const name = document.createElement('span')
  name.className = 'cm-frame-name'
  name.textContent = spec.title
  el.appendChild(name)
  // Nothing on paper can be pressed.
  if (paper) return el
  const edit = button('Edit', () => {
    /*
     * Focus first. The press took it, and a transaction sent while the editor
     * is without it queues a "lost focus" that lands after this has handed it
     * back, leaving live preview sure nobody is here and the source hidden.
     */
    view.focus()
    view.dispatch({
      selection: { anchor: view.posAtDOM(wrap) },
      // Tagged as a pointer selection so live preview counts it as the user
      // choosing to edit — see `interactedField`.
      userEvent: 'select.pointer',
    })
  })
  edit.classList.add('cm-frame-edit')
  const open = document.createElement('a')
  open.href = spec.link
  open.target = '_blank'
  open.rel = 'noopener noreferrer'
  open.textContent = 'Open in browser'
  el.append(edit, open)
  return el
}

function button(label: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement('button')
  b.type = 'button'
  b.textContent = label
  b.addEventListener('click', onClick)
  return b
}
