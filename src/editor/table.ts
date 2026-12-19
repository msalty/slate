/**
 * Tables, as an editable structure rather than a wall of pipes.
 *
 * The file still holds an ordinary GFM pipe table — nothing here changes what
 * gets written — but "add a column" should not mean retyping every row by
 * hand, on a phone least of all. So the table under the caret is parsed into a
 * grid, the operation is applied to the grid, and the grid is written back with
 * its columns lined up.
 *
 * The parsing rules deliberately match the ones the renderer uses: a header
 * row, a delimiter row with the same number of cells, then every following line
 * that still contains a pipe. @lezer/markdown is stricter than GFM about
 * trailing whitespace and drops tables that are perfectly legal, which is why
 * neither this nor the renderer asks it.
 */

import { computed, signal } from '@preact/signals'
import { EditorSelection, type EditorState, type TransactionSpec } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'

export type Align = '' | 'left' | 'center' | 'right'

/**
 * Is this the `| --- | :--: |` row?
 *
 * Written by hand rather than taken from the markdown parser because
 * @lezer/markdown refuses a delimiter row with *any* trailing whitespace, which
 * silently makes the whole table parse as paragraph text. Trailing spaces are
 * legal per GFM and extremely common in real files, so table detection here
 * does not depend on that.
 */
export function isDelimiterRow(line: string): boolean {
  const t = line.trim()
  if (!t || !/^[|\s:-]+$/.test(t)) return false
  const cells = splitRow(line)
  if (!cells.length) return false
  return cells.every((c) => /^\s*:?-+:?\s*$/.test(c))
}

export interface TableModel {
  /** Row 0 is the header; the delimiter row is not stored, it is derived. */
  rows: string[][]
  align: Align[]
}

/* ------------------------------------------------------------ parse/print */

/** Split a pipe-table row, honouring `\|` escapes. */
export function splitRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  const out: string[] = []
  let cur = ''
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]
    if (ch === '\\' && trimmed[i + 1] === '|') {
      cur += '\\|'
      i++
    } else if (ch === '|') {
      out.push(cur)
      cur = ''
    } else cur += ch
  }
  out.push(cur)
  return out
}

export function alignOf(spec: string): Align {
  const s = spec.trim()
  if (s.startsWith(':') && s.endsWith(':')) return 'center'
  if (s.endsWith(':')) return 'right'
  if (s.startsWith(':')) return 'left'
  return ''
}

function delimCell(a: Align, width: number): string {
  const bar = '-'.repeat(Math.max(3, width))
  if (a === 'center') return `:${bar.slice(2)}:`
  if (a === 'right') return `${bar.slice(1)}:`
  if (a === 'left') return `:${bar.slice(1)}`
  return bar
}

export function parseTable(src: string): TableModel | undefined {
  const lines = src.split('\n')
  const delimIndex = lines.findIndex(isDelimiterRow)
  if (delimIndex < 1) return undefined
  const align = splitRow(lines[delimIndex]).map(alignOf)
  const columns = align.length
  const rows = lines
    .filter((_, i) => i !== delimIndex)
    .map((l) => {
      const cells = splitRow(l).map((c) => c.trim())
      // GFM pads short rows and drops the overflow from long ones.
      while (cells.length < columns) cells.push('')
      return cells.slice(0, columns)
    })
  return { rows, align }
}

/**
 * Print the grid back as markdown, padding every column to its widest cell.
 *
 * The padding is not decoration: a table you may end up editing as text should
 * be readable as text, and a column that lines up is the difference between
 * "I can fix this by hand" and "I have to count pipes".
 */
export function renderTable(t: TableModel): string {
  const columns = t.align.length
  const width: number[] = []
  for (let c = 0; c < columns; c++) {
    width[c] = Math.max(3, ...t.rows.map((r) => (r[c] ?? '').length))
  }
  const line = (cells: string[]) =>
    `| ${cells.map((cell, c) => cell.padEnd(width[c])).join(' | ')} |`

  const out = [line(t.rows[0] ?? [])]
  out.push(`| ${t.align.map((a, c) => delimCell(a, width[c])).join(' | ')} |`)
  for (let r = 1; r < t.rows.length; r++) out.push(line(t.rows[r]))
  return out.join('\n')
}

