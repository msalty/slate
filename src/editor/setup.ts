import { escapeWikiTarget } from '../core/wikilink'
import { navTargetExtension } from './navTarget'
/**
 * Editor assembly: the extension set, the keymap, and the compartments that
 * let settings change without tearing the editor down.
 */

import {
  Compartment,
  EditorSelection,
  EditorState,
  type Extension,
  Prec,
  type Transaction,
} from '@codemirror/state'
import {
  tooltips,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  drawSelection,
  dropCursor,
  highlightSpecialChars,
  keymap,
  placeholder,
  rectangularSelection,
} from '@codemirror/view'
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  toggleComment,
} from '@codemirror/commands'
import { bracketMatching, indentOnInput } from '@codemirror/language'
import {
  acceptCompletion,
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
} from '@codemirror/autocomplete'
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search'
import { markdown, markdownLanguage, insertNewlineContinueMarkup } from '@codemirror/lang-markdown'
import { codeLanguages } from './languages'
import { editorTheme, highlighting } from './theme'
import {
  calloutFoldField,
  frontmatterField,
  livePreview,
  previewMode,
  tableField,
  fenceField,
  frameField,
  focusedField,
  focusWatcher,
  focusSeeder,
  interactedField,
} from './livePreview'
import { secretsExtension } from './secrets'
import { linkClicks } from './linkClicks'
import {
  applyBlockStyle,
  applyIndent,
  applyInline,
  applyList,
  applyQuote,
  EMPTY_SNAPSHOT,
  formatSnapshot,
  inspect,
} from './format'
import {
  backspaceInRichText,
  caretOutOfPrefixes,
  deleteInRichText,
  frontmatterGuard,
  fixEnterPosition,
  hiddenHeadAtoms,
  typeIntoText,
} from './caret'
import { clipboardHandler } from './paste'
import { editableCompartment, editableFacet } from './reading'
import { noteFooter } from './footer'
import { WikiLink } from './wikilink-syntax'
import { noteContext, requestLinkDialog } from './context'
import { setDueAtCaret } from './due'
import { focusedCell, tableBand } from './table'
import { minimalEdit } from '../core/rebase'
import {
  calloutCompletion,
  snippetCompletion,
  tagCompletion,
  wikiCompletion,
} from './completion'
import { propertyCompletion, propertyLock, varsOnCopy } from './vars'

export const previewCompartment = new Compartment()
export const contextCompartment = new Compartment()
export const fontCompartment = new Compartment()

/** Turn the selection into a wikilink, or open the link autocomplete. */
function makeWikiLink(view: EditorView): boolean {
  const changes = view.state.changeByRange((range) => {
    // Escaped, so that selecting "C# Notes" links to that note and not to the
    // note `C` and its heading `Notes`.
    const text = escapeWikiTarget(view.state.doc.sliceString(range.from, range.to))
    const insert = `[[${text}]]`
    return {
      changes: { from: range.from, to: range.to, insert },
      range: EditorSelection.range(range.from + 2 + text.length, range.from + 2 + text.length),
    }
  })
  view.dispatch(changes, { userEvent: 'input.format' })
  return true
}

