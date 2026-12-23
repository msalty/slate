/**
 * Live preview: markdown that looks rendered but *is* still markdown.
 *
 * The document in the buffer is always the exact text that gets written to the
 * .md file — nothing here transforms content. All it does is hide syntax
 * characters and swap a few spans for widgets, and it reveals the real syntax
 * the moment the caret enters a construct, so nothing is ever uneditable.
 *
 * That is the whole reason this approach was chosen over a document-model
 * WYSIWYG: there is no serialization step that could quietly rewrite the user's
 * file, so a round-trip is lossless by construction.
 *
 * Two modes share all of this:
 *
 *   - `live` reveals the source of whatever the caret is inside. You see
 *     `**bold**` while you are editing that word, and bold text everywhere else.
 *   - `rich` never reveals *formatting* syntax — emphasis, headings, quotes,
 *     list markers, checkboxes — so the note reads as a word processor
 *     document. Since the marks are atomic, backspacing over a hidden `## `
 *     removes the whole thing and the line becomes body text, which is how a
 *     rich-text editor behaves anyway.
 *
 * Rich mode still reveals *structural* source — link URLs, wikilink targets,
 * tables, rules — because those carry data with nowhere else to be edited.
 * Hiding them permanently would make parts of a note unreachable, which is a
 * worse sin than showing a bracket.
 */

import { syntaxTree } from '@codemirror/language'
import {
  type EditorState,
  type Range,
  RangeSet,
  StateEffect,
  StateField,
} from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view'
import type { SyntaxNode, SyntaxNodeRef } from '@lezer/common'
import {
  BulletWidget,
  CalloutFoldWidget,
  CalloutWidget,
  calloutBody,
  CheckboxWidget,
  CopyCodeWidget,
  DueChipWidget,
  EmbedWidget,
  HrWidget,
  PropertiesWidget,
  type PropertyRow,
  TableWidget,
  VarWidget,
  isDelimiterRow,
} from './widgets'
import { parseCallout } from './callout'
import { type FenceRenderer, fenceRendererFor } from './fences'
import { FenceWidget } from './fenceWidget'
import { FrameWidget } from './frameWidget'
import { findFrames } from '../core/frames'
import { findDue, isTagName, isTaskLine, resolveVars, scanVars, varText } from '../core/markdown'
import { frontmatterEnd, frontmatterLines, frontmatterOf } from './vars'
import { noteContext } from './context'
import { normalizeUri, scanUris } from './links'
import { resolveEmbed, resolveLinkFrom } from '../core/vault'
import { decodeLinkPath } from '../core/util'
import { escapePositions, splitWikiInner, unescapeWiki } from '../core/wikilink'
import { revision } from '../core/vault'
import { revealChanged, secretDecoration, secretToken } from './secrets'

import { previewMode } from './previewMode'
export { previewMode, type PreviewMode } from './previewMode'

const hidden = Decoration.replace({})
const underlined = Decoration.mark({ class: 'cm-underline' })
const highlighted = Decoration.mark({ class: 'cm-highlight' })

const lineDeco = (cls: string) => Decoration.line({ class: cls })

const H = [1, 2, 3, 4, 5, 6].map((n) => lineDeco(`cm-h${n}`))
const quoteLine = lineDeco('cm-quote')
const calloutTitle = Decoration.mark({ class: 'cm-callout-title' })
const codeLine = lineDeco('cm-codeblock')
const codeFirst = lineDeco('cm-codeblock cm-codeblock-first')
const codeLast = lineDeco('cm-codeblock cm-codeblock-last')
const tableLine = lineDeco('cm-table')
const taskDone = Decoration.mark({ class: 'cm-task-done' })

/** Marks whose only job is syntax; hidden unless the caret is in range. */
const MARK_NODES = new Set([
  'EmphasisMark',
  'StrongEmphasisMark',
  'StrikethroughMark',
  'CodeMark',
  'HeaderMark',
  'QuoteMark',
  'LinkMark',
  'WikiLinkMark',
  'SuperscriptMark',
  'SubscriptMark',
])

/**
 * Whether the editor has focus.
 *
 * Live preview reveals raw syntax wherever the caret is, which is right while
 * you're typing and wrong the moment you look away: a note whose first line is
 * a table would sit there showing pipes, because the caret starts at position 0
 * and never moved. Tracking focus lets an unfocused editor render everything.
 */
const setFocused = StateEffect.define<boolean>()

export const focusedField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setFocused)) return e.value
    return value
  },
})

export const focusWatcher = EditorView.focusChangeEffect.of((_state, focusing) =>
  setFocused.of(focusing),
)

/**
 * Seed that flag when the extensions are installed.
 *
 * `focusChangeEffect` only fires on a *change*, so switching editor mode while
 * the caret is in the note leaves a freshly configured field believing the
 * editor is unfocused — and an unfocused editor never reveals anything. The
 * dispatch is deferred because a plugin may not update the view it is being
 * constructed for.
 */
export const focusSeeder = ViewPlugin.fromClass(
  class {
    constructor(view: EditorView) {
      if (!view.hasFocus) return
      queueMicrotask(() => {
        if (view.dom.isConnected && view.hasFocus) view.dispatch({ effects: setFocused.of(true) })
      })
    }
  },
)

/**
 * Has the user actually done anything in this editor yet?
 *
 * Opening a note focuses it with the caret at position 0. That position is
 * legitimately "inside" a table or a bold span that starts the note, so reveal
 * on caret position alone would show raw pipes the instant a note whose first
 * line is a table is opened — never having been touched. Only a real user
 * event (a click, an arrow key, a keystroke) counts as editing.
 *
 * The table widget's own click-to-edit dispatch tags itself `select.pointer`
 * for exactly this reason.
 */
export const interactedField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    if (value) return true
    return (
      tr.isUserEvent('select') ||
      tr.isUserEvent('input') ||
      tr.isUserEvent('delete') ||
      tr.isUserEvent('move') ||
      tr.isUserEvent('undo') ||
      tr.isUserEvent('redo')
    )
  },
})

/**
 * True when the caret is in [from, to] and the user is actually working there.
 *
 * `kind` says what would be revealed: `format` is styling the toolbar can apply
 * and remove on its own, so rich mode keeps it hidden; `structure` is source
 * with nowhere else to be edited, revealed in both modes.
 */
function touched(
  state: EditorState,
  from: number,
  to: number,
  kind: 'format' | 'structure' = 'structure',
): boolean {
  if (kind === 'format' && state.facet(previewMode) === 'rich') return false
  if (!state.field(focusedField, false)) return false
  if (!state.field(interactedField, false)) return false
  for (const r of state.selection.ranges) {
    if (r.from <= to && r.to >= from) return true
  }
  return false
}

/**
 * True while the caret is inside the part of an embed that gets typed — the
 * target between `![[` and `]]`, or the URL between `](` and `)`.
 *
 * Rich mode deliberately keeps a finished embed a picture whatever the caret
 * is doing beside it (see the WikiEmbed branch), but an embed is not a picture
 * while it is being written. `![[` leaves the caret between the brackets, and
 * replacing the markup with a widget at the first character typed there takes
 * the target out from under the autocomplete: the range goes atomic, one
 * letter goes in, and there is no way to finish the name — which is what
 * "I can only type one character" looked like.
 *
 * The range checked is the target alone, never the whole node, so a caret
 * merely beside a finished embed still leaves a picture where the picture is.
 */
