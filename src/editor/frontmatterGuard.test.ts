// @vitest-environment jsdom
/**
 * Rich text hides the frontmatter, so the page starts under it — and the keys
 * have to agree. Backspace at the start of the title used to join it to the
 * closing `---`, which then stopped being a fence, and the whole block fell out
 * of hiding as a paragraph of YAML with the title welded to its end.
 *
 * Every test here presses keys the way the keymap would: the rich-text command
 * first, CodeMirror's own when that declines.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { EditorView } from '@codemirror/view'
import { EditorSelection } from '@codemirror/state'
import {
  cursorDocStart,
  deleteCharBackward,
  deleteGroupBackward,
  selectAll,
} from '@codemirror/commands'
import { createEditorState, type EditorMode } from './setup'
import { backspaceInRichText } from './caret'
import { bodyStart } from './vars'
import { calloutBody, caretOutsideCallout } from './widgets'

const FM = '---\ntitle: Trip\ntags: [travel]\n---\n'

const views: EditorView[] = []
afterEach(() => {
  for (const v of views.splice(0)) v.destroy()
})

function editor(doc: string, caret: number, mode: EditorMode = 'rich'): EditorView {
  const view = new EditorView({
    state: createEditorState({ doc, path: 'note.md', mode, fontSize: 16, caret, onChange: () => {} }),
  })
  views.push(view)
  return view
}

/** Backspace, as the keymap runs it. */
function backspace(view: EditorView) {
  if (!backspaceInRichText(view)) deleteCharBackward(view)
}

const text = (view: EditorView) => view.state.doc.toString()
const caret = (view: EditorView) => view.state.selection.main.head

describe('where the body starts', () => {
  it('is the line under the closing fence, in rich text', () => {
    const view = editor(`${FM}# Trip\n`, 0)
    expect(bodyStart(view.state)).toBe(FM.length)
  })

  it('is nowhere when nothing is hidden', () => {
    // No frontmatter, another mode, or a note that is nothing but frontmatter.
    expect(bodyStart(editor('# Trip\n', 0).state)).toBe(-1)
    expect(bodyStart(editor(`${FM}# Trip\n`, 0, 'live').state)).toBe(-1)
    expect(bodyStart(editor(FM.trimEnd(), 0).state)).toBe(-1)
  })
})

describe('Backspace at the top of the body', () => {
  it('takes a title down to body text, and then does nothing', () => {
    const doc = `${FM}# Trip\n\nBody\n`
    const view = editor(doc, FM.length + 2)
    backspace(view)
    // The same first press a title at the top of a note without properties gets.
    expect(text(view)).toBe(`${FM}Trip\n\nBody\n`)
    backspace(view)
    backspace(view)
    expect(text(view)).toBe(`${FM}Trip\n\nBody\n`)
    expect(caret(view)).toBe(FM.length)
  })

  it('never joins a line of text to the closing fence', () => {
    const view = editor(`${FM}Plain first line\n`, FM.length)
    backspace(view)
    deleteGroupBackward(view)
    expect(text(view)).toBe(`${FM}Plain first line\n`)
  })

  it('never brings a checklist item up into the block', () => {
    const view = editor(`${FM}- [ ] Pack\n`, FM.length)
    backspace(view)
    expect(text(view)).toBe(`${FM}- [ ] Pack\n`)
  })

  it('still takes a blank line under the block, which is in the body', () => {
    const view = editor(`${FM}\n# Trip\n`, FM.length + 3)
    backspace(view)
    expect(text(view)).toBe(`${FM}# Trip\n`)
  })

  it('is left alone in live preview, where the block is on screen', () => {
    const view = editor(`${FM}Text\n`, FM.length, 'live')
    backspace(view)
    expect(text(view)).toBe(`${FM.slice(0, -1)}Text\n`)
  })
})

describe('the caret', () => {
  it('never stands inside the hidden block', () => {
    const view = editor(`${FM}# Trip\n\nBody\n`, FM.length + 4)
    cursorDocStart(view)
    expect(caret(view)).toBe(FM.length)
    // Where Up from the first line lands: the far edge of the hidden block.
    view.dispatch({ selection: { anchor: FM.length - 1 }, userEvent: 'select' })
    expect(caret(view)).toBe(FM.length)
    view.dispatch({ selection: { anchor: 3 } })
    expect(caret(view)).toBe(FM.length)
  })

  it('selects the page, not the properties, on select all — so deleting it keeps them', () => {
    const view = editor(`${FM}# Trip\n\nBody\n`, FM.length + 4)
    selectAll(view)
    expect(view.state.selection.main.from).toBe(FM.length)
    view.dispatch(view.state.replaceSelection(''), { userEvent: 'delete.selection' })
    expect(text(view)).toBe(FM)
  })
})

describe('edits that would have reached into the block', () => {
  it('land at the start of the body instead', () => {
    const view = editor(`${FM}Body\n`, FM.length)
    view.dispatch({ changes: { from: 0, insert: 'x' }, userEvent: 'input.type' })
    expect(text(view)).toBe(`${FM}xBody\n`)
    expect(caret(view)).toBe(FM.length + 1)
  })

  it('keep the part that is in the body', () => {
    const doc = `${FM}Body\n`
    const view = editor(doc, FM.length)
    view.dispatch({
      changes: { from: 0, to: doc.length, insert: 'Pasted' },
      selection: EditorSelection.cursor(6),
      userEvent: 'input.paste',
    })
    expect(text(view)).toBe(`${FM}Pasted`)
    expect(caret(view)).toBe(FM.length + 'Pasted'.length)
  })

  it('pass through when they write the properties on purpose', () => {
    // The Ask composer rewrites the note whole to set a key; the form and sync
    // write without a user event at all. None of those is a key press.
    const doc = `${FM}Body\n`
    const view = editor(doc, FM.length)
    const next = doc.replace('title: Trip', 'title: Lisbon')
    view.dispatch({ changes: { from: 0, to: doc.length, insert: next }, userEvent: 'input.ask.scope' })
    expect(text(view)).toBe(next)
    view.dispatch({ changes: { from: 4, to: 9, insert: 'name' } })
    expect(text(view)).toContain('name: Lisbon')
  })

  it('undo puts back what an edit took, properties included', async () => {
    const { undo } = await import('@codemirror/commands')
    const doc = `${FM}Body\n`
    const view = editor(doc, FM.length)
    view.dispatch({ changes: { from: 4, to: 9, insert: 'name' } })
    undo(view)
    expect(text(view)).toBe(doc)
  })
})

describe('a callout folding under hidden properties', () => {
  it('has nowhere above it to put the caret, so the closing fence is not offered', () => {
    // A note made from a template: properties, then nothing but a callout.
    const view = editor(`${FM}> [!NOTE] Only this\n> And its body.`, FM.length + 5)
    const header = view.state.doc.lineAt(FM.length)
    const body = calloutBody(view.state, header.to)!
    expect(caretOutsideCallout(view.state, header, body.to)).toBeUndefined()
  })

  it('still steps above it where the line above is on the page', () => {
    const view = editor(`${FM}Intro\n> [!NOTE] Only this\n> And its body.`, FM.length)
    const header = view.state.doc.line(view.state.doc.lineAt(FM.length).number + 1)
    const body = calloutBody(view.state, header.to)!
    expect(caretOutsideCallout(view.state, header, body.to)).toBe(FM.length + 'Intro'.length)
  })
})