/* ---------------------------------------------------------------- editing */

const empty = (n: number) => Array.from({ length: n }, () => '')

/** Insert a blank row. `at` is a row index; row 0 is the header. */
export function insertRow(t: TableModel, at: number): TableModel {
  // Nothing goes above the header — a table without one is not a GFM table.
  const index = Math.min(Math.max(at, 1), t.rows.length)
  const rows = [...t.rows]
  rows.splice(index, 0, empty(t.align.length))
  return { ...t, rows }
}

/**
 * Delete a row. The header stays: deleting it would silently promote a data
 * row into a header, which is never what "delete this row" meant.
 */
export function deleteRow(t: TableModel, at: number): TableModel {
  if (at < 1 || at >= t.rows.length) return t
  const rows = [...t.rows]
  rows.splice(at, 1)
  // A header and nothing else is a legal table; keep one empty body row so
  // there is somewhere to type.
  if (rows.length === 1) rows.push(empty(t.align.length))
  return { ...t, rows }
}

export function insertColumn(t: TableModel, at: number): TableModel {
  const index = Math.min(Math.max(at, 0), t.align.length)
  const align = [...t.align]
  align.splice(index, 0, '')
  return {
    align,
    rows: t.rows.map((r) => {
      const next = [...r]
      next.splice(index, 0, '')
      return next
    }),
  }
}

/**
 * Set one column's alignment, which lives in the delimiter row: `:--`, `:--:`,
 * `--:`, and a plain `---` for "however the renderer likes".
 *
 * The only property of a table that was still source-only. Nothing about it is
 * hard — it is one character at each end of one cell — but it had to be typed
 * into a row that both rendered modes hide, which in rich text meant switching
 * modes to right-align a column of numbers.
 */
export function setAlign(t: TableModel, at: number, align: Align): TableModel {
  if (at < 0 || at >= t.align.length) return t
  const next = [...t.align]
  next[at] = align
  return { ...t, align: next }
}

/**
 * Move a body row to another position.
 *
 * The header is not in the game: it cannot be dragged, and nothing can be
 * dropped above it, because a GFM table without a header is not a table. `to`
 * is where the row ends up in the finished grid, which is what a drag means —
 * you drop a row *on* the row it should take the place of.
 */
export function moveRow(t: TableModel, at: number, to: number): TableModel {
  if (at < 1 || at >= t.rows.length) return t
  const target = Math.min(Math.max(to, 1), t.rows.length - 1)
  if (target === at) return t
  const rows = [...t.rows]
  const [moved] = rows.splice(at, 1)
  rows.splice(target, 0, moved)
  return { ...t, rows }
}

/** Move a column, alignment and all — a column's alignment is part of it. */
export function moveColumn(t: TableModel, at: number, to: number): TableModel {
  if (at < 0 || at >= t.align.length) return t
  const target = Math.min(Math.max(to, 0), t.align.length - 1)
  if (target === at) return t
  const shift = <T,>(xs: T[]): T[] => {
    const next = [...xs]
    const [moved] = next.splice(at, 1)
    next.splice(target, 0, moved)
    return next
  }
  return { align: shift(t.align), rows: t.rows.map(shift) }
}

/** Where an index ends up once the thing at `at` has been moved to `to`. */
export function afterMove(index: number, at: number, to: number): number {
  if (index === at) return to
  if (at < index && index <= to) return index - 1
  if (to <= index && index < at) return index + 1
  return index
}

export function deleteColumn(t: TableModel, at: number): TableModel {
  if (t.align.length <= 1 || at < 0 || at >= t.align.length) return t
  const align = [...t.align]
  align.splice(at, 1)
  return {
    align,
    rows: t.rows.map((r) => {
      const next = [...r]
      next.splice(at, 1)
      return next
    }),
  }
}