function composingEmbed(state: EditorState, from: number, to: number): boolean {
  // An empty target is legitimate — `![[]]` is exactly where typing starts —
  // but a node too short to hold one has nothing to type into.
  if (to < from) return false
  return touched(state, from, to)
}

/**
 * True when a caret — an empty selection, not a range — sits in [from, to].
 *
 * The difference matters for anything rich text renders as a value rather than
 * as syntax. A caret in a `$(client)` is somebody editing the name and needs
 * the source; a selection merely *covering* it is somebody selecting a
 * paragraph, and revealing every token it crosses would mean the words you see
 * highlighted are not the words you are about to copy.
 */
function caretIn(state: EditorState, from: number, to: number): boolean {
  if (!state.field(focusedField, false)) return false
  if (!state.field(interactedField, false)) return false
  return state.selection.ranges.some((r) => r.empty && r.from >= from && r.to <= to)
}

/** True when a selection range is on any line the node spans. */
function lineTouched(
  state: EditorState,
  from: number,
  to: number,
  kind: 'format' | 'structure' = 'structure',
): boolean {
  const a = state.doc.lineAt(from).from
  const b = state.doc.lineAt(to).to
  return touched(state, a, b, kind)
}

/**
 * True while the caret is on the underline of the setext heading ending at
 * `to` — in either mode, since the underline is being written, not formatted.
 */
function editingSetextUnderline(state: EditorState, to: number): boolean {
  const line = state.doc.lineAt(to)
  return touched(state, line.from, line.to)
}

