/**
 * Formatting commands: what the Rich Text toolbar (and the keyboard shortcuts)
 * actually do to the markdown.
 *
 * The document is markdown at every instant — there is no rich-text model being
 * serialised. "Make this a heading" is a text edit that puts `## ` at the front
 * of a line; "bold" wraps a range in `**`. What makes it feel like a rich-text
 * editor is that rich mode never shows those characters back to you.
 *
 * Everything here is a pure function from EditorState to a transaction spec, so
 * the rules can be tested without a DOM. The thin `Command` wrappers at the
 * bottom are what the keymap and the toolbar call.
 */

import { signal } from '@preact/signals'
import { EditorSelection, type EditorState, type TransactionSpec } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { startCompletion } from '@codemirror/autocomplete'
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language'
import type { SyntaxNode } from '@lezer/common'
import { bareUriAt, linkAt } from './links'
import { highlightsAt, tableAt, type Align, type TableHighlights } from './table'
import { parseCallout } from './callout'

/** Paragraph styles, named as Apple Notes names them. */
export type BlockStyle = 'title' | 'heading' | 'subheading' | 'body'

/** Character-level styles. */
export type InlineMark = 'bold' | 'italic' | 'underline' | 'strike' | 'code' | 'highlight'

export type ListKind = 'bullet' | 'number' | 'check'

/** Heading level each paragraph style maps to. Body is "no heading". */
const BLOCK_LEVEL: Record<BlockStyle, number> = { title: 1, heading: 2, subheading: 3, body: 0 }

/**
 * Delimiters per mark.
 *
 * Underline is the one thing Apple Notes offers that markdown has no syntax
 * for, so it uses the HTML every markdown renderer already passes through.
 * Highlight uses the `==` convention Obsidian popularised.
 */
const DELIMS: Record<InlineMark, { open: string; close: string }> = {
  bold: { open: '**', close: '**' },
  italic: { open: '*', close: '*' },
  underline: { open: '<u>', close: '</u>' },
  strike: { open: '~~', close: '~~' },
  code: { open: '`', close: '`' },
  highlight: { open: '==', close: '==' },
}

/* ------------------------------------------------------------- line parsing */

export interface LineParts {
  /** Leading whitespace. */
  indent: string
  /** Any `> ` quote markers, verbatim. */
  quote: string
  /** The list marker including its trailing space, e.g. `- ` or `2. `. */
  marker: string
  markerKind: ListKind | null
  /** The `[ ] ` / `[x] ` task box including its trailing space. */
  task: string
  /** Heading level, 0 when the line is body text. */
  level: number
  /** The `## ` heading marker including its trailing space. */
  headingMark: string
  /** Offset within the line where the content proper begins. */
  contentFrom: number
  content: string
}

/**
 * Split a line into its markdown prefixes and its content.
 *
 * Order matters and follows the grammar: indent, then quotes, then a list
 * marker, then a task box, then a heading marker.
 */
export function parseLine(text: string): LineParts {
  let i = 0
  const indent = /^[ \t]*/.exec(text)![0]
  i += indent.length

  const quote = /^(?:>[ \t]?)*/.exec(text.slice(i))![0]
  i += quote.length

  let marker = ''
  let markerKind: ListKind | null = null
  const bullet = /^([-*+])([ \t]+)/.exec(text.slice(i))
  const numbered = bullet ? null : /^(\d{1,9}[.)])([ \t]+)/.exec(text.slice(i))
  if (bullet) {
    marker = bullet[0]
    markerKind = 'bullet'
  } else if (numbered) {
    marker = numbered[0]
    markerKind = 'number'
  }
  i += marker.length

  let task = ''
  if (markerKind) {
    const box = /^(\[[ xX]\])([ \t]+)/.exec(text.slice(i))
    if (box) {
      task = box[0]
      markerKind = 'check'
      i += task.length
    }
  }

  let headingMark = ''
  let level = 0
  const h = /^(#{1,6})([ \t]+)/.exec(text.slice(i))
  if (h) {
    headingMark = h[0]
    level = h[1].length
    i += headingMark.length
  }

  return {
    indent,
    quote,
    marker,
    markerKind,
    task,
    level,
    headingMark,
    contentFrom: i,
    content: text.slice(i),
  }
}

/* ----------------------------------------------------------- inline scanning */

export interface InlineSpan {
  mark: InlineMark
  /** Range of the whole construct, delimiters included. */
  from: number
  to: number
  /** Range of the text between the delimiters. */
  innerFrom: number
  innerTo: number
}