/**
 * A cell as it reads, and as it is stored.
 *
 * The only difference is the pipe: a literal one has to be escaped in the
 * source or it would end the cell, and nobody wants to type `\|` by hand.
 */
export function cellText(stored: string): string {
  return stored.replace(/\\\|/g, '|')
}

export function cellSource(text: string): string {
  // Newlines cannot survive in a pipe table; a pasted one becomes a space.
  return text.replace(/\s*\n+\s*/g, ' ').replace(/\|/g, '\\|').trim()
}

/* ------------------------------------------------------------- highlight */

/**
 * A highlighted cell is a cell whose whole text is one `==…==` span.
 *
 * The same highlight the formatting bar writes everywhere else, so nothing new
 * goes into the file: any renderer that knows `==` shows the words
 * highlighted, every other one shows the cell's text with its markers, and in
 * Slate the whole cell is filled. GFM has no cell colour of its own, and a
 * colour that lived only in the app would be a promise the file could not keep.
 *
 * The opening rule is the inline renderer's (editor/inline.ts), applied from
 * the start of the cell, so "is this cell highlighted" and "does this cell draw
 * highlighted" can never disagree: `==a== and ==b==` is two highlighted words
 * in an ordinary cell, not a highlighted cell.
 */
const CELL_HIGHLIGHT = /^==([^\s][\s\S]*?)==/

/**
 * The text with every highlight span inside it unwrapped. Inline code is
 * stepped over whole, since `==` inside backticks is the sample, not markup.
 */
function stripHighlights(s: string): string {
  let out = ''
  for (let i = 0; i < s.length; ) {
    const rest = s.slice(i)
    const code = rest[0] === '`'
    const m = code
      ? /^(`+)[\s\S]*?\1(?!`)/.exec(rest)
      : rest.startsWith('==')
        ? CELL_HIGHLIGHT.exec(rest)
        : null
    if (m) {
      out += code ? m[0] : m[1]
      i += m[0].length
    } else {
      out += s[i]
      i++
    }
  }
  return out
}

/** The cell's text without its highlight, when the whole cell is highlighted. */
export function highlightedInner(stored: string): string | undefined {
  const t = stored.trim()
  const m = CELL_HIGHLIGHT.exec(t)
  return m && m[0].length === t.length ? m[1] : undefined
}

export function isHighlighted(stored: string): boolean {
  return highlightedInner(stored) !== undefined
}

/**
 * Put a cell's highlight on or take it off.
 *
 * On: any highlight already inside the text comes off first, since a span
 * inside a span is not markdown anyone renders — `==a ==b== c==` would close
 * on the first `==` it met. An empty cell is left empty: `====` is not a
 * highlight in any renderer, so there is nothing honest to write there.
 */
export function setHighlight(stored: string, on: boolean): string {
  const t = stored.trim()
  const inner = highlightedInner(t)
  if (!on) return inner ?? t
  if (inner !== undefined) return t
  const plain = stripHighlights(t).trim()
  return plain ? `==${plain}==` : ''
}

/**
 * The stored form of a cell that was just typed into.
 *
 * A highlighted cell is edited without its `==`, so the markers do not appear
 * under the caret in a mode that never shows markup; the highlight belongs to
 * the cell, and goes back round whatever it now says.
 */
export function editedCell(stored: string, typed: string): string {
  const next = cellSource(typed)
  return isHighlighted(stored) ? setHighlight(next, true) : next
}

/** What a highlight command acts on: one cell, its row, or its column. */
export type HighlightScope = 'cell' | 'row' | 'col'

/** The coordinates of every cell in a scope. */
function scopeCells(
  t: TableModel,
  scope: HighlightScope,
  row: number,
  col: number,
): Array<[number, number]> {
  if (scope === 'cell') return [[row, col]]
  if (scope === 'row') return t.align.map((_, c) => [row, c])
  return t.rows.map((_, r) => [r, col])
}

/**
 * Whether a scope counts as highlighted: every cell in it that has anything in
 * it is. Empty cells are not asked, because they cannot be — a row with one
 * blank cell in it is still a highlighted row.
 */