const formattingKeymap = [
  { key: 'Mod-b', run: applyInline('bold') },
  { key: 'Mod-i', run: applyInline('italic') },
  { key: 'Mod-u', run: applyInline('underline') },
  { key: 'Mod-Shift-x', run: applyInline('strike') },
  { key: 'Mod-Shift-h', run: applyInline('highlight') },
  { key: 'Mod-e', run: applyInline('code') },
  /*
   * A wikilink is ⌘⇧K, and ⌘K belongs to the command palette.
   *
   * It used to be the other way round, which made ⌘K mean two different things
   * depending on where the caret was — a wikilink while writing, the palette
   * anywhere else. That is the worst kind of shortcut: it always does
   * *something*, so there is nothing to notice and correct, and the palette was
   * unreachable from the one place people spend their time. One key, one
   * meaning; `[[` still opens the same completion for anyone who never learns
   * this.
   *
   * ⌘⇧K is only available *because* ⌘K is now unbound here. CodeMirror resolves
   * a shifted letter by trying the unshifted binding first, so while ⌘K carried
   * the wikilink it also answered the shifted press and nothing on ⌘⇧K could
   * ever run — which is why the external-link binding below is ⌘⇧L.
   */
  { key: 'Mod-Shift-k', run: makeWikiLink },
  /*
   * The other kind of link: one that leaves the vault. ⌘⇧L rather than anything
   * on K, both because it reads as "link" and because it predates the swap
   * above; moving it now would cost more than the tidiness is worth.
   */
  {
    key: 'Mod-Shift-l',
    run: () => {
      requestLinkDialog()
      return true
    },
  },
  // Paragraph styles, on the same keys a word processor uses.
  { key: 'Mod-Alt-1', run: applyBlockStyle('title') },
  { key: 'Mod-Alt-2', run: applyBlockStyle('heading') },
  { key: 'Mod-Alt-3', run: applyBlockStyle('subheading') },
  { key: 'Mod-Alt-0', run: applyBlockStyle('body') },
  { key: 'Mod-Shift-8', run: applyList('bullet') },
  { key: 'Mod-Shift-0', run: applyList('number') },
  { key: 'Mod-Shift-9', run: applyQuote },
  { key: 'Mod-Shift-7', run: applyList('check') },
  /*
   * A date for the task the caret is on. Falls through on any other line.
   *
   * ⌘⌥D and not ⌘⇧D, for the reason spelled out at Mod-Shift-l above: search
   * binds ⌘D to selectNextOccurrence, and CodeMirror resolves the unshifted
   * name first, so ⌘⇧D was answered by that and never reached this. Precedence
   * cannot fix it — the unshifted lookup happens across every keymap before the
   * shifted one is tried at all. ⌘⌥D matches on the first lookup instead, and
   * sits with the other ⌘⌥ bindings just above.
   */
  { key: 'Mod-Alt-d', run: setDueAtCaret },
  { key: 'Mod-]', run: applyIndent(1) },
  { key: 'Mod-[', run: applyIndent(-1) },
  { key: 'Mod-/', run: toggleComment },
]

/**
 * The three keys that have to be answered before markdown's own keymap.
 *
 * `markdown()` installs Enter and Backspace of its own at `Prec.high` — the
 * same precedence as the formatting keymap above, and registered ahead of it,
 * so it wins every tie. That is exactly right for a paragraph and wrong for
 * anything rich text is hiding: its Enter continues a list before the caret has
 * been taken out of markup nobody can see, and its Backspace takes a marker off
 * before the blank line above it. Sitting at the top and handing back
 * everything they do not claim is the only ordering that works, and the cost of
 * getting it wrong is silent — the binding simply never runs.
 *
 * Enter still defers to the completion popup by hand. It has to: at this
 * precedence it would otherwise answer the Enter that was accepting a wikilink
 * suggestion, and insert a newline instead.
 */
const hiddenMarkupKeymap = [
  {
    key: 'Enter',
    run: (view: EditorView) =>
      acceptCompletion(view) || fixEnterPosition(view) || insertNewlineContinueMarkup(view),
  },
  /*
   * The deletion keys, for the positions they can reach hidden markup from:
   * either edge of a line's hidden head, and the end of the line above one.
   * Both fall through everywhere else, which is everywhere the caret is among
   * characters the user can see. See editor/caret.ts.
   */
  { key: 'Backspace', run: backspaceInRichText },
  { key: 'Delete', run: deleteInRichText },
]

/** The three ways the same markdown can be presented. */
export type EditorMode = 'rich' | 'live' | 'source'

export interface EditorOptions {
  doc: string
  path: string
  mode: EditorMode
  fontSize: number
  onChange: (text: string) => void
  onSelectionIdle?: () => void
  /** Deleted notes are shown, not edited: restore one to change it. */
  readOnly?: boolean
  /**
   * False opens the note as a page to read — no caret, and so no keyboard —
   * until a tap in it asks for an editing surface. See editor/reading.ts.
   */
  editable?: boolean
  /**
   * Where the caret starts, for a note opened to be written in. Without one it
   * is position 0, which is right for an empty note and wrong for one that
   * opened with a template already in it — the first keystroke would land
   * inside the heading.
   */
  caret?: number
  /**
   * An element to hang past the last line of the note, inside its scroll. The
   * shell puts the note's linked mentions there; see editor/footer.ts.
   */
  footer?: HTMLElement
}

/**
 * Publishes what is under the caret so the format bar can show its pressed
 * states. Only installed in rich mode, which is the only mode with a bar.
 */