/**
 * Rules in precedence order: code first, because nothing inside it is markup,
 * then the two-character marks before the one-character one so `**bold**` is
 * never read as an empty italic wrapping `*bold*`.
 */
const INLINE_RULES: Array<{ mark: InlineMark; re: RegExp; wordBreak?: true }> = [
  { mark: 'code', re: /^(`+)([^`]+?)\1(?!`)/ },
  { mark: 'underline', re: /^<u>(.+?)<\/u>/ },
  { mark: 'bold', re: /^\*\*(?!\s)(.+?)(?<!\s)\*\*/ },
  { mark: 'strike', re: /^~~(?!\s)(.+?)(?<!\s)~~/ },
  { mark: 'highlight', re: /^==(?!\s)(.+?)(?<!\s)==/ },
  { mark: 'italic', re: /^\*(?!\s|\*)(.+?)(?<!\s)\*(?!\*)/ },
  /*
   * The underscore spellings, which the editor draws exactly like the asterisk
   * ones — `__bold__` is StrongEmphasis to the parser and `_italic_` is
   * Emphasis — and which this scanner did not know at all. So the toolbar
   * never lit up inside them and, worse, a cut of the visible word left `____`
   * behind: everything that repairs orphaned delimiters asks this list what a
   * construct is.
   *
   * `wordBreak` is the difference between the two families. CommonMark reads
   * `*` inside a word as emphasis and `_` inside one as a literal underscore,
   * so `foo_bar_baz` is one plain word — and widening a selection over an
   * emphasis the editor never drew would be worse than not widening at all.
   * The check is deliberately stricter than CommonMark's flanking rules:
   * under-reaching leaves this bug in a rare case, over-reaching invents
   * markup in a common one.
   */
  { mark: 'bold', re: /^__(?!\s)(.+?)(?<!\s)__(?![\p{L}\p{N}])/u, wordBreak: true },
  { mark: 'italic', re: /^_(?!\s|_)(.+?)(?<!\s)_(?![\p{L}\p{N}_])/u, wordBreak: true },
]

/**
 * Every inline construct on one line, nested ones included.
 *
 * This is a scanner rather than a syntax-tree walk because it has to answer
 * "is the caret inside bold text" for text the parser may not have reached yet,
 * and because the same answer drives both the toolbar's pressed states and the
 * unwrap half of a toggle.
 */
export function scanInline(text: string, offset = 0, depth = 0): InlineSpan[] {
  const out: InlineSpan[] = []
  if (depth > 4) return out

  for (let i = 0; i < text.length; ) {
    let hit: { mark: InlineMark; m: RegExpExecArray } | undefined
    // What sits in front of this position, for the rules that care: `_` opens
    // emphasis only where a word does not already have hold of it.
    const after = i > 0 ? text[i - 1] : ''
    for (const rule of INLINE_RULES) {
      if (rule.wordBreak && after && /[\p{L}\p{N}_]/u.test(after)) continue
      const m = rule.re.exec(text.slice(i))
      if (m) {
        hit = { mark: rule.mark, m }
        break
      }
    }
    if (!hit) {
      i++
      continue
    }
    const whole = hit.m[0]
    const inner = hit.m[hit.m.length - 1]
    const innerFrom = i + whole.indexOf(inner)
    out.push({
      mark: hit.mark,
      from: offset + i,
      to: offset + i + whole.length,
      innerFrom: offset + innerFrom,
      innerTo: offset + innerFrom + inner.length,
    })
    // Nested marks, except inside code where the content is literal.
    if (hit.mark !== 'code') out.push(...scanInline(inner, offset + innerFrom, depth + 1))
    i += whole.length
  }
  return out
}

/** The innermost span of `mark` whose inner text covers [from, to]. */
function spanAround(
  state: EditorState,
  mark: InlineMark,
  from: number,
  to: number,
): InlineSpan | undefined {
  const line = state.doc.lineAt(from)
  if (to > line.to) return undefined
  const spans = scanInline(line.text, line.from).filter(
    (s) => s.mark === mark && s.innerFrom <= from && s.innerTo >= to,
  )
  // Innermost wins: the shortest enclosing span.
  return spans.sort((a, b) => a.to - a.from - (b.to - b.from))[0]
}

/* ------------------------------------------------------------ block styles */

/**
 * Package prefix edits — the ones that rewrite the markers at the head of a
 * line — into a transaction that leaves the caret in the *content*.
 *
 * CodeMirror's default mapping keeps a position on the left of anything
 * inserted at that exact position, so turning an empty line into a checklist
 * item leaves the caret in front of `- [ ] ` and the first thing typed lands
 * before the checkbox. Mapping the selection forward instead puts the caret
 * where the text goes. It matters most in rich mode, where the marker is
 * hidden: a caret on the wrong side of it looks identical and behaves nothing
 * alike.
 */
function prefixEdit(
  state: EditorState,
  changes: Array<{ from: number; to: number; insert: string }>,
): TransactionSpec {
  const set = state.changes(changes)
  return { changes: set, selection: state.selection.map(set, 1), userEvent: 'input.format' }
}

/** Lines the selection touches, as line numbers. */
function selectedLines(state: EditorState): number[] {
  const out = new Set<number>()
  for (const r of state.selection.ranges) {
    const first = state.doc.lineAt(r.from).number
    const last = state.doc.lineAt(r.to).number
    for (let n = first; n <= last; n++) out.add(n)
  }
  return [...out].sort((a, b) => a - b)
}

/**
 * Apply a paragraph style to every selected line.
 *
 * A heading replaces any heading already there, keeps the indent and any quote,
 * and drops a list marker: `- ## Groceries` is legal markdown but renders as a
 * heading buried in a bullet, which is never what picking "Heading" meant.
 */
export function setBlockStyle(state: EditorState, style: BlockStyle): TransactionSpec | null {
  const level = BLOCK_LEVEL[style]
  const changes: Array<{ from: number; to: number; insert: string }> = []

  for (const n of selectedLines(state)) {
    const line = state.doc.line(n)
    const p = parseLine(line.text)
    if (p.level === level && (level === 0 || !p.marker)) continue
    const keep = level === 0 ? p.marker + p.task : ''
    const prefix = p.indent + p.quote + keep + (level ? `${'#'.repeat(level)} ` : '')
    changes.push({ from: line.from, to: line.from + p.contentFrom, insert: prefix })
  }
  return changes.length ? prefixEdit(state, changes) : null
}

/* ------------------------------------------------------------------- lists */

const LIST_PREFIX: Record<ListKind, (n: number) => string> = {
  bullet: () => '- ',
  number: (n) => `${n}. `,
  check: () => '- [ ] ',
}

/**
 * The number a new ordered-list item should carry: one past the item above it
 * at the same indent, or 1 when it starts a list. Without this, turning one
 * line inside a numbered list into a list item would restart it at 1.
 */
function numberFor(state: EditorState, lineNumber: number, indent: string): number {
  for (let n = lineNumber - 1; n >= 1; n--) {
    const p = parseLine(state.doc.line(n).text)
    if (!p.content.trim() && !p.marker) break
    if (p.indent.length !== indent.length) continue
    if (p.markerKind !== 'number') break
    return Number.parseInt(p.marker, 10) + 1
  }
  return 1
}

/**
 * Toggle a list style across the selection. Applying the kind a line already
 * has removes it, which is what a pressed toolbar button should do.
 */
export function toggleList(state: EditorState, kind: ListKind): TransactionSpec | null {
  const lines = selectedLines(state)
  const parsed = lines.map((n) => parseLine(state.doc.line(n).text))
  const remove = parsed.every((p) => p.markerKind === kind)
  const changes: Array<{ from: number; to: number; insert: string }> = []
  let counter = 0

  for (let i = 0; i < lines.length; i++) {
    const line = state.doc.line(lines[i])
    const p = parsed[i]
    // A blank line in the middle of a multi-line selection stays blank.
    if (!remove && !p.content.trim() && !p.marker && lines.length > 1) continue

    const head = p.indent + p.quote
    let insert: string
    if (remove) {
      insert = head
    } else if (kind === 'number') {
      counter = counter === 0 ? numberFor(state, lines[i], p.indent) : counter + 1
      insert = head + LIST_PREFIX.number(counter)
    } else {
      insert = head + LIST_PREFIX[kind](0)
    }
    const to = line.from + p.indent.length + p.quote.length + p.marker.length + p.task.length
    if (state.doc.sliceString(line.from, to) === insert) continue
    changes.push({ from: line.from, to, insert })
  }
  return changes.length ? prefixEdit(state, changes) : null
}

/** Toggle `> ` on the selected lines. */
export function toggleQuote(state: EditorState): TransactionSpec | null {
  const lines = selectedLines(state)
  const parsed = lines.map((n) => parseLine(state.doc.line(n).text))
  const remove = parsed.every((p) => p.quote.length > 0)
  const changes: Array<{ from: number; to: number; insert: string }> = []

  for (let i = 0; i < lines.length; i++) {
    const line = state.doc.line(lines[i])
    const p = parsed[i]
    const from = line.from + p.indent.length
    if (remove) changes.push({ from, to: from + p.quote.length, insert: '' })
    else changes.push({ from, to: from, insert: '> ' })
  }
  return changes.length ? prefixEdit(state, changes) : null
}

/* ---------------------------------------------------------------- callouts */

const isQuoted = (state: EditorState, n: number) =>
  n >= 1 && n <= state.doc.lines && /^[ \t]*>/.test(state.doc.line(n).text)

/** The run of quoted lines around line `n`, as line numbers. */
function quoteBlock(state: EditorState, first: number, last = first): { top: number; bottom: number } {
  let top = first
  while (isQuoted(state, top - 1)) top--
  let bottom = last
  while (isQuoted(state, bottom + 1)) bottom++
  return { top, bottom }
}

/** True when line `n` is inside a callout: a quote whose first line is a callout marker. */
function inCallout(state: EditorState, n: number): boolean {
  if (!isQuoted(state, n)) return false
  return !!parseCallout(state.doc.line(quoteBlock(state, n).top).text)
}

/**
 * Turn the selected lines into a callout, or a callout back into text.
 *
 * The selected lines become the callout's body under a new `> [!note]` header,
 * the way the Block quote button quotes them; a blockquote already there gets
 * the header put on top of it rather than a second quote inside. The caret is
 * left just after `[!`, where the type list (see `calloutCompletion`) offers
 * the other names in place of `note`.
 *
 * With the caret in a callout, the callout is undone: the header goes — its
 * title, if it had one, staying behind as a line of its own — and the body
 * loses the one level of quote the callout gave it.
 */
export function toggleCallout(state: EditorState): TransactionSpec | null {
  const doc = state.doc
  const lines = selectedLines(state)
  const firstN = lines[0]
  const lastN = lines[lines.length - 1]
  const changes: Array<{ from: number; to: number; insert: string }> = []

  if (lines.every((n) => isQuoted(state, n))) {
    const { top, bottom } = quoteBlock(state, firstN, lastN)
    const head = doc.line(top)
    const callout = parseCallout(head.text)

    if (callout) {
      const indent = /^[ \t]*/.exec(head.text)![0]
      if (callout.title) changes.push({ from: head.from, to: head.to, insert: indent + callout.title })
      else if (top < doc.lines) changes.push({ from: head.from, to: doc.line(top + 1).from, insert: '' })
      else changes.push({ from: head.from, to: head.to, insert: '' })
      for (let n = top + 1; n <= bottom; n++) {
        const line = doc.line(n)
        const m = /^([ \t]*)>[ \t]?/.exec(line.text)!
        changes.push({ from: line.from + m[1].length, to: line.from + m[0].length, insert: '' })
      }
      return prefixEdit(state, changes)
    }

    // A plain blockquote: it becomes the body, under a header of its own.
    const indent = /^[ \t]*/.exec(head.text)![0]
    changes.push({ from: head.from, to: head.from, insert: `${indent}> [!note]\n` })
    return calloutSpecFor(state, changes, head.from, indent.length)
  }

  const first = doc.line(firstN)
  const indent = /^[ \t]*/.exec(first.text)![0]
  // A quote straight above would swallow the header as one of its own lines.
  const above = isQuoted(state, firstN - 1) ? '\n' : ''
  changes.push({ from: first.from, to: first.from, insert: `${above}${indent}> [!note]\n` })
  for (const n of lines) {
    const line = doc.line(n)
    // A blank line inside the selection keeps the callout in one piece.
    if (!line.text.trim() && lines.length > 1) {
      changes.push({ from: line.from, to: line.to, insert: '>' })
      continue
    }
    const at = line.from + /^[ \t]*/.exec(line.text)![0].length
    changes.push({ from: at, to: at, insert: '> ' })
  }
  // Text straight below would run on into the callout as part of its body.
  if (lastN < doc.lines && doc.line(lastN + 1).text.trim()) {
    const end = doc.line(lastN).to
    changes.push({ from: end, to: end, insert: '\n' })
  }
  return calloutSpecFor(state, changes, first.from, above.length + indent.length)
}

/** The edit, with the caret just after the new header's `[!`. */
function calloutSpecFor(
  state: EditorState,
  changes: Array<{ from: number; to: number; insert: string }>,
  headerAt: number,
  offset: number,
): TransactionSpec {
  const set = state.changes(changes)
  const anchor = set.mapPos(headerAt, -1) + offset + '> [!'.length
  return { changes: set, selection: { anchor }, userEvent: 'input.format' }
}

/**
 * Nest or un-nest list items.
 *
 * Deliberately limited to list lines: four spaces in front of a paragraph is an
 * indented code block in markdown, so a general-purpose indent button would
 * silently turn prose into code.
 */
export function indentList(state: EditorState, dir: 1 | -1): TransactionSpec | null {
  const changes: Array<{ from: number; to: number; insert: string }> = []
  for (const n of selectedLines(state)) {
    const line = state.doc.line(n)
    const p = parseLine(line.text)
    if (!p.markerKind) continue
    const at = line.from + p.indent.length + p.quote.length
    if (dir === 1) {
      changes.push({ from: at, to: at, insert: '  ' })
    } else {
      const drop = Math.min(2, p.indent.length)
      if (!drop) continue
      changes.push({ from: line.from, to: line.from + drop, insert: '' })
    }
  }
  return changes.length ? { changes, userEvent: 'input.format' } : null
}

export function canIndent(state: EditorState, dir: 1 | -1): boolean {
  return selectedLines(state).some((n) => {
    const p = parseLine(state.doc.line(n).text)
    return !!p.markerKind && (dir === 1 || p.indent.length > 0)
  })
}

/* ------------------------------------------------------------ inline marks */

/**
 * Toggle an inline mark.
 *
 * Three cases, in the order a person would expect them: inside an existing span
 * of that mark, unwrap it; with text selected, wrap it; with a bare caret, wrap
 * the word under the caret, or — if there is no word — leave an empty pair with
 * the caret inside it, so whatever gets typed next comes out styled.
 */
export function toggleInline(state: EditorState, mark: InlineMark): TransactionSpec {
  const { open, close } = DELIMS[mark]

  return state.changeByRange((range) => {
    const existing = spanAround(state, mark, range.from, range.to)
    if (existing) {
      /*
       * Both ends of the range sit within the span's inner text — that is what
       * `spanAround` matched on — so the only delimiter removed from in front
       * of them is the opening one, and both move back by exactly its length.
       *
       * Getting this wrong is not cosmetic. An off-by-one here left the anchor
       * where it was, so a highlight toggled off and on again came back two
       * characters shorter every time: the selection crept forward through its
       * own text while the user held still.
       */
      const shift = (pos: number) => pos - open.length
      return {
        changes: [
          { from: existing.from, to: existing.innerFrom, insert: '' },
          { from: existing.innerTo, to: existing.to, insert: '' },
        ],
        range: EditorSelection.range(shift(range.anchor), shift(range.head)),
      }
    }

    let { from, to } = range
    if (from === to) {
      const line = state.doc.lineAt(from)
      const rel = from - line.from
      const left = /[\w'-]*$/.exec(line.text.slice(0, rel))?.[0].length ?? 0
      const right = /^[\w'-]*/.exec(line.text.slice(rel))?.[0].length ?? 0
      from -= left
      to += right
    } else {
      // Leave whitespace outside the markers. `**word **` is not emphasis in
      // CommonMark — a closing run may not be preceded by a space — so a
      // selection that swept up a trailing space would render as literal
      // asterisks instead of bold text.
      const raw = state.doc.sliceString(from, to)
      from += raw.length - raw.trimStart().length
      to -= raw.length - raw.trimEnd().length
      if (to < from) to = from
    }
    const text = state.doc.sliceString(from, to)
    return {
      changes: { from, to, insert: `${open}${text}${close}` },
      range: text
        ? EditorSelection.range(from + open.length, to + open.length)
        : EditorSelection.cursor(from + open.length),
    }
  })
}

/** Long enough that a note has to be enormous to outrun it, short enough to be free. */
const PARSE_BUDGET_MS = 100

/**
 * Whether a position is inside a code block, where nothing on the line is markup.
 *
 * Asked of the parser rather than answered here, and that is the point. In a
 * code block the asterisks *are* the text — a sample showing `**literal**`
 * means those ten characters — so widening over them meant selecting `literal`
 * and pasting replaced the markers too, deleting characters nobody had
 * selected in the one place in a note where markup is not markup. The same for
 * the `# ` of a shell comment, which is not a heading marker.
 *
 * This first read three backticks in column one, which is one spelling of a
 * code block out of three: an indented block lost its indentation as well as
 * its asterisks, and a fenced block inside a blockquote lost its `> `. Every
 * rule written here to catch the rest — four spaces means code, a fence may
 * have a `>` in front — is a markdown parser being written badly a second
 * time, and gets the ordinary things wrong: a nested list after a blank line
 * is indented past four spaces and is not code at all. The editor is already
 * running the real one, over this exact document, and it is what live preview
 * draws from, so it is the thing to ask.
 *
 * `side` faces the selection inward: an edge that merely touches a block from
 * the prose outside it is not inside it. A note long enough for the parse not
 * to have reached the caret yet is a note whose tree is worth waiting the few
 * milliseconds for — and if it still has not, the partial tree answers "not
 * code" and the widening is the one it always was.
 */
function inCodeBlock(state: EditorState, pos: number, side: -1 | 1): boolean {
  const tree = ensureSyntaxTree(state, pos, PARSE_BUDGET_MS) ?? syntaxTree(state)
  for (let n: SyntaxNode | null = tree.resolveInner(pos, side); n; n = n.parent) {
    if (n.name === 'FencedCode' || n.name === 'CodeBlock') return true
  }
  return false
}

/**
 * Grow a range outward over the markup it covers the whole of but cannot see.
 *
 * In rich text the syntax is hidden, so a selection can only ever be made of
 * the visible text: double-clicking a highlighted word lands on `word` and not
 * `==word==`, and Home-then-Shift-End on a heading takes `Heading` and not
 * `## Heading` — the hidden characters are atomic, and CodeMirror pushes a
 * selection edge out of an atomic range it is *inside*, never off one it is
 * merely against. Both then leave on the clipboard as plain text, and a cut
 * leaves the orphaned `## ` or `====` behind in the note.
 *
 * Two widenings, in that order: inline delimiters whose visible text the
 * selection has taken in full — one layer at a time, so `**==word==**` comes
 * back whole — and then the markers at the head of the line, when the selection
 * covers all of that line's text.
 *
 * **Every span it swallows whole, not only the one it sits exactly inside.**
 * The test is whether the selection covers all of a construct's *inner* text
 * while leaving a delimiter outside: those delimiters are the ones a cut would
 * orphan. Requiring both edges to match one span meant that cutting the
 * visible text of `**bold** and *italic*` left `***` behind — the opener of
 * the first and the closer of the second, each orphaned by a selection that
 * had taken everything they wrapped.
 *
 * Still deliberately exact at the other end: a selection covering only *part*
 * of a construct is left alone, because there is no honest way to widen it.
 * Cutting `old` out of `**bold**` leaves `**b**`, which is still bold — the
 * delimiters are not orphaned and nothing needs repairing. Widening an edge on
 * its own would have produced `**b`, turning a correct cut into a broken one.
 */
export function expandToMarkup(
  state: EditorState,
  from: number,
  to: number,
): { from: number; to: number } {
  if (from === to) return { from, to }

  // Either edge in code is enough, since the edges are what this widens.
  if (inCodeBlock(state, from, 1) || inCodeBlock(state, to, -1)) return { from, to }

  const line = state.doc.lineAt(from)

  /*
   * The first line and the last, and no line between them.
   *
   * A construct wholly inside the selection goes with it, delimiters and all,
   * so it can orphan nothing; one wholly outside is untouched. Only the two
   * edges can cut a construct in half, which is why a selection running over a
   * thousand lines costs two scans — and why a closer on the *last* line used
   * to be missed entirely, the scan having only ever looked at the first.
   */
  const last = state.doc.lineAt(to)
  const spans = scanInline(line.text, line.from)
  if (last.from !== line.from) spans.push(...scanInline(last.text, last.from))

  for (;;) {
    const hit = spans.find(
      (s) => s.innerFrom >= from && s.innerTo <= to && (s.from < from || s.to > to),
    )
    if (!hit) break
    from = Math.min(from, hit.from)
    to = Math.max(to, hit.to)
  }

  // `to >= line.to` rather than `===`: a selection running on into the lines
  // below still took the whole of this line's text with it.
  const p = parseLine(line.text)
  if (p.contentFrom && from === line.from + p.contentFrom && to >= line.to) from = line.from
  return { from, to }
}

/* -------------------------------------------------------------- inspection */

export interface FormatSnapshot {
  /** False when no editor has the caret; the toolbar renders inert. */
  active: boolean
  block: BlockStyle
  list: ListKind | null
  quote: boolean
  /** True when the caret's line is in a callout. */
  callout: boolean
  marks: Record<InlineMark, boolean>
  canIndent: boolean
  canOutdent: boolean
  /** True when the caret sits in a link — the Link button then edits it. */
  link: boolean
  /**
   * Whether anything is actually selected.
   *
   * Every other field here describes the line or the caret, and works the same
   * with a selection or without one. This exists for the controls that need a
   * *range* rather than a position — rewriting a passage is the first — so they
   * can be greyed out rather than pressed and then complaining.
   */
  hasSelection: boolean
  /** Where in a table the caret is, so the table controls know what to act on. */
  table: {
    row: number
    col: number
    rows: number
    cols: number
    align: Align
    highlighted: TableHighlights
  } | null
}

const NO_MARKS: Record<InlineMark, boolean> = {
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  code: false,
  highlight: false,
}

export const EMPTY_SNAPSHOT: FormatSnapshot = {
  active: false,
  block: 'body',
  list: null,
  quote: false,
  callout: false,
  marks: NO_MARKS,
  canIndent: false,
  canOutdent: false,
  hasSelection: false,
  link: false,
  table: null,
}

function styleForLevel(level: number): BlockStyle {
  return level === 1 ? 'title' : level === 2 ? 'heading' : level >= 3 ? 'subheading' : 'body'
}

/** What the toolbar should show as pressed for the current selection. */
export function inspect(state: EditorState): FormatSnapshot {
  const head = state.selection.main
  const line = state.doc.lineAt(head.from)
  const p = parseLine(line.text)
  const marks = { ...NO_MARKS }
  for (const m of Object.keys(DELIMS) as InlineMark[]) {
    marks[m] = !!spanAround(state, m, head.from, head.to)
  }
  const t = tableAt(state, head.head)
  return {
    active: true,
    block: styleForLevel(p.level),
    list: p.markerKind,
    quote: p.quote.length > 0,
    callout: inCallout(state, line.number),
    marks,
    canIndent: canIndent(state, 1),
    canOutdent: canIndent(state, -1),
    link: !!(linkAt(state, head.head) ?? bareUriAt(state, head.head)),
    hasSelection: !head.empty,
    table: t
      ? {
          row: t.row,
          col: t.col,
          rows: t.model.rows.length,
          cols: t.model.align.length,
          align: t.model.align[t.col] ?? '',
          highlighted: highlightsAt(t.model, t.row, t.col),
        }
      : null,
  }
}

/**
 * What the toolbar renders from: the state of the editor that currently holds
 * the caret. Published by the rich-mode watcher in `setup.ts`, and reset when
 * that editor goes away so a stale note's formatting can't be shown as active.
 */
export const formatSnapshot = signal<FormatSnapshot>(EMPTY_SNAPSHOT)

/* ----------------------------------------------------------------- commands */

function run(view: EditorView, spec: TransactionSpec | null): boolean {
  if (!spec) return false
  view.dispatch(spec, { scrollIntoView: true })
  return true
}

export const applyBlockStyle = (style: BlockStyle) => (view: EditorView) =>
  run(view, setBlockStyle(view.state, style))

export const applyInline = (mark: InlineMark) => (view: EditorView) =>
  run(view, { ...toggleInline(view.state, mark), userEvent: 'input.format' })

export const applyList = (kind: ListKind) => (view: EditorView) =>
  run(view, toggleList(view.state, kind))

export const applyQuote = (view: EditorView) => run(view, toggleQuote(view.state))

/**
 * Make or undo a callout. A new one opens the type list on its marker, so the
 * type is picked where it is written instead of from a second menu.
 */
export const applyCallout = (view: EditorView) => {
  const wasIn = inCallout(view.state, view.state.doc.lineAt(view.state.selection.main.head).number)
  if (!run(view, toggleCallout(view.state))) return false
  if (!wasIn) startCompletion(view)
  return true
}

export const applyIndent = (dir: 1 | -1) => (view: EditorView) =>
  run(view, indentList(view.state, dir))