const TAG_RE =/(^|[\s(>])(#[A-Za-z0-9_][A-Za-z0-9/_-]*)/g

/**
 * Inline styles the markdown parser has no node for: `<u>text</u>`, `==text==`.
 *
 * `d` for the group's own position: where the styled text starts is where the
 * regex found it, not wherever its first occurrence in the match happens to be
 * (in `<u>u</u>` that is the `u` of the tag).
 *
 * A highlight's `==` may not be one end of a longer run of `=`. A divider like
 * `===== IPSEC =====` is text, and read as a highlight it was worse than ugly:
 * `=====` is `==`, `=`, `==` — a highlight of one `=` that hid nothing in front
 * of it, and asking the editor to hide an empty range throws, which switched
 * off every rich-text mark in the note.
 */
const INLINE_EXTRAS: Array<[RegExp, Decoration]> = [
  [/<u>(.+?)<\/u>/dg, underlined],
  [/(?<!=)==(?![\s=])(.+?)(?<![\s=])==(?!=)/dg, highlighted],
]

function buildDecorations(view: EditorView): DecorationSet {
  const { state } = view
  const out: Array<Range<Decoration>> = []
  /*
   * Every hidden run goes through here. An empty one is skipped rather than
   * handed to CodeMirror, which throws on it — and an exception anywhere in
   * this function switches the whole plugin off, so one bad mark on one line
   * would leave the entire note as raw markdown (on screen as it scrolls into
   * view, and all at once when printed).
   */
  const hide = (from: number, to: number) => {
    if (to > from) out.push(hidden.range(from, to))
  }
  const ctx = state.facet(noteContext)
  const tree = syntaxTree(state)
  // Lines already given a block decoration, so nested nodes don't double up.
  const seenLines = new Set<number>()
  /*
   * Character ranges holding a callout's `[!type]` marker.
   *
   * CommonMark reads `[!warning]` as a shortcut link reference, so the generic
   * mark handling below would hide its brackets as link syntax — leaving a bare
   * `!warning` where the raw marker was meant to be revealed, and, worse,
   * putting a replace decoration *inside* the one that swaps the marker for its
   * icon. The marker is claimed here and skipped there.
   */
  const calloutMarks: Array<[number, number]> = []
  const inCalloutMark = (at: number) => calloutMarks.some(([a, b]) => at >= a && at < b)

  /*
   * Frontmatter, before anything else.
   *
   * A leading `---` block is genuinely ambiguous markdown: `date: 2026-09-12`
   * followed by `---` parses as a setext H1, so left alone the metadata renders
   * as a huge heading at the top of every note. Claiming these lines first —
   * and marking them seen — gives them a quiet properties-block look instead,
   * still fully editable.
   */
  const fmLines = frontmatterLines(state)
  const fmEnd = frontmatterEnd(state, fmLines)
  /*
   * Parsed at most once per build, and only if a `$(...)` is actually found in
   * what is on screen — which in most notes is never.
   */
  let parsed: ReturnType<typeof frontmatterOf> | undefined
  const properties = () => (parsed ??= frontmatterOf(state, fmLines))
  /*
   * An address with `$(case)` in it is the same idea as one in a sentence, and
   * the one place it has to work even while the note is only being read: a
   * link is followed, not copied, so a token left in it goes nowhere.
   */
  const withProperties = (url: string) =>
    fmLines.length && url.includes('$(') ? resolveVars(url, properties()) : url
  for (const n of fmLines) {
    const line = state.doc.line(n)
    seenLines.add(line.from)
    const cls =
      n === fmLines[0]
        ? 'cm-frontmatter cm-frontmatter-first'
        : n === fmLines[fmLines.length - 1]
          ? 'cm-frontmatter cm-frontmatter-last'
          : 'cm-frontmatter'
    out.push(lineDeco(cls).range(line.from))
  }

  /*
   * Table source lines, from the same scan that drives the rendered widget.
   * Claiming them here keeps the tree walk from also styling them, and
   * monospaces the pipes while the caret is inside so columns line up.
   */
  const rich = state.facet(previewMode) === 'rich'
  for (const t of findTables(state)) {
    const first = state.doc.line(t.fromLine)
    const last = state.doc.line(t.toLine)
    const editing = !rich && touched(state, first.from, last.to)
    for (let n = t.fromLine; n <= t.toLine; n++) {
      const line = state.doc.line(n)
      seenLines.add(line.from)
      if (editing) out.push(tableLine.range(line.from))
    }
  }

  /*
   * A fence that is being shown as its drawing is not also a code block: the
   * whole of it is replaced (see `fenceField`), and block styling and a copy
   * button on lines nobody can see would be decorations inside a replaced
   * range. With the caret in it, it is a code block like any other.
   */
  for (const f of findFences(state)) {
    if (touched(state, f.from, f.to)) continue
    for (let n = f.fromLine; n <= f.toLine; n++) seenLines.add(state.doc.line(n).from)
  }

  for (const { from: vFrom, to: vTo } of view.visibleRanges) {
    tree.iterate({
      from: vFrom,
      to: vTo,
      enter: (node: SyntaxNodeRef) => {
        const name = node.name

        /*
         * Nothing inside the frontmatter is markdown, whatever the parser
         * makes of it. Its opening `---` reads as a horizontal rule and was
         * drawn as one, across the top of the block; its closing `---` reads
         * as the underline of a setext heading and was hidden as one, leaving
         * an empty band where the end of the block should be. The lines are
         * styled above, and the list that stands in for them is the
         * frontmatter field's.
         */
        if (fmEnd >= 0 && node.to <= fmEnd && node.from < fmEnd && name !== 'Document') return false

        /*
         * ---- inline secrets ----------------------------------------------
         * A code span holding a token is a chip in both modes, whatever the
         * caret does: its base64 is nothing anybody edits by hand, and the
         * chip's own menu is the way in (editor/secrets.ts).
         */
        if (name === 'InlineCode') {
          const token = secretToken(state, node.from, node.to)
          if (token) {
            out.push(secretDecoration(state, token).range(node.from, node.to))
            return false
          }
        }

        /* ---- headings ------------------------------------------------ */
        const atx = /^ATXHeading([1-6])$/.exec(name) ?? /^SetextHeading([1-2])$/.exec(name)
        /*
         * A setext heading is announced by its underline, and the underline is
         * still being typed while the caret is on it. A single `-` under a line
         * of text already parses as one — the first keystroke of a list item, or
         * of a `---` rule, turned the line above into a heading and, in rich
         * text, hid the dash just typed. While the caret is on the underline it
         * is left as the text it is; moving off it makes it the heading.
         */
        if (atx && name.startsWith('Setext') && editingSetextUnderline(state, node.to)) return
        if (atx) {
          const line = state.doc.lineAt(node.from)
          if (!seenLines.has(line.from)) {
            seenLines.add(line.from)
            out.push(H[Number(atx[1]) - 1].range(line.from))
          }
          return
        }

        /* ---- blockquote, and the callout it may be --------------------- */
        if (name === 'Blockquote') {
          const starts: number[] = []
          for (let p = node.from; p <= node.to; ) {
            const line = state.doc.lineAt(p)
            starts.push(line.from)
            if (line.to >= node.to) break
            p = line.to + 1
          }

          const first = state.doc.lineAt(node.from)
          const callout = parseCallout(first.text)

          if (!callout) {
            for (const at of starts) {
              if (seenLines.has(at)) continue
              seenLines.add(at)
              out.push(quoteLine.range(at))
            }
            return
          }

          /*
           * A callout is a blockquote wearing a colour, so it is decorated as
           * one — same line-by-line walk, a different class. Nothing about the
           * text changes, which is what keeps the file a plain blockquote that
           * any other renderer will still show.
           *
           * Folded, the head line is the whole of the box: the lines under it
           * are replaced by the field above and never drawn, so the head has to
           * carry both edges or the callout would end in an open corner.
           */
          const folded = calloutFolded(state, first.to)
          const base = `cm-callout cm-callout-${callout.spec.kind}`
          starts.forEach((at, i) => {
            if (seenLines.has(at)) return
            seenLines.add(at)
            if (folded && i > 0) return
            const edges =
              (i === 0 ? ' cm-callout-first' : '') +
              (folded || i === starts.length - 1 ? ' cm-callout-last' : '')
            out.push(lineDeco(base + edges).range(at))
          })

          /*
           * The marker becomes the icon — but only while the caret is
           * elsewhere. The type is structure, not formatting: it is data with
           * nowhere else to be edited (there is no picker for it), so both
           * modes hand back the raw `[!warning]` when you put the caret on its
           * line, exactly as they do for a link's URL.
           */
          const markFrom = first.from + callout.markerFrom
          const markTo = Math.min(first.from + callout.markerTo, first.to)
          calloutMarks.push([markFrom, markTo])

          if (!lineTouched(state, first.from, first.to)) {
            const from = markFrom
            const to = markTo
            out.push(
              Decoration.replace({
                widget: new CalloutWidget(
                  callout.spec.icon,
                  callout.title ? '' : callout.spec.label,
                  folded,
                  starts.length > 1,
                ),
              }).range(from, to),
            )
            if (callout.title && to < first.to) out.push(calloutTitle.range(to, first.to))
          }
          return
        }

        /* ---- fenced code --------------------------------------------- */
        if (name === 'FencedCode' || name === 'CodeBlock') {
          const firstLine = state.doc.lineAt(node.from).number
          const lastLine = state.doc.lineAt(Math.max(node.from, node.to - 1)).number
          let styledFirst = false
          for (let n = firstLine; n <= lastLine; n++) {
            const line = state.doc.line(n)
            if (seenLines.has(line.from)) continue
            seenLines.add(line.from)
            const deco = n === firstLine ? codeFirst : n === lastLine ? codeLast : codeLine
            if (n === firstLine) styledFirst = true
            out.push(deco.range(line.from))
          }
          /*
           * The copy button, at the end of the opening fence — which is where
           * the top right corner of the block is, since the fence itself is
           * hidden and the line is left holding only the language name.
           *
           * A point widget rather than a replacement, the same shape as the due
           * chip appended to a task line, so it adds nothing to the document
           * and CodeMirror's height map is untouched (the CSS floats it out of
           * flow). Only for a *fenced* block that got its own styling: an
           * indented code block has no fence line to hang it on, and a block
           * already claimed by an enclosing callout has no positioned corner
           * for it to sit in.
           */
          if (styledFirst && name === 'FencedCode' && lastLine > firstLine) {
            out.push(
              Decoration.widget({ widget: new CopyCodeWidget(rich), side: 1 }).range(
                state.doc.line(firstLine).to,
              ),
            )
          }
          return
        }

        /* ---- horizontal rule ------------------------------------------ */
        if (name === 'HorizontalRule') {
          if (!lineTouched(state, node.from, node.to))
            out.push(Decoration.replace({ widget: new HrWidget() }).range(node.from, node.to))
          return
        }

        /* ---- list markers ---------------------------------------------- */
        if (name === 'ListMark') {
          const line = state.doc.lineAt(node.from)
          if (lineTouched(state, node.from, node.to, 'format')) return
          const rest = line.text.slice(node.to - line.from)
          // A task's own checkbox is the marker; a literal dash beside it is
          // noise, so it goes entirely.
          if (/^\s*\[[ xX]\]/.test(rest)) {
            hide(node.from, Math.min(node.to + 1, line.to))
            return
          }
          // Ordered lists keep their numbers; unordered ones get a real bullet.
          if (/^[-*+]$/.test(state.doc.sliceString(node.from, node.to))) {
            out.push(
              Decoration.replace({ widget: new BulletWidget() }).range(node.from, node.to),
            )
          }
          return
        }

        /* ---- task checkboxes ------------------------------------------ */
        if (name === 'TaskMarker') {
          const raw = state.doc.sliceString(node.from, node.to)
          const checked = /x/i.test(raw)
          if (!touched(state, node.from - 1, node.to + 1, 'format')) {
            out.push(
              Decoration.replace({ widget: new CheckboxWidget(checked, state.readOnly) }).range(
                node.from,
                node.to,
              ),
            )
          }
          if (checked) {
            const line = state.doc.lineAt(node.from)
            if (node.to + 1 < line.to) out.push(taskDone.range(node.to + 1, line.to))
          }
          return
        }

        /* ---- wikilinks ------------------------------------------------ */
        if (name === 'WikiLink') {
          const raw = state.doc.sliceString(node.from, node.to)
          const inner = raw.slice(2, -2)
          /*
           * `[[Note#Costs]]`: the note is the target, the heading is where in
           * it to land, and a `#` inside the heading — `[[Notes#C# bindings]]`
           * — stays part of it. Read by the same splitter the index uses, so
           * an escaped `[[C\# Notes]]` is one note here too, and not the note
           * `C`; carried on the element because the click handler has nothing
           * else to work from. `head` is the text before the `|` as written,
           * escapes and all, which is the length there is to hide.
           */
          const { target, anchor = '', alias, head: targetPart } = splitWikiInner(inner)
          /*
           * `[[#Costs]]` — an anchor with no note in front of it is a heading
           * in this one. It always resolves, because the note it points at is
           * the note it is written in, so it is never drawn as broken.
           */
          const resolved = target ? resolveLinkFrom(target, ctx.path) : anchor ? ctx.path : undefined
          const open = node.from + 2
          const close = node.to - 2
          const active = touched(state, node.from, node.to)

          if (!active) {
            // Hide the brackets and, when there is an alias, the target too.
            hide(node.from, open)
            hide(close, node.to)
            /*
             * And the backslashes that escape whatever is shown — the name when
             * there is no display text, the display text when there is — so the
             * link reads as `C# Notes` or `Status [draft]` and not with its
             * escapes in. They come back with the brackets when the caret is in
             * the link.
             */
            const shownFrom = alias !== undefined ? open + targetPart.length + 1 : open
            const shown = state.doc.sliceString(shownFrom, close)
            if (alias !== undefined) {
              hide(open, shownFrom)
            }
            for (const i of escapePositions(shown)) {
              hide(shownFrom + i, shownFrom + i + 1)
            }
          }
          const textFrom = !active && alias !== undefined ? open + targetPart.length + 1 : open
          if (textFrom < close) {
            out.push(
              Decoration.mark({
                class: resolved ? 'cm-wikilink' : 'cm-wikilink cm-wikilink-broken',
                attributes: {
                  'data-wikilink': target,
                  ...(anchor ? { 'data-anchor': anchor } : {}),
                  'data-exists': resolved ? '1' : '0',
                  title: !resolved
                    ? `Create "${target}"`
                    : !anchor
                      ? resolved
                      : target
                        ? `${resolved} — ${anchor}`
                        : `${anchor} — in this note`,
                },
              }).range(textFrom, close),
            )
          }
          return
        }

        /* ---- wikilink embeds ------------------------------------------ */
        if (name === 'WikiEmbed') {
          // 'format' so rich mode never swaps a picture for its markdown: a
          // caret landing beside an image is someone about to type next to it,
          // and there is nothing in `![[img.png|400]]` the rich editor cannot
          // do with the resize handle and the delete key. An embed being typed
          // is the exception, in every mode — see `composingEmbed`.
          if (touched(state, node.from, node.to, 'format')) return
          // `![[` … `]]`
          if (composingEmbed(state, node.from + 3, node.to - 2)) return
          const raw = state.doc.sliceString(node.from, node.to)
          const inner = raw.slice(3, -2)
          // Not split at `#`: an embed names a file, and a file can be
          // `C# notes.pdf`, written `![[C\# notes.pdf]]`.
          const { head, alias: sizePart } = splitWikiInner(inner)
          const target = unescapeWiki(head.trim())
          const width = sizePart && /^\d+$/.test(sizePart.trim()) ? Number(sizePart) : undefined
          out.push(
            Decoration.replace({
              widget: new EmbedWidget({
                // An embed names a file the same way a link names an address,
                // so a property is as welcome in one as in the other.
                path: resolveEmbed(withProperties(target), ctx.path),
                label: target,
                width,
                alt: sizePart && !width ? sizePart : '',
              }),
              block: false,
            }).range(node.from, node.to),
          )
          return
        }

        /* ---- markdown images ------------------------------------------ */
        if (name === 'Image') {
          if (touched(state, node.from, node.to, 'format')) return
          const raw = state.doc.sliceString(node.from, node.to)
          // The address, between `](` and the closing paren — typed by hand,
          // so the same rule as a wikilink embed's target applies to it.
          const urlAt = raw.indexOf('](')
          if (urlAt >= 0 && composingEmbed(state, node.from + urlAt + 2, node.to - 1)) return
          const m = /^!\[([^\]]*)\]/.exec(raw)
          if (!m) return
          // From the parser, for the reason the link above takes it from there:
          // a `)` inside the address is the address's, not the end of it.
          const urlNode = linkDestination(state, node.node)
          // No address yet — an embed still being typed out, `![[IMG` on its
          // way to being a picture. Nothing to draw, and drawing it would take
          // the half-written target out from under the autocomplete.
          if (!urlNode) return
          let url = state.doc.sliceString(urlNode.from, urlNode.to)
          if (url.startsWith('<') && url.endsWith('>')) url = url.slice(1, -1)
          const [rawClean, width] = splitWidth(url)
          const clean = withProperties(rawClean)
          const external = /^(https?|data):/i.test(clean)
          out.push(
            Decoration.replace({
              widget: new EmbedWidget({
                path: external ? undefined : resolveEmbed(decodeLinkPath(clean), ctx.path),
                href: external ? clean : undefined,
                label: decodeLinkPath(clean) || m[1],
                width,
                alt: m[1],
              }),
              block: false,
            }).range(node.from, node.to),
          )
          return
        }

        /* ---- markdown links: the label becomes the clickable thing ---- */
        if (name === 'Link') {
          const raw = state.doc.sliceString(node.from, node.to)
          const m = /^\[([^\]\n]*)\]/.exec(raw)
          if (!m) return
          /*
           * The address comes from the parser, not from a second regex over
           * the same text.
           *
           * The regex this replaced ended the URL at the first `)`, which is
           * wrong for every address holding balanced parentheses — a
           * `(disambiguation)` on Wikipedia, and `?TID=$(case)` here. It sent
           * clicks to a URL a character short of the truth while the note went
           * on showing the whole thing. CommonMark allows those parens and the
           * parser already gets them right.
           */
          const urlNode = linkDestination(state, node.node)
          let url = urlNode ? state.doc.sliceString(urlNode.from, urlNode.to) : ''
          if (url.startsWith('<') && url.endsWith('>')) url = url.slice(1, -1)
          const from = node.from + 1
          const to = from + m[1].length
          /*
           * `[the section](#the-section)` is a heading in this note. It goes
           * where `[[#The section]]` goes, by the same road: a wikilink with
           * no note in front of its anchor.
           */
          if (url.startsWith('#') && url.length > 1) {
            const anchor = decodeLinkPath(url.slice(1))
            if (to > from) {
              out.push(
                Decoration.mark({
                  class: 'cm-uri',
                  attributes: { 'data-wikilink': '', 'data-anchor': anchor, 'data-exists': '1', title: `${anchor} — in this note` },
                }).range(from, to),
              )
            }
            return
          }
          const href = normalizeUri(withProperties(url))
          if (!href) return
          if (to > from) {
            out.push(
              Decoration.mark({
                class: 'cm-uri',
                attributes: { 'data-href': href, title: href },
              }).range(from, to),
            )
          }
          return
        }

        /* ---- inline links: hide the URL machinery --------------------- */
        if (name === 'URL' || name === 'LinkTitle') {
          const parent = node.node.parent
          if (parent && (parent.name === 'Link' || parent.name === 'Image')) {
            /*
             * Only the address is machinery. An email or `www.` address typed
             * as the link's *text* is a URL node too — GFM autolinks it inside
             * the brackets — and hiding every URL under a link hid the label:
             * `[jane@example.com](mailto:jane@example.com)` went blank the
             * moment the dot went in.
             */
            // A title (`"My Title"`) is always machinery; only a URL can be
            // the label's own address instead.
            if (name === 'URL' && linkDestination(state, parent)?.from !== node.from) return
            if (!touched(state, parent.from, parent.to)) hide(node.from, node.to)
            return
          }
          // A bare URL the markdown parser autolinked for us. It is the one
          // the textual scan below deliberately skips — that scan avoids
          // anything the parser has already claimed — so it gets its mark here.
          if (name === 'URL') {
            const href = normalizeUri(withProperties(state.doc.sliceString(node.from, node.to)))
            if (href) {
              out.push(
                Decoration.mark({
                  class: 'cm-uri',
                  attributes: { 'data-href': href, title: href },
                }).range(node.from, node.to),
              )
            }
          }
          return
        }

        /* ---- generic syntax marks -------------------------------------- */
        if (MARK_NODES.has(name)) {
          // A callout's marker is not link syntax, however much it looks it.
          if (inCalloutMark(node.from)) return
          const parent = node.node.parent
          const scopeFrom = parent ? parent.from : node.from
          const scopeTo = parent ? parent.to : node.to
          /*
           * Link brackets are structure: the URL they hide has to be reachable.
           *
           * So is a code fence, for the same reason. The language on it — the
           * whole of whether a block is syntax highlighted — is written into
           * the opening fence and nowhere else, and there is no picker for it.
           * A permanently hidden fence leaves a block you cannot label, cannot
           * see the ends of, and cannot get the caret past without counting
           * lines. Inline code's backticks stay formatting: they carry nothing.
           */
          const kind =
            name === 'LinkMark' ||
            name === 'WikiLinkMark' ||
            (name === 'CodeMark' && parent?.name === 'FencedCode')
              ? 'structure'
              : 'format'
          const reveal =
            (name === 'HeaderMark' &&
              parent?.name.startsWith('Setext') &&
              editingSetextUnderline(state, parent.to)) ||
            (name === 'HeaderMark' || name === 'QuoteMark'
              ? lineTouched(state, scopeFrom, scopeTo, kind)
              : touched(state, scopeFrom, scopeTo, kind))
          if (reveal) return
          // A HeaderMark swallows the space that follows it, so the heading
          // text doesn't start with a stray indent once the "#" is hidden.
          let to = node.to
          if (name === 'HeaderMark' && state.doc.sliceString(to, to + 1) === ' ') to += 1
          if (name === 'QuoteMark' && state.doc.sliceString(to, to + 1) === ' ') to += 1
          if (to > node.from) hide(node.from, to)
        }
      },
    })

    /*
     * Underline and highlight.
     *
     * Neither is CommonMark, so the parser knows nothing about them and they
     * are matched textually, like hashtags below. Underline is the `<u>` HTML
     * markdown passes through — the only way to write one at all — and it is
     * what the toolbar's U button produces.
     */
    for (let p = vFrom; p <= vTo; ) {
      const line = state.doc.lineAt(p)
      // A setext underline (`====`) is a heading marker, not a highlight.
      const setext = /^[=]+$/.test(line.text.trim())
      for (const [re, deco] of INLINE_EXTRAS) {
        if (deco === highlighted && setext) continue
        re.lastIndex = 0
        let m: RegExpExecArray | null
        while ((m = re.exec(line.text))) {
          const from = line.from + m.index
          const to = from + m[0].length
          if (isInsideCodeOrLink(tree.resolveInner(from + 1, 1))) continue
          if (touched(state, from, to, 'format')) continue
          const innerFrom = line.from + (m.indices?.[1]?.[0] ?? m.index + m[0].indexOf(m[1]))
          hide(from, innerFrom)
          out.push(deco.range(innerFrom, innerFrom + m[1].length))
          hide(innerFrom + m[1].length, to)
        }
      }
      if (line.to >= vTo) break
      p = line.to + 1
    }

    /*
     * Bare URLs, mailto:, tel:, ssh: — anything the platform can open.
     *
     * Textual for the same reason hashtags are: the markdown parser autolinks
     * only a subset of what turns up in a note, and every one of them is worth
     * a tap.
     */
    for (let p = vFrom; p <= vTo; ) {
      const line = state.doc.lineAt(p)
      for (const u of scanUris(line.text, line.from)) {
        const node = tree.resolveInner(u.from + 1, 1)
        if (isInsideCodeOrLink(node)) continue
        const href = normalizeUri(withProperties(u.url))
        if (!href) continue
        out.push(
          Decoration.mark({
            class: 'cm-uri',
            attributes: { 'data-href': href, title: href },
          }).range(u.from, u.to),
        )
      }
      if (line.to >= vTo) break
      p = line.to + 1
    }

    /*
     * Task due dates.
     *
     * Textual, like the tags below: `📅 2026-09-04` is a convention, not
     * markdown, so the parser has no node for it.
     *
     * The marker reveals its source only when the caret is inside the marker
     * itself, rather than anywhere on the line. Line-level reveal is right for
     * syntax you edit by typing, and wrong here — it would take the chip away
     * the moment you put the caret in the task you wanted to date. The chip is
     * atomic, so getting the caret inside one takes deliberate aim, which is
     * the correct amount of effort for hand-editing a date that has a picker.
     */
    for (let p = vFrom; p <= vTo; ) {
      const line = state.doc.lineAt(p)
      if (isTaskLine(line.text)) {
        const due = findDue(line.text)
        if (due) {
          const from = line.from + due.from
          const to = line.from + due.to
          if (!touched(state, from, to)) {
            out.push(
              Decoration.replace({ widget: new DueChipWidget(due.date) }).range(from, to),
            )
          }
        } else if (lineTouched(state, line.from, line.to)) {
          out.push(
            Decoration.widget({ widget: new DueChipWidget(undefined), side: 1 }).range(line.to),
          )
        }
      }
      if (line.to >= vTo) break
      p = line.to + 1
    }

    /* ---- hashtags: not a markdown construct, so matched textually ---- */
    for (let p = vFrom; p <= vTo; ) {
      const line = state.doc.lineAt(p)
      TAG_RE.lastIndex = 0
      let m: RegExpExecArray | null
      while ((m = TAG_RE.exec(line.text))) {
        const from = line.from + m.index + m[1].length
        const to = from + m[2].length
        // Skip anything the markdown parser already claimed (code, links, URLs).
        const node = tree.resolveInner(from + 1, 1)
        if (isInsideCodeOrLink(node, true)) continue
        if (!isTagName(m[2].slice(1))) continue
        out.push(Decoration.mark({ class: 'cm-tag', attributes: { 'data-tag': m[2].slice(1) } }).range(from, to))
      }
      if (line.to >= vTo) break
      p = line.to + 1
    }

    /*
     * `$(property)` — a value from the note's own frontmatter.
     *
     * Textual, like the hashtags above, and bounded the same way: only a key
     * this note actually declares is touched. `$(pwd)` in a note with no `pwd`
     * property stays the four characters somebody typed, because a shell
     * command in a sentence is not a variable — and a note with no frontmatter
     * at all has nothing here to do.
     *
     * The block itself is skipped: `greeting: Hello $(name)` is metadata being
     * written, not prose being read, and a property quoting another one is a
     * knot nobody asked for.
     */
    if (fmLines.length) {
      for (let p = Math.max(vFrom, fmEnd + 1); p <= vTo; ) {
        const line = state.doc.lineAt(p)
        for (const v of scanVars(line.text, line.from)) {
          const data = properties()
          if (!(v.key in data)) continue
          if (isLiteralHere(tree.resolveInner(v.from + 1, 1))) continue
          /*
           * Structure, not formatting: the key has to stay reachable, so the
           * caret reveals the token in rich text as well as in live preview.
           *
           * In rich text it takes a caret, though, not any selection that
           * happens to cross it. Selecting a paragraph to copy it is not
           * editing the names inside it, and a selection that showed tokens
           * where the page shows values would be highlighting one thing and
           * copying another. Live preview reveals on either, because there the
           * source is the thing being worked on.
           */
          if (rich ? caretIn(state, v.from, v.to) : touched(state, v.from, v.to)) continue
          out.push(
            Decoration.replace({
              widget: new VarWidget(v.key, varText(data[v.key]), rich),
            }).range(v.from, v.to),
          )
        }
        if (line.to >= vTo) break
        p = line.to + 1
      }
    }
  }

  return RangeSet.of(out, true)
}