export function scopeHighlighted(
  t: TableModel,
  scope: HighlightScope,
  row: number,
  col: number,
): boolean {
  const filled = scopeCells(t, scope, row, col).filter(([r, c]) => (t.rows[r]?.[c] ?? '').trim())
  return filled.length > 0 && filled.every(([r, c]) => isHighlighted(t.rows[r][c]))
}

/** Which of a cell, its row and its column are highlighted, for the menus. */
export interface TableHighlights {
  cell: boolean
  row: boolean
  col: boolean
}

export function highlightsAt(t: TableModel, row: number, col: number): TableHighlights {
  return {
    cell: scopeHighlighted(t, 'cell', row, col),
    row: scopeHighlighted(t, 'row', row, col),
    col: scopeHighlighted(t, 'col', row, col),
  }
}

/**
 * Highlight a cell, row or column — or, when it already is, take it off.
 *
 * A toggle rather than two commands, the way the formatting bar's Highlight
 * button is one: a partly highlighted row is highlighted the rest of the way,
 * and a second press clears it.
 */
export function toggleHighlight(
  t: TableModel,
  scope: HighlightScope,
  row: number,
  col: number,
): TableModel {
  const on = !scopeHighlighted(t, scope, row, col)
  const rows = t.rows.map((r) => [...r])
  for (const [r, c] of scopeCells(t, scope, row, col)) {
    if (rows[r] && c < rows[r].length) rows[r][c] = setHighlight(rows[r][c], on)
  }
  return { ...t, rows }
}

/** A fresh table, sized in *body* rows — the header is always there. */
export function blankTable(columns = 3, bodyRows = 2): TableModel {
  return {
    align: empty(columns).map(() => '' as Align),
    rows: [empty(columns), ...Array.from({ length: bodyRows }, () => empty(columns))],
  }
}

/* ------------------------------------------------------- editor integration */

/**
 * The cell being typed in, when a rendered table has focus.
 *
 * A cell is a contenteditable inside a widget, so the editor's own selection is
 * nowhere near the table — CodeMirror does not even consider itself focused.
 * The toolbar still has to know which row and column its buttons would act on,
 * so the widget publishes it here.
 */
export const focusedCell = signal<{
  from: number
  source: string
  row: number
  col: number
} | null>(null)

/** Which way a band runs: a row across, or a column down. */
export type TableAxis = 'row' | 'col'

/**
 * The row or column picked out by its handle, when one is.
 *
 * A band is the middle step of the handle gesture: the first press on a "⋯"
 * marks the row or column it belongs to, the second opens that band's menu. It
 * is kept here rather than in the widget because every edit throws the widget's
 * DOM away and builds a new one, and a selection that survived only as long as
 * the DOM would vanish the moment you used it.
 *
 * `from` is the table block's offset, the same key `focusedCell` uses, so a
 * band belonging to another table — or to a table that has since moved — is
 * simply not drawn.
 */
export const tableBand = signal<{ from: number; kind: TableAxis; index: number } | null>(null)

export function selectBand(from: number, kind: TableAxis, index: number): void {
  tableBand.value = { from, kind, index }
}

/** Whether the band on screen is this one. A second press on a handle asks. */
export function bandIs(from: number, kind: TableAxis, index: number): boolean {
  const b = tableBand.value
  return !!b && b.from === from && b.kind === kind && b.index === index
}

/**
 * Which cell the next render of a table should carry on in.
 *
 * Every edit rewrites the whole table block, which throws the widget's DOM away
 * and builds a new one — so "keep typing in the next cell" has to be a request
 * the new DOM picks up, not a DOM reference held across the change.
 *
 * `focus` is what separates typing from formatting. Tab and Enter want the cell
 * focused so the next character lands in it; the phone's table menu wants it
 * *marked* and nothing focused, because focus there means the keyboard sliding
 * back up over the menu the user is still working in.
 */
let pendingFocus: { from: number; row: number; col: number; focus: boolean } | null = null

