// @vitest-environment jsdom
/** Embedded pages in the editor: when they draw, when they ask, what they cost. */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { StateEffect } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { forceParsing } from '@codemirror/language'
import { createEditorState } from './setup'
import { frameField } from './livePreview'
import { staticFrames } from './frameWidget'
import { settings } from '../core/settings'

// jsdom has no layout; CodeMirror asks for it whenever it measures.
Range.prototype.getClientRects = () => [] as unknown as DOMRectList
Range.prototype.getBoundingClientRect = () => new DOMRect()

const VIDEO = '<iframe width="560" height="315" src="https://www.youtube.com/embed/abc" onload="alert(1)" style="position:fixed"></iframe>'
const other = (n: string) => `<iframe src="https://${n}.example/page"></iframe>`

let view: EditorView
afterEach(() => {
  view.destroy()
  document.body.innerHTML = ''
  settings.value = { ...settings.value, embedHosts: [] }
  vi.restoreAllMocks()
})

function open(doc: string, mode: 'live' | 'rich' | 'source' = 'rich', paper = false) {
  const state = createEditorState({
    doc, path: 'note.md', mode, fontSize: 16, editable: true, onChange: () => {},
  })
  view = new EditorView({
    parent: document.body.appendChild(document.createElement('div')),
    state: paper
      ? state.update({ effects: StateEffect.appendConfig.of(staticFrames.of(true)) }).state
      : state,
  })
  forceParsing(view, doc.length, 2000)
  view.dispatch({})
  return view
}
const frames = () => [...view.dom.querySelectorAll('iframe')]
const press = (text: string) =>
  [...view.dom.querySelectorAll('button')].find((b) => b.textContent === text)!.click()

function paste(text: string) {
  const e = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(e, 'clipboardData', {
    value: { getData: (t: string) => (t === 'text/plain' ? text : ''), files: [], items: [], types: ['text/plain'] },
  })
  view.contentDOM.dispatchEvent(e)
}

describe('drawing', () => {
  it.each(['live', 'rich'] as const)('draws a known site at once in %s', (mode) => {
    open(`# T\n\n${VIDEO}\n\nafter`, mode)
    expect(frames().map((f) => f.src)).toEqual(['https://www.youtube.com/embed/abc'])
  })

  it('carries over nothing but the address, the size and the title', () => {
    open(VIDEO)
    const [f] = frames()
    expect(f.hasAttribute('onload')).toBe(false)
    expect(f.hasAttribute('style')).toBe(false)
    expect(f.getAttribute('sandbox')).not.toContain('top-navigation')
    expect(f.getAttribute('referrerpolicy')).toBe('strict-origin-when-cross-origin')
  })

  it('leaves source mode, code, comments, lists and quotes alone', () => {
    open(VIDEO, 'source')
    expect(view.state.field(frameField, false)).toBeUndefined()
    expect(frames()).toEqual([])
    view.destroy()
    open(`\`\`\`html\n${VIDEO}\n\`\`\`\n\n<!--\n${VIDEO}\n-->\n\n- ${VIDEO}\n\n> ${VIDEO}\n`)
    expect(frames()).toEqual([])
  })

  it('keeps the page through typing above and below it', () => {
    open(`one\n\n${VIDEO}\n\ntwo`)
    const [f] = frames()
    view.dispatch({ changes: { from: 0, insert: 'more ' }, userEvent: 'input.type' })
    view.dispatch({ changes: { from: 0, insert: 'line\n' }, userEvent: 'input.type' })
    view.dispatch({ changes: { from: view.state.doc.length, insert: '!' }, userEvent: 'input.type' })
    expect(frames()[0]).toBe(f)
  })
})

describe('a site Slate does not know', () => {
  it('contacts nothing until asked, then only that page', () => {
    open(`${other('a')}\n\n${other('b')}`)
    expect(frames()).toEqual([])
    press('Load')
    expect(frames().map((f) => f.src)).toEqual(['https://a.example/page'])
    expect(settings.value.embedHosts).toEqual([])
  })

  it('can be allowed for good, which reaches every embed of it', () => {
    open(`${other('c')}\n\n${other('c').replace('page', 'two')}\n\n${other('d')}`)
    press('Always load c.example')
    expect(settings.value.embedHosts).toEqual(['c.example'])
    expect(frames()).toHaveLength(2)
  })
})

it('waits for a connection, and then loads', () => {
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
  open(VIDEO)
  expect(frames()).toEqual([])
  expect(view.dom.textContent).toContain('needs a connection')
  online.mockReturnValue(true)
  dispatchEvent(new Event('online'))
  const [f] = frames()
  expect(f).toBeDefined()
  // Losing it again does not take away what is already on the page.
  online.mockReturnValue(false)
  dispatchEvent(new Event('offline'))
  expect(frames()[0]).toBe(f)
})

it('is a link on paper', () => {
  open(VIDEO, 'rich', true)
  expect(frames()).toEqual([])
  expect(view.dom.textContent).toContain('https://www.youtube.com/watch?v=abc')
  expect(view.dom.textContent).not.toContain('Open in browser')
})

describe('pasting', () => {
  it('leaves the caret clear, a blank line down', () => {
    open('before\n')
    view.dispatch({ selection: { anchor: 7 }, userEvent: 'select' })
    paste(`${VIDEO}\n`)
    expect(view.state.doc.toString()).toBe(`before\n${VIDEO}\n\n`)
    expect(view.state.selection.main.head).toBe(view.state.doc.length)
  })

  it('is plain text inside a code block', () => {
    open('```\n\n```')
    view.dispatch({ selection: { anchor: 4 }, userEvent: 'select' })
    paste(VIDEO)
    expect(view.state.doc.toString()).toBe(`\`\`\`\n${VIDEO}\n\`\`\``)
  })
})
