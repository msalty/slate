/**
 * Where you have just been — the two arrows beside the note's title.
 *
 * A vault is a web of links, and reading one follows the same shape as reading
 * anything else: a wikilink, a backlink, a task in the calendar, and three notes
 * later you want the one you started from. The note list cannot give you that —
 * it is sorted by date, not by where you have been — so this is a browser's
 * back and forward, over the notes this window has opened.
 *
 * It watches `activePath` rather than wrapping `openNote`, and that is the whole
 * reason it is reliable: a dozen places open a note, several of them by
 * assigning the signal directly — the list, a backlink row, the calendar, the
 * palette, a link followed inside the text — and every one of them lands here
 * without having to know this file exists.
 *
 * Nothing here is persisted. A trail belongs to a window and a sitting, the same
 * way a browser's does; a popped-out note keeps its own, being its own window.
 *
 * Like a browser's, the trail remembers where on the page you were. Each step
 * on it carries the scroll position the note had when you left it, and the
 * arrows put you back there rather than at the top: going back to the note you
 * were reading means going back to the paragraph you were reading. Opening a
 * note any other way is a fresh visit and starts at the top, as a link does.
 */

import type { StateEffect } from '@codemirror/state'
import { computed, effect, signal } from '@preact/signals'
import { getEntry, revision } from '../core/vault'
import { activePath, openNote } from './state'

/**
 * Deep enough that "the note I was on ten minutes ago" is still there, shallow
 * enough that the arrays stay small. Nobody navigates backwards fifty notes.
 */
const MAX = 50

/**
 * Where a note was scrolled to when it was left.
 *
 * The scroll is CodeMirror's own snapshot — a line and how far above the top of
 * the pane it was — rather than a pixel offset, because the pixels are not
 * stable: a note opens with estimated line heights and settles into its real
 * ones as rich text is drawn, and a raw `scrollTop` lands somewhere else every
 * time. `parsedTo` is how far down the note was on screen, which is how much
 * markdown has to be parsed before the jump for the lines above it to have
 * their real heights. Opaque here; the editor pane makes it and reads it.
 */
export interface ScrollSpot {
  effect: StateEffect<unknown>
  parsedTo: number
}

/** A place on the trail: a note, and where in it you were. */
interface Stop {
  path: string
  spot?: ScrollSpot
}

const back = signal<readonly Stop[]>([])
const forward = signal<readonly Stop[]>([])

/**
 * Asks the editor pane where it has a note scrolled to — undefined when it is
 * not showing that note. Registered by the pane, as the live buffer is for
 * printing, so this file needs nothing from the editor but the answer.
 */
let readScroll: ((path: string) => ScrollSpot | undefined) | undefined

export function registerScrollReader(read: (path: string) => ScrollSpot | undefined): () => void {
  readScroll = read
  return () => {
    if (readScroll === read) readScroll = undefined
  }
}

/** The note being left, and where it was scrolled to as it was left. */
const stopAt = (path: string): Stop => ({ path, spot: readScroll?.(path) })

/**
 * The scroll the arrows owe the note they are opening, until the pane takes it.
 * Held by path for the same reason `jumping` is: whatever happens between the
 * step and the pane building the note, a spot only ever lands on its own note.
 */
let restore: { path: string; spot: ScrollSpot } | undefined

/**
 * Where to put the note the pane is about to show, if the arrows brought you
 * to it. Taken once: asking consumes the answer, whatever note it was for.
 */
export function takeScrollRestore(path: string): ScrollSpot | undefined {
  const r = restore
  restore = undefined
  return r && r.path === path ? r.spot : undefined
}

/** The note being shown, as far as the trail is concerned. */
let current: string | undefined

/**
 * A jump this file asked for, which must move along the trail rather than
 * pushing onto it. Compared by path rather than held as a flag, so it is
 * correct however the signal write is scheduled.
 */
let jumping: string | undefined

/*
 * Module-level, like the layout watchers: there is one trail per window and it
 * lasts as long as the window does, so there is nothing to install or tear down.
 */
effect(() => {
  const p = activePath.value
  /*
   * Nothing open is not a place. A note being deleted empties the pane, and
   * that must not push the deleted note onto the trail or clear where you were
   * — the whole point of Back, at that moment, is the note before this one.
   */
  if (p === undefined || p === current) return
  if (p === jumping) {
    jumping = undefined
    current = p
    return
  }
  // A fresh visit: nothing to put back, whatever an earlier step left unclaimed.
  restore = undefined
  if (current !== undefined) {
    back.value = [...back.value, stopAt(current)].slice(-MAX)
    // Going somewhere new abandons the branch you had gone forward into,
    // exactly as it does in a browser.
    forward.value = []
  }
  current = p
})

/**
 * The first entry from the end of a stack that is still a note.
 *
 * Renaming writes a new path and deleting moves one, so a trail collects paths
 * that have nothing behind them any more. Rather than trying to follow every
 * note's every move, the stale ones are simply skipped over on the way past —
 * which is also what keeps a button from offering a note that is not there.
 */
function liveTop(stack: readonly Stop[]): string | undefined {
  for (let i = stack.length - 1; i >= 0; i--) if (getEntry(stack[i].path)) return stack[i].path
  return undefined
}

/** Where Back would take you, or undefined when it has nowhere to go. */
export const backTarget = computed(() => {
  revision.value
  return liveTop(back.value)
})

export const forwardTarget = computed(() => {
  revision.value
  return liveTop(forward.value)
})

function step(from: typeof back, to: typeof forward) {
  const stack = [...from.value]
  while (stack.length) {
    const { path: p, spot } = stack.pop()!
    if (!getEntry(p)) continue
    from.value = stack
    // The note being left joins the other stack, so the two arrows are each
    // other's undo. A note that has since gone is not worth going back to.
    if (current !== undefined && getEntry(current)) to.value = [...to.value, stopAt(current)].slice(-MAX)
    restore = spot ? { path: p, spot } : undefined
    jumping = p
    openNote(p)
    return
  }
  // Everything left in it has been renamed or deleted.
  from.value = []
}

export function goBack(): void {
  step(back, forward)
}

export function goForward(): void {
  step(forward, back)
}