const formatWatcher = ViewPlugin.fromClass(
  class {
    constructor(view: EditorView) {
      formatSnapshot.value = inspect(view.state)
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.selectionSet) formatSnapshot.value = inspect(u.state)
    }
    destroy() {
      formatSnapshot.value = EMPTY_SNAPSHOT
    }
  },
)

/**
 * Mirrors "a table cell is what the toolbar acts on" onto the editor's DOM.
 *
 * Two pieces of CSS hang off the class: the editor's own caret is hidden, since
 * it would be drawn at the edge of the table block where it means nothing, and
 * the marked cell is shown. Driving it from the signal rather than from the
 * cell's focus events is what keeps it right while the cell is *blurred* but
 * still the target — which is what changing a table from its handles on a
 * phone, with the keyboard down, consists of.
 */
const cellTargetWatcher = ViewPlugin.fromClass(
  class {
    private dispose: () => void
    constructor(view: EditorView) {
      this.dispose = focusedCell.subscribe((cell) =>
        view.dom.classList.toggle('cm-cell-editing', !!cell),
      )
    }
    destroy() {
      this.dispose()
      focusedCell.value = null
      tableBand.value = null
    }
  },
)

/**
 * The rendering extensions for a mode. Source mode gets none of them: the
 * buffer is the file, shown exactly as it will be written.
 */
export function previewExtensions(mode: EditorMode): Extension {
  if (mode === 'source') return []
  const shared = [
    focusedField,
    focusWatcher,
    focusSeeder,
    interactedField,
    secretsExtension,
    livePreview,
    tableField,
    fenceField,
    frameField,
    /*
     * A folded callout hides whole lines, which is a state field's job rather
     * than the plugin's. In both rendered modes: a fold is a way of reading,
     * and both of these are modes for reading. Source mode gets none of it —
     * it shows the file, and the `-` in the marker is part of the file.
     */
    calloutFoldField,
    linkClicks,
    /*
     * Frontmatter is not eight lines of YAML at the top of a page in either
     * rendered mode. Rich text hides the block and edits it from the
     * properties panel the note's date opens (ui/Properties.tsx); live
     * preview shows a list of the properties until the caret goes into it.
     */
    frontmatterField,
  ]
  return mode === 'rich'
    ? [
        previewMode.of('rich'),
        ...shared,
        /*
         * Rich text is the only mode that hides the head of a line, so it is
         * the only one that has to say where the caret may stand in it, and
         * what happens when something is typed there. See editor/caret.ts.
         */
        hiddenHeadAtoms,
        caretOutOfPrefixes,
        /*
         * The frontmatter is hidden here, so the page starts under it: no
         * caret above the body and no key that reaches into the block.
         */
        frontmatterGuard,
        /*
         * What is copied out of rich text is what rich text shows: a
         * `$(property)` in the selection lands on the clipboard as its value.
         * See editor/vars.ts.
         */
        varsOnCopy,
        typeIntoText,
        formatWatcher,
        cellTargetWatcher,
        /*
         * Typing in the note means you are no longer typing in a table cell.
         * The cell is its own editing host, so the editor taking focus is the
         * only reliable signal that the toolbar should stop aiming at it.
         */
        EditorView.focusChangeEffect.of((_state, focusing) => {
          if (!focusing) return null
          focusedCell.value = null
          // ...and a row picked out by its handle is no longer picked out: the
          // handles belong to the cell being worked in, and there is no longer
          // one.
          tableBand.value = null
          return null
        }),
        EditorView.editorAttributes.of({ class: 'cm-rich' }),
      ]
    : shared
}

