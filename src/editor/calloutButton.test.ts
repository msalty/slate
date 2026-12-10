// @vitest-environment jsdom
/**
 * The formatting bar's Callout button, end to end.
 *
 * The button writes `> [!note]` and opens the type list on the marker; picking
 * a type from that list has to replace `note`, not land in front of it. The
 * rules for which lines become the callout are in format.test.ts.
 */

import { describe, expect, it } from 'vitest'
import { CompletionContext, type Completion, type CompletionResult } from '@codemirror/autocomplete'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { calloutCompletion } from './completion'
import { toggleCallout } from './format'

function pick(view: EditorView, name: string) {
  const head = view.state.selection.main.head
  const result = calloutCompletion(
    new CompletionContext(view.state, head, true),
  ) as CompletionResult
  expect(result).toBeTruthy()
  const option = result.options.find((o) => o.label === name) as Completion
  ;(option.apply as (v: EditorView, c: Completion, from: number, to: number) => void)(
    view,
    option,
    result.from,
    head,
  )
}

describe('the Callout button', () => {
  it('offers every type where it leaves the caret, with note on top', () => {
    const view = new EditorView({ state: EditorState.create({ doc: 'Some text', selection: { anchor: 4 } }) })
    view.dispatch(toggleCallout(view.state)!)
    const result = calloutCompletion(
      new CompletionContext(view.state, view.state.selection.main.head, true),
    ) as CompletionResult
    expect(result.options.map((o) => o.label)).toContain('warning')
    // The list is sorted by name, so only a boost puts note above `abstract`.
    const boosted = result.options.filter((o) => o.boost)
    expect(boosted.map((o) => o.label)).toEqual(['note'])
    view.destroy()
  })

  it('swaps the type in place when another is picked', () => {
    const view = new EditorView({ state: EditorState.create({ doc: 'Some text', selection: { anchor: 4 } }) })
    view.dispatch(toggleCallout(view.state)!)
    pick(view, 'warning')
    expect(view.state.doc.toString()).toBe('> [!warning] \n> Some text')
    // The caret is left where a title would go.
    expect(view.state.selection.main.head).toBe('> [!warning] '.length)
    view.destroy()
  })

  it('still absorbs the bracket closeBrackets typed, when the marker is typed by hand', () => {
    const doc = '> [!wa]'
    const view = new EditorView({ state: EditorState.create({ doc, selection: { anchor: doc.length - 1 } }) })
    pick(view, 'warning')
    expect(view.state.doc.toString()).toBe('> [!warning] ')
    view.destroy()
  })
})