export function requestCellFocus(from: number, row: number, col: number, focus = true): void {
  pendingFocus = { from, row, col, focus }
}

export function takeCellFocus(
  from: number,
): { row: number; col: number; focus: boolean } | null {
  if (!pendingFocus || pendingFocus.from !== from) return null
  const taken = pendingFocus
  pendingFocus = null
  return { row: taken.row, col: taken.col, focus: taken.focus }
}

export interface TableCursor {
  /** Document offsets of the whole table block. */
  from: number
  to: number
  fromLine: number
  toLine: number
  model: TableModel
  /** Row index in the model (0 = header), and column index. */
  row: number
  col: number
}

/**
 * The table the caret is in, with where in it the caret is.
 *
 * Scans outward from the caret's line rather than over the whole document:
 * this runs on every selection change to drive the toolbar.
 */
export function tableAt(state: EditorState, pos: number): TableCursor | undefined {
  const caretLine = state.doc.lineAt(pos).number
  const total = state.doc.lines
  const has = (n: number) => n >= 1 && n <= total && state.doc.line(n).text.includes('|')
  if (!has(caretLine)) return undefined

  let first = caretLine
  while (first > 1 && has(first - 1)) first--
  let last = caretLine
  while (last < total && has(last + 1)) last++
  if (last - first < 1) return undefined

  const lines: string[] = []
  for (let n = first; n <= last; n++) lines.push(state.doc.line(n).text)
  const delimIndex = lines.findIndex(isDelimiterRow)
  // The delimiter has to be the second line of the block for this to be a
  // table at all; anything else is prose that happens to contain pipes.
  if (delimIndex !== 1) return undefined

  const model = parseTable(lines.join('\n'))
  if (!model) return undefined

  const visualRow = caretLine - first
  const row = visualRow === delimIndex ? 0 : visualRow > delimIndex ? visualRow - 1 : visualRow
  const line = state.doc.line(caretLine)
  const before = line.text.slice(0, Math.max(0, pos - line.from))
  // Column = pipes to the left of the caret, minus the leading one.
  let pipes = 0
  for (let i = 0; i < before.length; i++) {
    if (before[i] === '\\') {
      i++
      continue
    }
    if (before[i] === '|') pipes++
  }
  const col = Math.min(Math.max(pipes - 1, 0), model.align.length - 1)

  return {
    from: state.doc.line(first).from,
    to: state.doc.line(last).to,
    fromLine: first,
    toLine: last,
    model,
    row,
    col,
  }
}

/** Rows of cells lifted out of a selection, for putting on the clipboard. */
export interface TableSelection {
  rows: string[][]
  /** True when the table's header row was part of the selection. */
  hasHeader: boolean
}

/**
 * The rows a selection covers, if it covers rows of one table and nothing else.
 *
 * Deliberately strict about what counts. Selecting a word inside a cell is a
 * request for that word, not for the row it sits in, so a selection has to
 * either cover a whole line or run across more than one before it is read as a
 * table at all — and every line it touches has to belong to the same table, or
 * a selection running from the last row into the paragraph below would quietly
 * drop the paragraph.
 *
 * The delimiter row is skipped rather than emitted: `| --- | --- |` is markdown
 * bookkeeping, not a row of data, and a spreadsheet has no use for it.
 */
export function tableRowsInSelection(state: EditorState): TableSelection | undefined {
  const sel = state.selection.main
  if (sel.empty) return undefined

  const first = state.doc.lineAt(sel.from)
  // A selection ending exactly at the start of a line has not reached into it.
  const lastPos = sel.to > first.to && sel.to === state.doc.lineAt(sel.to).from ? sel.to - 1 : sel.to
  const last = state.doc.lineAt(lastPos)

  const wholeLine = sel.from <= first.from && sel.to >= first.to
  if (last.number === first.number && !wholeLine) return undefined

  const t = tableAt(state, sel.from)
  if (!t) return undefined
  if (first.number < t.fromLine || last.number > t.toLine) return undefined

  const rows: string[][] = []
  for (let n = first.number; n <= last.number; n++) {
    const text = state.doc.line(n).text
    if (isDelimiterRow(text)) continue
    rows.push(splitRow(text).map((c) => cellText(c.trim())))
  }
  if (!rows.length) return undefined

  // Ragged rows are legal markdown and awkward HTML; pad to the widest.
  const width = Math.max(...rows.map((r) => r.length))
  for (const r of rows) while (r.length < width) r.push('')

  return { rows, hasHeader: first.number === t.fromLine }
}