/**
 * Where a `$(key)` is left as the text somebody typed.
 *
 * Inline code, because that is how the syntax is written *about* — a note
 * explaining `$(client)` has to be able to say it — and an address, because
 * the address is resolved where it is followed rather than where it is shown.
 *
 * A fenced block is deliberately not on the list. A block is a thing you copy
 * out and run, and a command with the host and the case number already in it
 * is the whole reason for wanting a property in one.
 */
function isLiteralHere(node: { name: string; parent: unknown } | null): boolean {
  let n = node as { name: string; parent: unknown } | null
  let depth = 0
  while (n && depth++ < 12) {
    if (n.name === 'InlineCode' || n.name === 'URL' || n.name === 'Link' || n.name === 'WikiLink')
      return true
    n = n.parent as { name: string; parent: unknown } | null
  }
  return false
}

/**
 * The address of a markdown link or image: the URL after its `(`.
 *
 * Not its first URL. An email or `www.` address typed as the link's text is
 * one too — GFM autolinks it inside the brackets — so the first URL of
 * `[jane@example.com](mailto:jane@example.com)` is the label, and taking it
 * sent the click to the wrong place while the label itself was hidden.
 */
export function linkDestination(state: EditorState, link: SyntaxNode): SyntaxNode | null {
  let open = false
  for (let c = link.firstChild; c; c = c.nextSibling) {
    if (c.name === 'LinkMark' && state.doc.sliceString(c.from, c.to) === '(') open = true
    else if (open && c.name === 'URL') return c
  }
  return null
}

