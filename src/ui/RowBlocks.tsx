/**
 * A long run of rows, of which only the ones near the screen exist.
 *
 * The note list used to put a row on the page for every note in the vault. At
 * ten thousand notes that was seventy thousand elements, half the time the app
 * took to start, and all of it built again after every autosave.
 *
 * The rows are cut into blocks, and a block away from the screen is an empty
 * box as tall as its rows. Blocks, rather than a window computed from the
 * scroll position, because rows are not all one height (one with a picture is
 * taller) and because the browser then does the work: each block is watched by
 * an IntersectionObserver and nothing runs on scroll.
 *
 * A block that is in use stays, wherever it has been scrolled to: the open
 * note's, so there is a row to bring into view; one holding the keyboard focus;
 * one with a row swiped open; and any while a note is being dragged, since a
 * drag whose row has gone never ends.
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { signal } from '@preact/signals'
import { draggingNote } from './dragNote'
import { layoutMode } from './layout'

export const BLOCK_ROWS = 50
/** How far off the screen rows are made ready: enough that a flick does not outrun them. */
const MARGIN_PX = 1500
/** Rows drawn before anything has been measured, so the first paint has a list in it. */
const FIRST_ROWS = 100

/** The rows in blocks, each with its place in the list. */
export function blocksOf<T>(items: readonly T[], size = BLOCK_ROWS): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

/** A row without a picture, measured off the page: what an undrawn one is taken to be. */
const rowHeight = signal(54)

/** Where the browser does not hold the page still when something above it changes height: Safari. */
const mustHoldStill = () => typeof CSS === 'undefined' || !CSS.supports?.('overflow-anchor', 'auto')

function Block<T>({
  items,
  hold,
  first,
  row,
}: {
  items: readonly T[]
  hold: boolean
  first: boolean
  row: (item: T) => preact.ComponentChildren
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [near, setNear] = useState(first || typeof IntersectionObserver === 'undefined')
  const live = near || hold
  /** What these rows came to when last drawn, in the layout they were drawn in. */
  const measured = useRef<{ rows: number; mode: string; height: number }>()
  /** The height of the box standing in for them, while one is. */
  const boxed = useRef<number>()

  useEffect(() => {
    const el = ref.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const seen = new IntersectionObserver(
      (entries) => {
        if (entries[entries.length - 1].isIntersecting) setNear(true)
        else if (
          !el.contains(document.activeElement) &&
          !el.querySelector('.swipe-row[data-open="1"]') &&
          draggingNote.peek() === null
        )
          setNear(false)
      },
      { root: el.closest('.list-scroll'), rootMargin: `${MARGIN_PX}px 0px` },
    )
    seen.observe(el)
    return () => seen.disconnect()
  }, [])

  useLayoutEffect(() => {
    const el = ref.current
    if (!el || !live) return
    const height = el.offsetHeight
    // Nothing to learn from a list that is not being shown.
    if (!height) return
    measured.current = { rows: items.length, mode: layoutMode.peek(), height }
    const plain = el.querySelector<HTMLElement>('.note-row:not(:has(.note-row-thumb))')
    if (plain?.offsetHeight) rowHeight.value = plain.offsetHeight

    const was = boxed.current
    boxed.current = undefined
    if (was === undefined || was === height || !mustHoldStill()) return
    const list = el.closest('.list-scroll')
    if (list && el.getBoundingClientRect().top < list.getBoundingClientRect().top)
      list.scrollTop += height - was
  })

  if (live)
    return (
      <div class="note-block" ref={ref}>
        {items.map(row)}
      </div>
    )

  const m = measured.current
  const height =
    m && m.rows === items.length && m.mode === layoutMode.value
      ? m.height
      : items.length * rowHeight.value
  boxed.current = height
  return <div class="note-block" ref={ref} style={{ height: `${height}px` }} />
}

export function RowBlocks<T>({
  items,
  holds,
  before,
  row,
}: {
  items: readonly T[]
  /** Whether this is the open note, whose row is always there. */
  holds: (item: T) => boolean
  /** How many rows are above these in the list. */
  before: number
  /** One row, with its key. */
  row: (item: T) => preact.ComponentChildren
}) {
  return (
    <>
      {blocksOf(items).map((b, i) => (
        <Block
          key={i}
          items={b}
          hold={b.some(holds)}
          first={before + i * BLOCK_ROWS < FIRST_ROWS}
          row={row}
        />
      ))}
    </>
  )
}