/**
 * The same cursor, derived from the focused cell rather than the caret.
 *
 * Verified against the document before it is trusted: the widget could be a
 * render behind an edit made somewhere else, and rewriting a stale range would
 * corrupt the note.
 */
export function focusedCellCursor(state: EditorState): TableCursor | undefined {
  const c = focusedCell.value
  if (!c) return undefined
  const to = c.from + c.source.length
  if (to > state.doc.length || state.doc.sliceString(c.from, to) !== c.source) return undefined
  const model = parseTable(c.source)
  if (!model) return undefined
  const fromLine = state.doc.lineAt(c.from).number
  return {
    from: c.from,
    to,
    fromLine,
    toLine: fromLine + c.source.split('\n').length - 1,
    model,
    row: Math.min(c.row, model.rows.length - 1),
    col: Math.min(c.col, model.align.length - 1),
  }
}

/** What the toolbar shows when the caret is nowhere near the table's source. */
export const tableContext = computed(() => {
  const c = focusedCell.value
  if (!c) return null
  const m = parseTable(c.source)
  if (!m) return null
  const col = Math.min(c.col, m.align.length - 1)
  const row = Math.min(c.row, m.rows.length - 1)
  return {
    row,
    col,
    rows: m.rows.length,
    cols: m.align.length,
    align: m.align[col] ?? '',
    highlighted: highlightsAt(m, row, col),
  }
})

/** Replace the table under the caret with a transformed one. */
function rewrite(insert: string, cur: TableCursor): TransactionSpec {
  return {
    changes: { from: cur.from, to: cur.to, insert },
    // Land the caret in the first cell so typing continues in the table
    // rather than somewhere unpredictable in the rewritten text.
    selection: EditorSelection.cursor(Math.min(cur.from + 2, cur.from + insert.length)),
    userEvent: 'input.format',
  }
}

export type TableOp =
  | 'row-above'
  | 'row-below'
  | 'row-delete'
  | 'row-move-up'
  | 'row-move-down'
  | 'col-left'
  | 'col-right'
  | 'col-delete'
  | 'col-move-left'
  | 'col-move-right'
  | 'align-default'
  | 'align-left'
  | 'align-center'
  | 'align-right'
  | 'highlight-cell'
  | 'highlight-row'
  | 'highlight-col'
  | 'delete'

/** The alignment an `align-*` op asks for. Undefined for every other op. */
const ALIGNMENTS: Partial<Record<TableOp, Align>> = {
  'align-default': '',
  'align-left': 'left',
  'align-center': 'center',
  'align-right': 'right',
}

/** The grid as an op leaves it. Alignment is handled by the caller. */
function applied(t: TableModel, op: TableOp, row: number, col: number): TableModel {
  switch (op) {
    case 'row-above':
      return insertRow(t, row)
    case 'row-below':
      return insertRow(t, row + 1)
    case 'row-delete':
      return deleteRow(t, row)
    case 'row-move-up':
      return moveRow(t, row, row - 1)
    case 'row-move-down':
      return moveRow(t, row, row + 1)
    case 'col-left':
      return insertColumn(t, col)
    case 'col-right':
      return insertColumn(t, col + 1)
    case 'col-delete':
      return deleteColumn(t, col)
    case 'col-move-left':
      return moveColumn(t, col, col - 1)
    case 'col-move-right':
      return moveColumn(t, col, col + 1)
    case 'highlight-cell':
      return toggleHighlight(t, 'cell', row, col)
    case 'highlight-row':
      return toggleHighlight(t, 'row', row, col)
    case 'highlight-col':
      return toggleHighlight(t, 'col', row, col)
    default:
      return t
  }
}