/**
 * Is this position inside something the markdown parser has already claimed?
 *
 * `orHeading` is what separates the two textual scanners that use this. A `#`
 * inside a heading is the heading's own marker, never a hashtag, so the tag
 * scan excludes headings — but a `<u>` or `==` inside a heading is ordinary
 * formatting and has to keep working, so the inline-extras scan does not.
 */
function isInsideCodeOrLink(
  node: { name: string; parent: unknown } | null,
  orHeading = false,
): boolean {
  let n = node as { name: string; parent: unknown } | null
  let depth = 0
  while (n && depth++ < 12) {
    if (
      n.name === 'InlineCode' ||
      n.name === 'FencedCode' ||
      n.name === 'CodeBlock' ||
      n.name === 'CodeText' ||
      n.name === 'URL' ||
      n.name === 'Link' ||
      n.name === 'WikiLink' ||
      n.name === 'WikiEmbed'
    )
      return true
    if (orHeading && /^ATXHeading[1-6]$/.test(n.name)) return true
    n = n.parent as { name: string; parent: unknown } | null
  }
  return false
}

function splitWidth(url: string): [string, number | undefined] {
  const m = /^(.*?)#w=(\d+)$/.exec(url)
  return m ? [m[1], Number(m[2])] : [url, undefined]
}

