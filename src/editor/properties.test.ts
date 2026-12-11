// @vitest-environment jsdom
/**
 * Frontmatter in live preview: a list of the note's properties while the caret
 * is elsewhere, and the YAML itself once it is in the block.
 *
 * Held down here because the two halves can each look right on their own and
 * still not meet: the list has to give way the moment the caret is in the
 * block, by any route — a press on a row, the arrow keys — and come back when
 * it leaves, showing what was typed. And the YAML, when it is showing, has to
 * be the file: the parser reads the opening `---` as a horizontal rule and the
 * closing one as a heading's underline, and drew them as both.
 */

import { beforeEach, describe, expect, it } from 'vitest'
import { EditorView } from '@codemirror/view'
import { createEditorState } from './setup'

const FM = [
  '---',
  'date: 2026-09-19',
  'type: conversation',
  'tags:',
  '  - sales',
  '  - fortinet',
  'status: [open, q4]',
  '---',
  '',
].join('\n')

async function editor(doc: string): Promise<EditorView> {
  const state = () => createEditorState({ doc, path: 'note.md', mode: 'live', fontSize: 16, onChange: () => {} })
  const parent = document.body.appendChild(document.createElement('div'))
  const view = new EditorView({ parent, state: state() })
  view.focus()
  view.setState(state())
  await new Promise((r) => setTimeout(r, 0))
  return view
}

/** The list as shown: `key=value` a row. */
const rows = (view: EditorView) =>
  [...view.contentDOM.querySelectorAll('.cm-props-row')].map(
    (r) => `${r.querySelector('.cm-props-key')?.textContent}=${r.querySelector('.cm-props-value')?.textContent}`,
  )

/** The YAML as shown, a line at a time. */
const yaml = (view: EditorView) =>
  [...view.contentDOM.querySelectorAll('.cm-frontmatter')].map((l) => l.textContent)

const lineEnd = (view: EditorView, n: number) => view.state.doc.line(n).to

function caretTo(view: EditorView, pos: number) {
  view.dispatch({ selection: { anchor: pos }, userEvent: 'select.pointer' })
}

beforeEach(() => {
  document.body.innerHTML = ''
})

describe('frontmatter in live preview', () => {
  it('is a list of the properties while the caret is elsewhere', async () => {
    const view = await editor(FM + '\n# Ask\n\nBody.\n')
    expect(rows(view)).toEqual([
      'date=2026-09-19',
      'type=conversation',
      'tags=sales, fortinet',
      'status=open, q4',
    ])
    expect(yaml(view)).toEqual([])
    view.destroy()
  })

  it('is the YAML, both fences and all, once the caret is in it', async () => {
    const view = await editor(FM + '\n# Ask\n\nBody.\n')
    caretTo(view, lineEnd(view, 3))
    expect(rows(view)).toEqual([])
    expect(yaml(view)).toEqual([
      '---',
      'date: 2026-09-19',
      'type: conversation',
      'tags:',
      '  - sales',
      '  - fortinet',
      'status: [open, q4]',
      '---',
    ])
    // Not a horizontal rule, and not the underline of a heading either.
    expect(view.contentDOM.querySelector('.cm-frontmatter .cm-hr')).toBeNull()
    expect(view.contentDOM.querySelector('.cm-frontmatter.cm-h2, .cm-frontmatter.cm-h1')).toBeNull()
    view.destroy()
  })

  it('comes back as a list when the caret leaves, with what was typed', async () => {
    const doc = FM + '\n# Ask\n\nBody.\n'
    const view = await editor(doc)
    caretTo(view, lineEnd(view, 3))
    view.dispatch({ changes: { from: lineEnd(view, 3), insert: ' log' }, userEvent: 'input.type' })
    caretTo(view, view.state.doc.length)
    expect(rows(view)).toContain('type=conversation log')
    view.destroy()
  })

  it('puts the caret at the end of the property that was pressed', async () => {
    const view = await editor(FM + '\n# Ask\n\nBody.\n')
    const key = [...view.contentDOM.querySelectorAll('.cm-props-key')].find((k) => k.textContent === 'type')!
    key.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
    expect(view.state.selection.main.head).toBe(lineEnd(view, 3))
    expect(rows(view)).toEqual([])
    view.destroy()
  })

  it('opens when the caret arrives at either edge of the block', async () => {
    const view = await editor(FM + '\n# Ask\n\nBody.\n')
    caretTo(view, lineEnd(view, 8))
    expect(rows(view)).toEqual([])
    caretTo(view, view.state.doc.length)
    caretTo(view, 0)
    expect(rows(view)).toEqual([])
    view.destroy()
  })

  it('is left as YAML when it is all the note has, so there is somewhere to type', async () => {
    const view = await editor('---\ndate: 2026-09-19\n---')
    expect(rows(view)).toEqual([])
    expect(yaml(view)).toHaveLength(3)
    view.destroy()
  })

  it('is left as YAML when there is nothing in it a list could show', async () => {
    const view = await editor('---\n---\n\nBody.\n')
    expect(rows(view)).toEqual([])
    view.destroy()
  })
})