export interface TableEditOptions {
  /**
   * Put focus back where typing would continue once the edit is made.
   *
   * The phone's table menu passes false when the keyboard was down (see
   * ui/tableMenu.ts): focusing a cell here would bring it straight back up
   * over the table the user is still rearranging. The cell stays *marked* instead, which is what the next
   * operation acts on.
   */
  refocus?: boolean
}

/**
 * The table a toolbar action should act on, with anything still being typed
 * folded into it.
 *
 * Two things have to be right, and both were learned the hard way.
 *
 * *Which* table: the cell being worked in wins whenever there is one. Rich text
 * never shows a table's source, so the caret there is not the user's — it is
 * wherever the last rewrite parked it, which is inside the table and therefore
 * looks like a perfectly good answer. That is how a second operation in a row
 * used to land on the header instead of the row you were standing in.
 *
 * And *what is in it*: a cell that still has focus holds text the note has not
 * seen yet, because pressing a toolbar button is not the same as leaving the
 * cell. Taken now, or the action would quietly work from a table missing
 * whatever was just typed.
 */
export function currentTable(view: EditorView): TableCursor | undefined {
  const inCell = !!focusedCell.value
  const caret = () => tableAt(view.state, view.state.selection.main.head)
  const cur = inCell ? (focusedCellCursor(view.state) ?? caret()) : (caret() ?? focusedCellCursor(view.state))
  if (!cur) return undefined

  const active = typeof document !== 'undefined' ? document.activeElement : null
  if (inCell && active instanceof HTMLElement && active.classList.contains('cm-table-cell')) {
    const r = Number(active.dataset.row)
    const c = Number(active.dataset.col)
    if (r === cur.row && c === cur.col && cur.model.rows[r]) {
      // A highlighted cell is typed into without its `==`; the highlight is
      // the cell's, and goes back round what it now says.
      cur.model.rows[r][c] = editedCell(cur.model.rows[r][c], active.textContent ?? '')
    }
  }
  return cur
}

export function applyTableOp(
  view: EditorView,
  op: TableOp,
  { refocus = true }: TableEditOptions = {},
): boolean {
  const cur = currentTable(view)
  if (!cur) return false
  // Read after `currentTable`, which may have taken the cell's live text.
  const inCell = !!focusedCell.value

  if (op === 'delete') {
    // Take the newline with it, so deleting a table doesn't leave a hole.
    const to = Math.min(cur.to + 1, view.state.doc.length)
    view.dispatch({
      changes: { from: cur.from, to, insert: '' },
      selection: EditorSelection.cursor(cur.from),
      userEvent: 'delete',
    })
    focusedCell.value = null
    tableBand.value = null
    if (refocus) view.focus()
    return true
  }

  const align = ALIGNMENTS[op]
  const next =
    align !== undefined ? setAlign(cur.model, cur.col, align) : applied(cur.model, op, cur.row, cur.col)

  const insert = renderTable(next)

  // Where typing should carry on once the table is rewritten.
  if (inCell) {
    const rows = next.rows.length
    const cols = next.align.length
    const at: Record<Exclude<TableOp, 'delete'>, [number, number]> = {
      'row-above': [Math.max(cur.row, 1), cur.col],
      'row-below': [cur.row + 1, cur.col],
      'row-delete': [Math.min(cur.row, rows - 1), cur.col],
      // A move takes the cell with it — the point of moving a row is to keep
      // working in it somewhere else.
      'row-move-up': [Math.max(cur.row - 1, 1), cur.col],
      'row-move-down': [cur.row + 1, cur.col],
      'col-left': [cur.row, cur.col],
      'col-right': [cur.row, cur.col + 1],
      'col-delete': [cur.row, Math.min(cur.col, cols - 1)],
      'col-move-left': [cur.row, Math.max(cur.col - 1, 0)],
      'col-move-right': [cur.row, cur.col + 1],
      // Aligning moves nothing: you carry on typing in the cell you were in.
      'align-default': [cur.row, cur.col],
      'align-left': [cur.row, cur.col],
      'align-center': [cur.row, cur.col],
      'align-right': [cur.row, cur.col],
      // Nor does highlighting: the fill is put on what you are looking at.
      'highlight-cell': [cur.row, cur.col],
      'highlight-row': [cur.row, cur.col],
      'highlight-col': [cur.row, cur.col],
    }
    const row = Math.min(at[op][0], rows - 1)
    const col = Math.min(at[op][1], cols - 1)
    requestCellFocus(cur.from, row, col, refocus)
    view.dispatch(rewrite(insert, cur))
    /*
     * Keep the published cell describing the table as it now reads. Focusing
     * the new cell would have republished it, but a cell that is only marked
     * never fires a focus event — and the next button press has to find a
     * source that still matches the note or it would refuse to act at all.
     */
    focusedCell.value = { from: cur.from, source: insert, row, col }
    // A band drawn round the row or column being worked on follows it: the
    // operation came from that band's own menu, so letting the outline stay
    // behind on the row a delete just removed would be a lie.
    keepBand(cur.from, row, col)
    return true
  }

  view.dispatch(rewrite(insert, cur))
  if (refocus) view.focus()
  return true
}