/**
 * The plugin. Decorations rebuild on document/selection/viewport changes, and
 * additionally when the vault index changes — a link that was broken becomes
 * live the moment its target note is created in another pane.
 */
/** The vault changed under an open editor: what its widgets show may have too. */
const vaultChanged = StateEffect.define<null>()

export const livePreview = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet
    private lastRevision = revision.value
    private dispose: () => void

    constructor(view: EditorView) {
      this.decorations = buildDecorations(view)
      this.dispose = revision.subscribe(() => {
        if (revision.value === this.lastRevision) return
        this.lastRevision = revision.value
        /*
         * Defer: we may be inside another component's render pass. And go
         * through a transaction rather than assigning the decorations here:
         * a set assigned outside an update is only drawn at the next one, so
         * a chip whose secret the vault just unlocked went on saying
         * "Encrypted" until somebody happened to click.
         */
        queueMicrotask(() => {
          if (view.dom.isConnected) view.dispatch({ effects: vaultChanged.of(null) })
        })
      })
    }

    update(u: ViewUpdate) {
      if (
        u.docChanged || u.selectionSet || u.viewportChanged || u.focusChanged ||
        syntaxTree(u.startState) !== syntaxTree(u.state) || revealChanged(u.transactions) ||
        u.transactions.some((tr) => tr.effects.some((e) => e.is(vaultChanged)))
      ) {
        this.decorations = buildDecorations(u.view)
      }
    }

    destroy() {
      this.dispose()
    }
  },
  {
    decorations: (v) => v.decorations,
    provide: (plugin) =>
      EditorView.atomicRanges.of((view) => {
        const p = view.plugin(plugin)
        return p ? atomsOf(p.decorations) : Decoration.none
      }),
  },
)

/**
 * The decorations the caret has to treat as one unit: hidden markup and the
 * widgets drawn in place of text — what is not on screen as letters.
 *
 * Not the marks. A mark only colours text that is still there to be read, and
 * an atomic one is a single character as far as the caret is concerned: the
 * arrows jumped over a whole link name or tag, and Backspace at the end of one
 * took all of it, so a typo in `[[2026 December Expensse]]` or `#expensse`
 * could only be fixed by typing the thing again from nothing.
 *
 * Kept per set, so the filter runs once for each rebuild and not once for
 * every caret movement that asks.
 */
const atomCache = new WeakMap<DecorationSet, DecorationSet>()
function atomsOf(decorations: DecorationSet): DecorationSet {
  let atoms = atomCache.get(decorations)
  if (!atoms) {
    atoms = decorations.update({ filter: (_from, _to, value) => value.point })
    atomCache.set(decorations, atoms)
  }
  return atoms
}

/* -------------------------------------------------------------- callouts */

/**
 * Callouts that are folded, and the body each one is hiding.
 *
 * A StateField rather than part of the plugin above, for the same reason the
 * table is one: replacing a range that spans line breaks is not something a
 * view plugin may do. It is also the right home for it — the fold is a property
 * of the *document*, since it lives in the `-` after the marker, so every view
 * onto that document folds the same way without being told.
 *
 * A whole-document line scan on each change, like the table scan below it. The
 * gate is a substring test that almost every line fails immediately.
 */
function foldedCallouts(state: EditorState): Array<{ from: number; to: number; lines: number }> {
  const out: Array<{ from: number; to: number; lines: number }> = []
  const total = state.doc.lines
  for (let n = 1; n <= total; n++) {
    const line = state.doc.line(n)
    if (!line.text.includes('[!')) continue
    if (parseCallout(line.text)?.fold !== '-') continue
    // Nothing underneath is nothing to fold: a one-line callout keeps its
    // chevron off and its `-` does nothing until it has a body.
    const body = calloutBody(state, line.to)
    if (!body) continue
    n = state.doc.lineAt(body.to).number
    /*
     * Never fold a selection out of sight. A fold that swallowed the caret
     * would be text you could type into and not see, and Select All reaches
     * in here even though the range is otherwise atomic.
     *
     * The chevron keeps its side of this bargain by moving a caret out of the
     * body before it writes the marker, so clicking it from inside a callout
     * folds rather than silently doing nothing. See `calloutBody` in widgets.
     */
    if (touched(state, body.from + 1, body.to)) continue
    out.push(body)
  }
  return out
}

