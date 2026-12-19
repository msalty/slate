// @vitest-environment jsdom
/**
 * Highlighted cells in a rendered table: filled rather than wrapped in `==`,
 * edited without the markers under the caret, and still highlighted afterwards.
 *
 * Asserted against the markdown in the note, which is what another editor
 * opens, and against the DOM, which is what the person sees.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EditorView } from '@codemirror/view'
import { createEditorState } from './setup'
import { applyTableOp, focusedCell, tableBand, tableContext } from './table'

const SRC = ['| Day | Plan      |', '| --- | --------- |', '| Fri | Arrive    |', '| Sat | ==Belém== |'].join(
  '\n',
)

const views: EditorView[] = []

async function editor(doc = SRC, mode: 'rich' | 'live' = 'rich'): Promise<EditorView> {
  const state = () => createEditorState({ doc, path: 'note.md', mode, fontSize: 16, onChange: () => {} })
  const parent = document.body.appendChild(document.createElement('div'))
  const view = new EditorView({ parent, state: state() })
  views.push(view)
  view.focus()
  view.setState(state())
  await tick()
  return view
}

const tick = () => new Promise((r) => setTimeout(r, 0))

const cell = (view: EditorView, row: number, col: number) =>
  view.contentDOM.querySelector<HTMLElement>(`[data-row="${row}"][data-col="${col}"]`)!

const lit = (view: EditorView) =>
  [...view.contentDOM.querySelectorAll<HTMLElement>('.cm-cell-highlight')].map(
    (c) => `${c.dataset.row},${c.dataset.col}`,
  )

/** The note's table, one string a row, padding squeezed out. */
const rows = (view: EditorView) =>
  view.state.doc
    .toString()
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())

function key(el: HTMLElement, k: string, mods: KeyboardEventInit = {}) {
  el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...mods }))
}

beforeEach(() => {
  document.body.innerHTML = ''
  focusedCell.value = null
  tableBand.value = null
})

afterEach(() => {
  for (const v of views.splice(0)) v.destroy()
  focusedCell.value = null
  tableBand.value = null
})

describe('a highlighted cell', () => {
  it('is drawn filled, with its words and not its markers', async () => {
    const view = await editor()
    expect(lit(view)).toEqual(['2,1'])
    expect(cell(view, 2, 1).textContent).toBe('Belém')
    expect(cell(view, 2, 1).querySelector('.cm-highlight')).toBeNull()
  })

  it('is drawn filled in live preview too', async () => {
    const view = await editor(SRC, 'live')
    expect(lit(view)).toEqual(['2,1'])
  })

  it('is typed into without its `==`, and stays highlighted', async () => {
    const view = await editor()
    const el = cell(view, 2, 1)
    el.focus()
    await tick()
    expect(el.textContent).toBe('Belém')
    el.textContent = 'Lisbon'
    el.blur()
    await tick()
    expect(rows(view)[3]).toBe('| Sat | ==Lisbon== |')
    expect(lit(view)).toEqual(['2,1'])
  })

  it('stays highlighted when Tab carries on into the next cell', async () => {
    const view = await editor()
    const el = cell(view, 2, 1)
    el.focus()
    await tick()
    el.textContent = 'Porto'
    key(el, 'Tab')
    await tick()
    expect(rows(view)[3]).toBe('| Sat | ==Porto== |')
  })
})

describe('highlighting from the keyboard', () => {
  it('fills the cell being typed in on ⌘⇧H, and empties it on a second', async () => {
    const view = await editor()
    cell(view, 1, 0).focus()
    await tick()
    key(cell(view, 1, 0), 'H', { metaKey: true, shiftKey: true })
    await tick()
    expect(rows(view)[2]).toBe('| ==Fri== | Arrive |')
    expect(lit(view)).toEqual(['1,0', '2,1'])
    // Typing carries on in the same cell, which is still the one in focus.
    expect(document.activeElement).toBe(cell(view, 1, 0))

    key(cell(view, 1, 0), 'h', { ctrlKey: true, shiftKey: true })
    await tick()
    expect(rows(view)[2]).toBe('| Fri | Arrive |')
  })

  it('takes what was just typed along with it', async () => {
    const view = await editor()
    const el = cell(view, 1, 1)
    el.focus()
    await tick()
    el.textContent = 'Arrive late'
    key(el, 'h', { metaKey: true, shiftKey: true })
    await tick()
    expect(rows(view)[2]).toBe('| Fri | ==Arrive late== |')
  })
})

describe('highlighting a row or a column', () => {
  it('fills the whole row, and says so to the menus', async () => {
    const view = await editor()
    cell(view, 1, 1).focus()
    await tick()
    expect(tableContext.value?.highlighted).toEqual({ cell: false, row: false, col: false })
    applyTableOp(view, 'highlight-row')
    await tick()
    expect(rows(view)[2]).toBe('| ==Fri== | ==Arrive== |')
    expect(tableContext.value?.highlighted).toEqual({ cell: true, row: true, col: false })
  })

  it('finishes a partly highlighted column, then clears it whole', async () => {
    const view = await editor()
    cell(view, 1, 1).focus()
    await tick()
    applyTableOp(view, 'highlight-col')
    await tick()
    expect(rows(view).map((r) => r.split('|')[2].trim()).filter((c) => !c.startsWith('-'))).toEqual([
      '==Plan==',
      '==Arrive==',
      '==Belém==',
    ])
    applyTableOp(view, 'highlight-col')
    await tick()
    expect(view.state.doc.toString()).not.toContain('==')
  })
})