/** Move the band outline, if there is one, onto the cell now being worked in. */
function keepBand(from: number, row: number, col: number): void {
  const band = tableBand.value
  if (!band || band.from !== from) return
  tableBand.value = { ...band, index: band.kind === 'row' ? row : col }
}

/**
 * Drag a row or column to a new position, as one undoable edit.
 *
 * `at` and `to` are model indices; the widget works out `to` from where the
 * pointer is and has already shown the result, so all that is left here is to
 * write the same move into the note.
 */
export function applyTableMove(
  view: EditorView,
  kind: TableAxis,
  at: number,
  to: number,
  { refocus = false }: TableEditOptions = {},
): boolean {
  const cur = currentTable(view)
  if (!cur) return false
  // Clamped here as well as in the grid op, so the cell that follows the move
  // is worked out from where the row really lands.
  const last = (kind === 'row' ? cur.model.rows.length : cur.model.align.length) - 1
  const dest = Math.min(Math.max(to, kind === 'row' ? 1 : 0), last)
  const next = kind === 'row' ? moveRow(cur.model, at, dest) : moveColumn(cur.model, at, dest)
  const insert = renderTable(next)
  if (insert === view.state.sliceDoc(cur.from, cur.to)) return false

  const row = kind === 'row' ? afterMove(cur.row, at, dest) : cur.row
  const col = kind === 'col' ? afterMove(cur.col, at, dest) : cur.col
  requestCellFocus(cur.from, row, col, refocus)
  view.dispatch(rewrite(insert, cur))
  focusedCell.value = { from: cur.from, source: insert, row, col }
  selectBand(cur.from, kind, kind === 'row' ? row : col)
  return true
}

/**
 * Drop a new table in at the caret.
 *
 * It goes on its own lines: a pipe table inside a paragraph is not a table in
 * any renderer, so inserting one mid-line would produce literal pipes.
 */
export function insertTable(
  view: EditorView,
  { refocus = true }: TableEditOptions = {},
  columns = 3,
  bodyRows = 2,
): boolean {
  const { state } = view
  const range = state.selection.main
  const line = state.doc.lineAt(range.from)
  const before = line.text.slice(0, range.from - line.from).trim()
  const after = line.text.slice(range.from - line.from).trim()

  const table = renderTable(blankTable(columns, bodyRows))
  const lead = before ? '\n\n' : line.from === range.from ? '' : '\n'
  const trail = after ? '\n\n' : '\n'
  const insert = `${lead}${table}${trail}`
  // Caret into the first header cell.
  const caret = range.from + lead.length + 2

  view.dispatch({
    changes: { from: range.from, to: range.to, insert },
    selection: EditorSelection.cursor(caret),
    userEvent: 'input.format',
    scrollIntoView: true,
  })
  if (refocus) view.focus()
  return true
}