function buildCalloutFolds(state: EditorState): DecorationSet {
  return RangeSet.of(
    foldedCallouts(state).map((f) =>
      Decoration.replace({ widget: new CalloutFoldWidget(f.lines) }).range(f.from, f.to),
    ),
    true,
  )
}

export const calloutFoldField = StateField.define<DecorationSet>({
  create: buildCalloutFolds,
  update(value, tr) {
    const focusChanged = tr.effects.some((e) => e.is(setFocused))
    if (!tr.docChanged && !tr.selection && !tr.reconfigured && !focusChanged)
      return value.map(tr.changes)
    return buildCalloutFolds(tr.state)
  },
  provide: (f) => [
    EditorView.decorations.from(f),
    // Folded means folded: the caret does not stop inside lines nobody can see.
    EditorView.atomicRanges.of((view) => view.state.field(f, false) ?? Decoration.none),
  ],
})

/** Whether the callout whose head line ends here has its body folded away. */
function calloutFolded(state: EditorState, headTo: number): boolean {
  const set = state.field(calloutFoldField, false)
  if (!set) return false
  let hit = false
  set.between(headTo, headTo, (from) => {
    if (from === headTo) hit = true
  })
  return hit
}

/**
 * Rendered tables.
 *
 * This has to be a StateField rather than part of the plugin above: replacing a
 * range that spans line breaks is a block decoration, and CodeMirror only
 * accepts those from state, never from a view plugin. (Getting that wrong
 * doesn't degrade — it throws and takes the whole editor down.)
 *
 * Scanning the full document is fine here: tables are found from the syntax
 * tree, which is incremental, and notes are small. On a document large enough
 * that the parser hasn't finished, the unparsed tail simply shows its source
 * until parsing catches up.
 */
interface TableBlock {
  fromLine: number
  toLine: number
}

/**
 * Find GFM pipe tables by scanning lines.
 *
 * This deliberately does not use the syntax tree. @lezer/markdown drops a table
 * whose delimiter row has any trailing whitespace — a single trailing space is
 * enough — and silently reparses the whole thing as paragraph text. Trailing
 * spaces are legal GFM and turn up constantly in real files, so detection is
 * done here against the actual rules: a header row, a delimiter row with a
 * matching cell count, then any following rows that contain a pipe.
 */
function findTables(state: EditorState): TableBlock[] {
  const out: TableBlock[] = []
  const total = state.doc.lines
  let inFence = false

  for (let n = 1; n <= total; n++) {
    const line = state.doc.line(n).text

    if (/^\s{0,3}(```|~~~)/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue

    // A table needs a header row with a pipe and a delimiter row beneath it.
    if (!line.includes('|') || isDelimiterRow(line)) continue
    if (n + 1 > total) break
    const delim = state.doc.line(n + 1).text
    if (!isDelimiterRow(delim)) continue
    if (countCells(delim) !== countCells(line)) continue

    let end = n + 1
    while (end + 1 <= total) {
      const next = state.doc.line(end + 1).text
      if (!next.trim() || !next.includes('|')) break
      if (/^\s{0,3}(```|~~~)/.test(next)) break
      end++
    }
    out.push({ fromLine: n, toLine: end })
    n = end
  }
  return out
}

function countCells(line: string): number {
  const t = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  let count = 1
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '\\') {
      i++
      continue
    }
    if (t[i] === '|') count++
  }
  return count
}

function buildTableDecorations(state: EditorState): DecorationSet {
  const out: Array<Range<Decoration>> = []
  const notePath = state.facet(noteContext).path
  const rich = state.facet(previewMode) === 'rich'
  /*
   * A cell is typed into directly in rich text — but only once the note has an
   * editing surface at all. A cell is its own editing host, so it would happily
   * take a tap and raise the keyboard in a note that is only being read, which
   * is the one thing reading mode promises will not happen.
   */
  // A locked note's cells are read like the rest of it: a cell is its own
  // editing host, so `readOnly` has to be asked here rather than left to
  // CodeMirror's own input handling.
  const typeable = rich && state.facet(EditorView.editable) && !state.readOnly

  for (const t of findTables(state)) {
    const first = state.doc.line(t.fromLine)
    const last = state.doc.line(t.toLine)
    /*
     * In live preview the caret inside a table means the user is editing it,
     * and the source is what they came for. Rich text never shows the pipes at
     * all: the rendered cells are the editor there, so the table stays a table
     * and typing happens inside it.
     */
    if (!rich && touched(state, first.from, last.to)) continue
    out.push(
      Decoration.replace({
        widget: new TableWidget(
          state.doc.sliceString(first.from, last.to),
          first.from,
          notePath,
          typeable,
          frontmatterOf(state),
        ),
        block: true,
      }).range(first.from, last.to),
    )
  }
  return RangeSet.of(out, true)
}

export const tableField = StateField.define<DecorationSet>({
  create: buildTableDecorations,
  update(value, tr) {
    const focusChanged = tr.effects.some((e) => e.is(setFocused))
    if (!tr.docChanged && !tr.selection && !tr.reconfigured && !focusChanged)
      return value.map(tr.changes)
    return buildTableDecorations(tr.state)
  },
  provide: (f) => [
    EditorView.decorations.from(f),
    EditorView.atomicRanges.of((view) => view.state.field(f, false) ?? Decoration.none),
  ],
})

/**
 * Drawn fences: a ```mermaid block shown as its diagram.
 *
 * Which languages are drawn, and by what, is the registry's to say (fences.ts);
 * this only finds the blocks and decides which of two forms each takes.
 *
 * With the caret elsewhere the drawing replaces the block. With the caret in
 * it the source comes back — in rich text as well as live preview, because a
 * diagram's source has nowhere else to be edited — and the drawing moves to
 * just beneath it, following the text as it is typed. A diagram edited blind
 * is a diagram edited by trial and error.
 *
 * A state field for the reason the tables are one: both forms are block
 * decorations.
 */
interface FenceBlock {
  from: number
  to: number
  fromLine: number
  toLine: number
  renderer: FenceRenderer
  source: string
}

/**
 * The fences a renderer exists for.
 *
 * From the syntax tree, unlike tables: the parser is right about fences, and
 * it is what the code-block styling above goes by, so the two can never
 * disagree about where a block ends.
 *
 * Top-level blocks only. A fence in a list item or a quote shares its lines
 * with the container's own markers, and replacing those lines would take the
 * markers with it; it stays a code block. And only a *closed* fence: an
 * unclosed one runs to the end of the note, which would turn everything under
 * a half-typed block into a diagram that does not parse.
 */
function findFences(state: EditorState): FenceBlock[] {
  const out: FenceBlock[] = []
  for (let node = syntaxTree(state).topNode.firstChild; node; node = node.nextSibling) {
    if (node.name !== 'FencedCode') continue
    const info = node.getChild('CodeInfo')
    if (!info) continue
    const renderer = fenceRendererFor(state.doc.sliceString(info.from, info.to))
    if (!renderer) continue
    const marks = node.getChildren('CodeMark')
    if (marks.length < 2) continue
    const first = state.doc.lineAt(node.from)
    const last = state.doc.lineAt(marks[marks.length - 1].from)
    if (last.number <= first.number + 1) continue
    const source = state.doc.sliceString(first.to + 1, last.from - 1)
    // Nothing to draw yet; an empty block is a code block someone is about to
    // type into, not a diagram that failed.
    if (!source.trim()) continue
    out.push({
      from: first.from,
      to: last.to,
      fromLine: first.number,
      toLine: last.number,
      renderer,
      source,
    })
  }
  return out
}

