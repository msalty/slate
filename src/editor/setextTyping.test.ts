// @vitest-environment jsdom
/**
 * Typing a `-` under a line of text.
 *
 * A single `-` directly under text is already a setext heading underline, so
 * the first keystroke of a list item, or of a `---` rule, turned the line above
 * into a heading — and rich text, which hides heading marks as formatting, hid
 * the dash that had just been typed. While the caret is on the underline it is
 * left as text; once the caret moves off, the heading it makes is drawn.
 */

import { beforeEach, describe, expect, it } from 'vitest'
import { EditorView } from '@codemirror/view'
import { forceParsing } from '@codemirror/language'
import { createEditorState } from './setup'

/** A mounted, focused editor; see embedTyping.test.ts for why it is set up this way. */
async function editor(doc: string, mode: 'rich' | 'live'): Promise<EditorView> {
  const state = () => createEditorState({ doc, path: 'note.md', mode, fontSize: 16, onChange: () => {} })
  const parent = document.body.appendChild(document.createElement('div'))
  const view = new EditorView({ parent, state: state() })
  view.focus()
  view.setState(state())
  await new Promise((r) => setTimeout(r, 0))
  forceParsing(view, view.state.doc.length, 2000)
  return view
}

function caretAt(view: EditorView, at: number) {
  view.dispatch({ selection: { anchor: at }, userEvent: 'select.pointer' })
}

const heading = (view: EditorView) => view.contentDOM.querySelector('.cm-h2')

describe('typing under a line of text', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    // jsdom has no layout; CodeMirror's measuring asks for rects all the same.
    Range.prototype.getClientRects = () => [] as unknown as DOMRectList
    Range.prototype.getBoundingClientRect = () => new DOMRect()
  })

  for (const mode of ['live', 'rich'] as const) {
    for (const underline of ['-', '---']) {
      it(`${mode}: \`${underline}\` stays text while the caret is on it`, async () => {
        const doc = `This is a test\n${underline}`
        const view = await editor(doc, mode)
        caretAt(view, doc.length)
        expect(heading(view)).toBeNull()
        expect(view.contentDOM.textContent).toContain(underline)
        view.destroy()
      })
    }

    it(`${mode}: becomes a heading once the caret leaves the underline`, async () => {
      const doc = 'This is a test\n---\n\nMore'
      const view = await editor(doc, mode)
      caretAt(view, doc.length)
      expect(heading(view)?.textContent).toBe('This is a test')
      view.destroy()
    })
  }
})