export function createEditorState(opts: EditorOptions): EditorState {
  const md = markdown({
    base: markdownLanguage,
    codeLanguages,
    extensions: [WikiLink],
  })

  const extensions: Extension[] = [
    history(),
    drawSelection(),
    dropCursor(),
    rectangularSelection(),
    highlightSpecialChars(),
    highlightSelectionMatches(),
    indentOnInput(),
    bracketMatching(),
    closeBrackets(),
    search({ top: true }),
    EditorState.allowMultipleSelections.of(true),
    EditorView.lineWrapping,
    placeholder('Start writing…'),
    md,
    markdownLanguage.data.of({ autocomplete: wikiCompletion }),
    markdownLanguage.data.of({ autocomplete: tagCompletion }),
    markdownLanguage.data.of({ autocomplete: calloutCompletion }),
    markdownLanguage.data.of({ autocomplete: snippetCompletion }),
    markdownLanguage.data.of({ autocomplete: propertyCompletion }),
    autocompletion({
      activateOnTyping: true,
      closeOnBlur: true,
      maxRenderedOptions: 60,
      icons: false,
      defaultKeymap: true,
    }),
    /*
     * Keep a completion list out from under the phone's keyboard.
     *
     * CodeMirror fits a tooltip into the window, and the window does not
     * shrink when the keyboard opens — so a list opened with the caret near
     * the bottom of the note, which is where anybody typing has it, was drawn
     * straight into the keys: two of three suggestions unreachable. Told the
     * real space instead, it flips the list above the caret.
     *
     * The inset is read from the CSS variable the keyboard watcher publishes
     * (ui/layout.ts) rather than imported: the editor does not depend on the
     * shell anywhere else, and a popped-out window has no keyboard to dodge —
     * its document carries no variable, which reads as 0 and is correct.
     */
    tooltips({
      tooltipSpace: (view) => {
        const doc = view.dom.ownerDocument
        const win = doc.defaultView ?? window
        const raw = getComputedStyle(doc.documentElement).getPropertyValue('--kb-inset')
        const keyboard = Math.max(0, Number.parseFloat(raw) || 0)
        const pad = 4
        return {
          top: pad,
          left: pad,
          right: win.innerWidth - pad,
          bottom: win.innerHeight - keyboard - pad,
        }
      },
    }),
    editorTheme,
    navTargetExtension,
    highlighting,
    contextCompartment.of(noteContext.of({ path: opts.path })),
    editableCompartment.of(editableFacet(opts.editable !== false)),
    previewCompartment.of(previewExtensions(opts.mode)),
    fontCompartment.of(
      EditorView.theme({ '&': { '--editor-font-size': `${opts.fontSize}px` } } as never),
    ),
    clipboardHandler,
    Prec.highest(keymap.of(hiddenMarkupKeymap)),
    Prec.high(keymap.of(formattingKeymap)),
    /*
     * Tab takes a suggestion, and indents when there is none to take.
     *
     * `acceptCompletion` returns false with no list open, so this falls
     * through to `indentWithTab` below and Tab keeps meaning Tab. Above that
     * binding rather than beside it, because the first match in a keymap wins
     * and indenting the line would otherwise eat the keystroke. Enter accepts
     * too (see the Enter binding above), but Tab is the reflex people bring
     * from every other editor — and for snippets, whose trigger is an
     * ordinary word, Enter is genuinely ambiguous with wanting a new line.
     */
    Prec.high(keymap.of([{ key: 'Tab', run: acceptCompletion }])),
    keymap.of([
      ...closeBracketsKeymap,
      ...defaultKeymap,
      ...historyKeymap,
      ...searchKeymap,
      ...completionKeymap,
      indentWithTab,
    ]),
    EditorView.updateListener.of((u) => {
      if (u.docChanged) opts.onChange(u.state.doc.toString())
    }),
  ]

  /*
   * `readOnly` stops commands; the editable compartment above stops the
   * browser's own editing affordances (and the phone keyboard) from appearing
   * at all, and a deleted note is opened for reading, so it already has it off.
   *
   * One value, not two: the facet takes the first it is given, so a note that
   * is read-only because it was deleted and one that says so in its own
   * properties have to be answered by the same computation or the later of
   * them would never be heard. See editor/vars.ts.
   */
  extensions.push(propertyLock(!!opts.readOnly))

  if (opts.footer) extensions.push(noteFooter(opts.footer))

  return EditorState.create({
    doc: opts.doc,
    selection:
      opts.caret === undefined
        ? undefined
        : { anchor: Math.max(0, Math.min(opts.caret, opts.doc.length)) },
    extensions,
  })
}

/**
 * Replace the document's text without losing undo history, scroll or caret.
 *
 * Only the span that actually differs is replaced, so text arriving from a sync
 * pull above the caret does not drag the caret with it, and an edit elsewhere in
 * the note leaves the cursor exactly where the user left it.
 */
export function setDoc(view: EditorView, text: string, path: string) {
  const edit = minimalEdit(view.state.doc.toString(), text)
  if (!edit) return
  view.dispatch({
    changes: edit,
    effects: contextCompartment.reconfigure(noteContext.of({ path })),
  } as Transaction | Parameters<EditorView['dispatch']>[0])
}
