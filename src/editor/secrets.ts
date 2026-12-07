/**
 * Inline secrets in the editor (docs/encryption.md §4.2, §9).
 *
 * A secret is an inline code span holding a token, and the buffer keeps it that
 * way: what is saved is always the token, so nothing here can leak plaintext to
 * the file. Live preview and rich text draw the span as a chip, which is atomic
 * like every other widget, so backspacing over one deletes the whole token
 * rather than one character of base64. Source mode shows the token itself.
 *
 *   - Locked: "Encrypted".
 *   - Unlocked: "••••••", and a menu to reveal, copy, edit or decrypt it.
 *   - Revealed: what it says, until hidden again or the vault locks.
 *
 * The menu is UI, which the editor never imports, so the chip asks for it with
 * an event the way the due-date chip does.
 */

import { type EditorState, StateEffect, StateField } from '@codemirror/state'
import { Decoration, type EditorView, WidgetType } from '@codemirror/view'
import type { VaultKeys } from '../core/crypto/keyring'
import { inlineFailure, inlineFor, openInline, sealSecret, sealSelection, vaultKeys } from '../core/sealed'

/** The whole span, backticks included, exactly as `crypto/note.ts` finds it. */
const SECRET_SPAN = /^`(slate-enc:\d+:inline:[0-9a-f]{8}:[A-Za-z0-9+/]+={0,2})`$/

/** The token in the inline code span `from`–`to`, if it is a secret. */
export function secretToken(state: EditorState, from: number, to: number): string | undefined {
  // A token is at least ~70 characters; anything shorter is ordinary code.
  if (to - from < 40 || state.doc.sliceString(from, from + 11) !== '`slate-enc:') return undefined
  return SECRET_SPAN.exec(state.doc.sliceString(from, to))?.[1]
}

/* ---------------------------------------------------------------- reveal */

const reveal = StateEffect.define<{ token: string; keys: VaultKeys | null }>()

/**
 * Secrets revealed in this editor, each with the keys it was revealed under:
 * one revealed before a lock stays hidden after the next unlock, without
 * anything having to listen for the lock.
 */
const revealedField = StateField.define<ReadonlyMap<string, VaultKeys>>({
  create: () => new Map(),
  update(value, tr) {
    let next: Map<string, VaultKeys> | undefined
    for (const e of tr.effects) {
      if (!e.is(reveal)) continue
      next ??= new Map(value)
      if (e.value.keys) next.set(e.value.token, e.value.keys)
      else next.delete(e.value.token)
    }
    return next ?? value
  },
})

export const secretsExtension = [revealedField]

/** Whether this transaction changed which secrets are revealed. */
export function revealChanged(trs: readonly { effects: readonly StateEffect<unknown>[] }[]): boolean {
  return trs.some((tr) => tr.effects.some((e) => e.is(reveal)))
}

export function isRevealed(state: EditorState, token: string): boolean {
  const keys = vaultKeys.peek()
  return !!keys && state.field(revealedField, false)?.get(token) === keys && inlineFor(token) !== undefined
}

/** Reveal a secret, decrypting it first if need be; or hide it again. */
export async function setRevealed(view: EditorView, token: string, on: boolean): Promise<void> {
  if (on) await openInline(token)
  view.dispatch({ effects: reveal.of({ token, keys: on ? vaultKeys.peek() : null }) })
}

/* ---------------------------------------------------------------- widget */

type ChipState = 'locked' | 'hidden' | 'shown' | 'broken'

export function secretDecoration(state: EditorState, token: string): Decoration {
  const keys = vaultKeys.peek()
  const shown = isRevealed(state, token)
  const chip: ChipState = !keys ? 'locked' : inlineFailure(token) ? 'broken' : shown ? 'shown' : 'hidden'
  return Decoration.replace({ widget: new SecretWidget(token, chip, shown ? inlineFor(token) : undefined) })
}

/** What the chip asks the shell for. The view travels with it, so a pop-out's chip acts on its own note. */
export interface SecretMenuRequest {
  x: number
  y: number
  token: string
  /** Where the chip is: a token pasted twice is two secrets saying the same thing. */
  pos: number
  view: EditorView
}

const LABEL: Record<ChipState, string> = {
  locked: 'Encrypted',
  hidden: '••••••',
  shown: '',
  broken: 'Can’t decrypt',
}

const TITLE: Record<ChipState, string> = {
  locked: 'Encrypted text — unlock the vault to read it',
  hidden: 'Encrypted text — click to reveal, copy or edit',
  shown: 'Encrypted text, revealed — click to hide, copy or edit',
  broken: 'This encrypted text can’t be decrypted',
}

class SecretWidget extends WidgetType {
  constructor(
    readonly token: string,
    readonly chip: ChipState,
    readonly text: string | undefined,
  ) {
    super()
  }

