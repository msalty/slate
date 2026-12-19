// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { StateEffect } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { forceParsing, syntaxTree, syntaxTreeAvailable } from '@codemirror/language'
import { createEditorState } from './setup'
import { livePreview, previewMode } from './livePreview'
import { revealLine } from './navTarget'

it('refreshes rich text when background parsing advances without a document or selection change', () => {
  const doc = '# Note\n\n' + '- [ ] **Task** with a [link](https://example.com)\n'.repeat(5000)
  const onChange = vi.fn()
  const view = new EditorView({ state: createEditorState({
    doc, path: 'note.md', mode: 'rich', fontSize: 16, editable: false, onChange,
  }) })
  try {
    const tree = syntaxTree(view.state)
    const decorations = view.plugin(livePreview)!.decorations
    expect(tree.length).toBeLessThan(doc.length)
    expect(forceParsing(view, doc.length, 2000)).toBe(true)
    expect(syntaxTree(view.state)).not.toBe(tree)
    expect(view.plugin(livePreview)!.decorations).not.toBe(decorations)
    expect(view.state.doc.toString()).toBe(doc)
    expect(view.state.selection.main.anchor).toBe(0)
    revealLine(view, 4000)
    expect(onChange).not.toHaveBeenCalled()
    expect(view.state.facet(previewMode)).toBe('rich')
    expect(view.state.facet(EditorView.editable)).toBe(false)
    expect(view.state.doc.toString()).toBe(doc)
  } finally {
    view.destroy()
  }
})


it('prepares the content below a task before centering it, without parsing the whole note', () => {
  const doc = '# Note\n\n' + '- [ ] **Task** with a [link](https://example.com)\n'.repeat(5000)
  const onChange = vi.fn()
  const view = new EditorView({ state: createEditorState({
    doc, path: 'note.md', mode: 'rich', fontSize: 16, editable: false, onChange,
  }) })
  try {
    revealLine(view, 250)
    // The task lands in the middle of the viewport, not at its bottom.
    expect(syntaxTreeAvailable(view.state, view.state.doc.line(300).to)).toBe(true)
    expect(syntaxTree(view.state).length).toBeLessThan(doc.length)
    expect(view.state.doc.toString()).toBe(doc)
    expect(onChange).not.toHaveBeenCalled()
    expect(view.state.facet(previewMode)).toBe('rich')
  } finally {
    view.destroy()
  }
})

/*
 * An email address, or anything with a dot in it, typed as a link's text is
 * autolinked by GFM inside the brackets: a second URL node, ahead of the
 * address. Every URL under a link was hidden as machinery, so the label went
 * blank the moment its dot was typed — and the click went to the label, the
 * first URL, instead of the address.
 */
it('shows a link whose text is itself an address, and sends it to the address', async () => {
  const doc =
    '- home · [jane@example.com](mailto:jane@example.com)\n' +
    '- web · [www.example.com](https://example.com/home)\n' +
    '- titled · [site](https://example.org "My Title")\n'
  const parent = document.body.appendChild(document.createElement('div'))
  const view = new EditorView({
    parent,
    state: createEditorState({
      doc, path: 'note.md', mode: 'rich', fontSize: 16, editable: false, onChange: () => {},
    }),
  })
  try {
    forceParsing(view, doc.length, 2000)
    await new Promise((r) => setTimeout(r, 0))
    const shown = view.contentDOM.textContent ?? ''
    expect(shown).toContain('jane@example.com')
    expect(shown).toContain('www.example.com')
    expect(shown).not.toContain('mailto:')
    expect(shown).not.toContain('https://example.com/home')
    // A link's title is hidden with its address, as it always was.
    expect(shown).not.toContain('My Title')
    const hrefs = [...view.contentDOM.querySelectorAll('.cm-uri')].map((e) => e.getAttribute('data-href'))
    expect(hrefs).toEqual([
      'mailto:jane@example.com',
      'https://example.com/home',
      'https://example.org',
    ])
  } finally {
    view.destroy()
    parent.remove()
  }
})

/*
 * `[the section](#the-section)` goes to a heading in this note, the way
 * `[[#The section]]` does — and `#1`, `#21234234` are numbers, not tags.
 */