interface FenceDecorations {
  all: DecorationSet
  /** The replaced blocks alone — the ones a caret must not stop inside. */
  atomic: DecorationSet
}

function buildFenceDecorations(state: EditorState): FenceDecorations {
  const all: Array<Range<Decoration>> = []
  const atomic: Array<Range<Decoration>> = []
  for (const f of findFences(state)) {
    if (touched(state, f.from, f.to)) {
      all.push(
        Decoration.widget({
          widget: new FenceWidget(f.renderer, f.source, true),
          block: true,
          side: 1,
        }).range(f.to),
      )
      continue
    }
    const deco = Decoration.replace({
      widget: new FenceWidget(f.renderer, f.source, false),
      block: true,
    }).range(f.from, f.to)
    all.push(deco)
    atomic.push(deco)
  }
  return { all: RangeSet.of(all, true), atomic: RangeSet.of(atomic, true) }
}

export const fenceField = StateField.define<FenceDecorations>({
  create: buildFenceDecorations,
  update(value, tr) {
    const focusChanged = tr.effects.some((e) => e.is(setFocused))
    /*
     * The tree as well as the text: a long note is parsed in the background,
     * and a fence near the end of one is only found when the parser gets
     * there — in a transaction that changes nothing else.
     */
    const parsed = syntaxTree(tr.startState) !== syntaxTree(tr.state)
    if (!tr.docChanged && !tr.selection && !tr.reconfigured && !focusChanged && !parsed)
      return { all: value.all.map(tr.changes), atomic: value.atomic.map(tr.changes) }
    return buildFenceDecorations(tr.state)
  },
  provide: (f) => [
    EditorView.decorations.from(f, (v) => v.all),
    EditorView.atomicRanges.of((view) => view.state.field(f, false)?.atomic ?? Decoration.none),
  ],
})

/**
 * Embedded pages: an `<iframe>` on a line of its own shown as the page.
 *
 * The caret in it brings the source back, in both rendered modes, as it does
 * for a fence. Nothing is drawn beside the source here: each character typed
 * into an address would be another page fetched.
 *
 * Top-level HTML blocks only, for the reason the fences are: inside a list or a
 * quote the lines carry the container's markers too.
 */
function buildFrameDecorations(state: EditorState): DecorationSet {
  const out: Array<Range<Decoration>> = []
  const body = frontmatterEnd(state)
  for (let node = syntaxTree(state).topNode.firstChild; node; node = node.nextSibling) {
    if (node.name !== 'HTMLBlock' || node.from <= body) continue
    const start = state.doc.lineAt(node.from).from
    const html = state.doc.sliceString(start, node.to)
    // Text to these elements, not markup.
    if (/^\s*<(?:script|style|textarea)\b/i.test(html)) continue
    for (const f of findFrames(html)) {
      const from = start + f.from
      const to = start + f.to
      if (touched(state, from, to)) continue
      out.push(
        Decoration.replace({ widget: new FrameWidget(f.spec), block: true }).range(from, to),
      )
    }
  }
  return RangeSet.of(out, true)
}

export const frameField = StateField.define<DecorationSet>({
  create: buildFrameDecorations,
  update(value, tr) {
    const focusChanged = tr.effects.some((e) => e.is(setFocused))
    // The tree as well as the text, as for the fences.
    const parsed = syntaxTree(tr.startState) !== syntaxTree(tr.state)
    if (!tr.docChanged && !tr.selection && !tr.reconfigured && !focusChanged && !parsed)
      return value.map(tr.changes)
    return buildFrameDecorations(tr.state)
  },
  provide: (f) => [
    EditorView.decorations.from(f),
    EditorView.atomicRanges.of((view) => view.state.field(f, false) ?? Decoration.none),
  ],
})

/**
 * Frontmatter, in rich text: not shown at all.
 *
 * Rich text is the mode where a note is a page, and a page does not open on
 * eight lines of YAML. The properties are still there and still editable: the
 * date under the title opens a form over them (see ui/Properties.tsx), which
 * is a better editor for a key and a value than a text buffer that will
 * accept anything.
 *
 * Frontmatter, in live preview: a list of the properties while the caret is
 * elsewhere, and the YAML itself once it is in the block — the way live
 * preview treats every other piece of markup. See PropertiesWidget.
 *
 * Source mode shows the file, and has none of this.
 *
 * A block decoration again, and again a StateField for it: a plugin may not
 * supply one, and hiding whole lines is exactly what a block replacement is.
 */
const hiddenBlock = Decoration.replace({ block: true })

/**
 * The properties in the order they are written, one row a key, each with the
 * line it is on — where a press on that row puts the caret.
 *
 * The values come from the same parse everything else reads properties with,
 * so a list is shown as its items rather than as the lines under its key. A
 * line the parse made nothing of is left out: what the list shows is what the
 * note's properties are, and the YAML is a press away.
 */
function propertyRows(state: EditorState, lines: number[]): PropertyRow[] {
  const data = frontmatterOf(state, lines)
  const rows: PropertyRow[] = []
  const seen = new Set<string>()
  for (const n of lines.slice(1, -1)) {
    const m = /^([^\s#:-][^:]*):/.exec(state.doc.line(n).text)
    if (!m) continue
    const key = m[1].trim()
    if (seen.has(key) || !(key in data)) continue
    seen.add(key)
    const v = data[key]
    rows.push({ key, value: Array.isArray(v) ? v.join(', ') : String(v), line: n })
  }
  return rows
}

function buildFrontmatterDecorations(state: EditorState): DecorationSet {
  const lines = frontmatterLines(state)
  if (lines.length === 0) return Decoration.none
  const first = state.doc.line(lines[0])
  const last = state.doc.line(lines[lines.length - 1])
  /*
   * A note that is *only* frontmatter keeps it. Hiding every line a document
   * has would leave an editor with nothing in it to click on and no line to
   * put a caret in — an empty note with no way to start writing in it. One
   * blank line under the block is enough: that line is somewhere to type.
   */
  if (lines[lines.length - 1] >= state.doc.lines) return Decoration.none
  if (state.facet(previewMode) === 'rich')
    return RangeSet.of([hiddenBlock.range(first.from, last.to)])
  if (touched(state, first.from, last.to)) return Decoration.none
  const rows = propertyRows(state, lines)
  // Nothing in it a list could show — empty, or not YAML at all: as it is.
  if (!rows.length) return Decoration.none
  return RangeSet.of([
    Decoration.replace({ block: true, widget: new PropertiesWidget(rows) }).range(first.from, last.to),
  ])
}

export const frontmatterField = StateField.define<DecorationSet>({
  create: buildFrontmatterDecorations,
  update(value, tr) {
    /*
     * The caret going into the block or out of it changes what is drawn, and
     * so does the editor gaining or losing focus, which arrives as an effect.
     * Rebuilding is cheap — the parse is cached — and an unchanged list is the
     * same widget, so the page does not flicker.
     */
    if (!tr.docChanged && !tr.reconfigured && !tr.selection && !tr.effects.length) return value
    return buildFrontmatterDecorations(tr.state)
  },
  provide: (f) => [
    EditorView.decorations.from(f),
    // Hidden means hidden: the caret does not stop inside a block nobody can
    // see, and Backspace at the top of the body does not eat the closing fence.
    EditorView.atomicRanges.of((view) => view.state.field(f, false) ?? Decoration.none),
  ],
})
