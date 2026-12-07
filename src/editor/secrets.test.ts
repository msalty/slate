// @vitest-environment jsdom
/**
 * Inline secrets in the editor: the chip, reveal, and editing in place
 * (docs/encryption.md §4.2, §9). The buffer only ever holds tokens.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { EditorView } from '@codemirror/view'
import { EditorSelection } from '@codemirror/state'
import { createEditorState } from './setup'
import { type VaultKeys, createKeyring } from '../core/crypto/keyring'
import { forgetAll, inlineFor, vaultKeys } from '../core/sealed'
import { decryptSecretIn, editSecretIn, encryptSelectionIn, isRevealed, setRevealed } from './secrets'

let keys: VaultKeys

beforeAll(async () => {
  keys = (await createKeyring('pw', { argon2: { m: 64, t: 1, p: 1 } })).keys
})

const views: EditorView[] = []
afterEach(() => {
  for (const v of views.splice(0)) v.destroy()
  vaultKeys.value = null
  forgetAll()
})

function editor(doc: string, mode: 'rich' | 'live' | 'source' = 'rich'): EditorView {
  const view = new EditorView({
    state: createEditorState({ doc, path: 'note.md', mode, fontSize: 16, editable: true, onChange: () => undefined }),
  })
  views.push(view)
  return view
}

const chips = (view: EditorView) =>
  [...view.dom.querySelectorAll<HTMLElement>('.cm-secret')].map((el) => `${el.dataset.state}:${el.textContent}`)

function select(view: EditorView, word: string) {
  const at = view.state.doc.toString().indexOf(word)
  view.dispatch({ selection: EditorSelection.single(at, at + word.length) })
}

describe('inline secrets in the editor', () => {
  it('encrypts the selection in place, and draws it as a chip', async () => {
    vaultKeys.value = keys
    const view = editor('# Wifi\n\nThe password is hunter2 for now.\n')
    select(view, 'hunter2 ')
    expect(await encryptSelectionIn(view)).toBe('hunter2')
    const doc = view.state.doc.toString()
    expect(doc).toMatch(/^# Wifi\n\nThe password is `slate-enc:1:inline:[0-9a-f]{8}:[^`]+` for now\.\n$/)
    expect(doc).not.toContain('hunter2')
    expect(chips(view)).toEqual(['hidden:••••••'])
  })

  it('reveals what it says, and hides it again on lock', async () => {
    vaultKeys.value = keys
    const view = editor('Pin: 4321\n')
    select(view, '4321')
    await encryptSelectionIn(view)
    const token = /`([^`]+)`/.exec(view.state.doc.toString())![1]

    await setRevealed(view, token, true)
    expect(isRevealed(view.state, token)).toBe(true)
    expect(chips(view)).toEqual(['shown:4321'])

    vaultKeys.value = null
    forgetAll()
    view.dispatch({}) // what the vault's bump does for the open editor
    view.dispatch({ selection: { anchor: 0 } })
    expect(chips(view)).toEqual(['locked:Encrypted'])

    // Unlocking again does not bring back a reveal made before the lock.
    vaultKeys.value = keys
    view.dispatch({ selection: { anchor: 1 } })
    expect(isRevealed(view.state, token)).toBe(false)
  })

  it('edits a secret as a new token, and removes its encryption', async () => {
    vaultKeys.value = keys
    const view = editor('a old b\n')
    select(view, 'old')
    await encryptSelectionIn(view)
    const token = /`([^`]+)`/.exec(view.state.doc.toString())![1]
    expect(await editSecretIn(view, token, 'new\nlines')).toBe(true)
    const next = /`([^`]+)`/.exec(view.state.doc.toString())![1]
    expect(next).not.toBe(token)
    expect(inlineFor(next)).toBe('new\nlines')
    expect(await decryptSecretIn(view, next)).toBe(true)
    expect(view.state.doc.toString()).toBe('a new\nlines b\n')
  })

  it('shows the token itself in source mode', async () => {
    vaultKeys.value = keys
    const view = editor('x secret y\n', 'source')
    select(view, 'secret')
    await encryptSelectionIn(view)
    expect(chips(view)).toEqual([])
    expect(view.dom.textContent).toContain('slate-enc:1:inline:')
  })

  it('is refused while locked and in front matter', async () => {
    const view = editor('---\ntags: [a]\n---\nbody\n')
    select(view, 'body')
    await expect(encryptSelectionIn(view)).rejects.toMatchObject({ code: 'locked' })
    vaultKeys.value = keys
    select(view, 'tags')
    await expect(encryptSelectionIn(view)).rejects.toMatchObject({ code: 'not-allowed' })
    expect(view.state.doc.toString()).toBe('---\ntags: [a]\n---\nbody\n')
  })
})