it('follows a link to a heading in the note, and leaves numbers untagged', async () => {
  const doc =
    'See [the steps](#install-and-run) below.\n' +
    '#1 First topic, invoice #21234234, filed under #q3\n\n' +
    '## Install and run\n'
  const parent = document.body.appendChild(document.createElement('div'))
  const view = new EditorView({
    parent,
    state: createEditorState({
      doc, path: 'note.md', mode: 'rich', fontSize: 16, editable: false, onChange: () => {},
    }),
  })
  try {
    forceParsing(view, doc.length, 2000)
    await new Promise((r) => setTimeout(r, 0))
    const link = view.contentDOM.querySelector('[data-wikilink]') as HTMLElement
    expect(link.textContent).toBe('the steps')
    expect(link.dataset.wikilink).toBe('')
    expect(link.dataset.anchor).toBe('install-and-run')
    expect(view.contentDOM.textContent).not.toContain('(#install-and-run)')
    const tags = [...view.contentDOM.querySelectorAll('.cm-tag')].map((e) => e.getAttribute('data-tag'))
    expect(tags).toEqual(['q3'])
  } finally {
    view.destroy()
    parent.remove()
  }
})

/*
 * `===== IPSEC =====` — a divider, common in pasted configuration notes — was
 * read as a highlight of a single `=`, which asked the editor to hide an empty
 * range. That throws, and an exception in the preview switches it off for the
 * whole note: every heading back to `# Title`, on screen once the line scrolled
 * into view and all at once when the note was printed.
 */
function richView(doc: string) {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList
  Range.prototype.getBoundingClientRect = () => new DOMRect()
  const errors: unknown[] = []
  const parent = document.body.appendChild(document.createElement('div'))
  const view = new EditorView({
    parent,
    state: createEditorState({
      doc, path: 'note.md', mode: 'rich', fontSize: 16, editable: false, onChange: () => {},
    }).update({ effects: StateEffect.appendConfig.of(EditorView.exceptionSink.of((e) => errors.push(e))) }).state,
  })
  forceParsing(view, doc.length, 2000)
  view.dispatch({})
  return { view, errors }
}

it('keeps drawing rich text past a line of = signs, and leaves the line as written', () => {
  const { view, errors } = richView('# Scripts\n\n===== IPSEC =====\n\n## Next\n')
  try {
    expect(errors).toEqual([])
    expect(view.plugin(livePreview)).toBeTruthy()
    expect(view.contentDOM.textContent).toContain('===== IPSEC =====')
    expect(view.contentDOM.textContent).not.toContain('# Scripts')
    expect(view.contentDOM.querySelector('.cm-highlight')).toBeNull()
  } finally {
    view.destroy()
  }
})

it('still highlights and underlines what is meant to be', () => {
  const { view, errors } = richView('A ==key point== and <u>u</u> here.\n')
  try {
    expect(errors).toEqual([])
    expect(view.contentDOM.querySelector('.cm-highlight')?.textContent).toBe('key point')
    expect(view.contentDOM.querySelector('.cm-underline')?.textContent).toBe('u')
    expect(view.contentDOM.textContent).toBe('A key point and u here.')
  } finally {
    view.destroy()
  }
})

/*
 * Every decoration the preview drew was atomic, the colouring marks included,
 * so a link's name and a tag were one character each to the caret: the arrows
 * jumped the whole word and Backspace at its end took all of it. Fixing a typo
 * in `[[2026 December Expensse]]` meant typing the link again from nothing.
 * Only what is not on screen as letters — hidden markup, widgets — is a unit.
 */
it('lets a link name and a tag be edited a letter at a time', async () => {
  const { deleteCharBackward, cursorCharLeft } = await import('@codemirror/commands')
  const doc = 'Rent is in [[2026 December Expensse]] for now\nTagged #expensse here\n'
  const view = new EditorView({ state: createEditorState({
    doc, path: 'note.md', mode: 'rich', fontSize: 16, editable: true, onChange: () => {},
  }) })
  try {
    const nameEnd = doc.indexOf(']]')
    view.dispatch({ selection: { anchor: nameEnd } })
    cursorCharLeft(view)
    expect(view.state.selection.main.head).toBe(nameEnd - 1)

    view.dispatch({ selection: { anchor: nameEnd } })
    deleteCharBackward(view)
    expect(view.state.doc.line(1).text).toBe('Rent is in [[2026 December Expenss]] for now')

    const tagEnd = view.state.doc.toString().indexOf(' here')
    view.dispatch({ selection: { anchor: tagEnd } })
    deleteCharBackward(view)
    expect(view.state.doc.line(2).text).toBe('Tagged #expenss here')
  } finally {
    view.destroy()
  }
})

it('still treats the brackets it hides as one unit', async () => {
  const { deleteCharBackward } = await import('@codemirror/commands')
  const doc = 'See [[Budget]] now\n'
  const view = new EditorView({ state: createEditorState({
    doc, path: 'note.md', mode: 'rich', fontSize: 16, editable: true, onChange: () => {},
  }) })
  try {
    // Unfocused, so the link is drawn and its `]]` is hidden: one press takes both.
    view.dispatch({ selection: { anchor: doc.indexOf(' now') } })
    deleteCharBackward(view)
    expect(view.state.doc.line(1).text).toBe('See [[Budget now')
  } finally {
    view.destroy()
  }
})