  eq(other: SecretWidget) {
    return other.token === this.token && other.chip === this.chip && other.text === this.text
  }

  toDOM(view: EditorView): HTMLElement {
    const el = document.createElement('span')
    el.className = 'cm-secret'
    el.dataset.state = this.chip
    el.setAttribute('role', 'button')
    el.setAttribute('tabindex', '-1')
    el.title = TITLE[this.chip]
    el.setAttribute('aria-label', this.chip === 'shown' ? `Encrypted text: ${this.text}` : TITLE[this.chip])
    el.draggable = false
    el.append(lockIcon(this.chip !== 'locked'))
    const label = document.createElement('span')
    label.className = 'cm-secret-text'
    label.textContent = this.chip === 'shown' ? (this.text ?? '') : LABEL[this.chip]
    el.append(label)
    // On mousedown, like the due chip, so the press never also lands as a
    // caret placement inside the widget.
    el.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return
      e.preventDefault()
      e.stopPropagation()
      const r = el.getBoundingClientRect()
      const detail: SecretMenuRequest = {
        x: r.left,
        y: r.bottom + 4,
        token: this.token,
        pos: view.posAtDOM(el),
        view,
      }
      dispatchEvent(new CustomEvent('slate:secret', { detail }))
    })
    return el
  }

  ignoreEvent() {
    return false
  }
}

/** A padlock, drawn rather than an emoji, so it matches the rest of the app's icons. */
function lockIcon(open: boolean): SVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', '13')
  svg.setAttribute('height', '13')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('class', 'cm-secret-icon')
  const body = document.createElementNS(ns, 'rect')
  for (const [k, v] of Object.entries({ x: '5', y: '11', width: '14', height: '10', rx: '2' })) body.setAttribute(k, v)
  const shackle = document.createElementNS(ns, 'path')
  shackle.setAttribute('d', open ? 'M8 11V7a4 4 0 0 1 7.5-2' : 'M8 11V7a4 4 0 0 1 8 0v4')
  for (const p of [body, shackle]) {
    p.setAttribute('fill', 'none')
    p.setAttribute('stroke', 'currentColor')
    p.setAttribute('stroke-width', '2')
    p.setAttribute('stroke-linecap', 'round')
    svg.append(p)
  }
  return svg
}

/* --------------------------------------------------------------- editing */

/** Where the span for `token` is in this document, nearest the chip that asked. */
export function findSecret(
  state: EditorState,
  token: string,
  near = 0,
): { from: number; to: number } | undefined {
  const span = `\`${token}\``
  const text = state.doc.toString()
  let best = -1
  for (let at = text.indexOf(span); at >= 0; at = text.indexOf(span, at + 1)) {
    if (best < 0 || Math.abs(at - near) < Math.abs(best - near)) best = at
  }
  return best < 0 ? undefined : { from: best, to: best + span.length }
}

/**
 * Encrypt the editor's selection in place. The buffer is only changed once the
 * token exists, and only if the text has not moved under it meanwhile.
 *
 * Throws `EncryptionError` (`locked`, or `not-allowed` with the reason).
 */
export async function encryptSelectionIn(view: EditorView): Promise<string> {
  const { state } = view
  const sel = state.selection.main
  const text = state.doc.toString()
  // Trailing whitespace stays outside the span: a selection that ran to the
  // end of a line would otherwise take the line break with it.
  let { from, to } = sel
  while (to > from && /\s/.test(text[to - 1])) to--
  while (from < to && /\s/.test(text[from])) from++
  const out = await sealSelection(text, from, to)
  if (view.state.doc.toString() !== text) throw new Error('The note changed while it was being encrypted. Try again.')
  const span = out.text.slice(out.from, out.to)
  view.dispatch({
    changes: { from, to, insert: span },
    selection: { anchor: from + span.length },
    userEvent: 'input.encrypt',
  })
  return text.slice(from, to)
}

/** Replace a secret with a new token saying `plain`. */
export async function editSecretIn(
  view: EditorView,
  token: string,
  plain: string,
  near?: number,
): Promise<boolean> {
  const span = await sealSecret(plain)
  const at = findSecret(view.state, token, near)
  if (!at) return false
  view.dispatch({
    changes: { from: at.from, to: at.to, insert: span },
    effects: isRevealed(view.state, token)
      ? reveal.of({ token: span.slice(1, -1), keys: vaultKeys.peek() })
      : [],
    userEvent: 'input.encrypt',
  })
  return true
}

/** Put a secret back as the plain text it says. */
export async function decryptSecretIn(view: EditorView, token: string, near?: number): Promise<boolean> {
  const plain = await openInline(token)
  const at = findSecret(view.state, token, near)
  if (!at) return false
  view.dispatch({ changes: { from: at.from, to: at.to, insert: plain }, userEvent: 'input.decrypt' })
  return true
}
