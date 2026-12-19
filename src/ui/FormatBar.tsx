/**
 * The formatting controls for Rich Text mode.
 *
 * One component, two presentations: a slim bar under the editor head on a
 * pointer device, and on a phone a single floating row that rides on top of
 * the keyboard and scrolls sideways — the way the platform's own notes app
 * does it. One row costs the note about as much height as a line of text, and
 * the keyboard never has to go down to make a word bold.
 *
 * Every button reads its pressed state from `formatSnapshot`, which the editor
 * republishes on each selection change — so the bar always describes the text
 * the caret is actually in, rather than a mode the user has to remember.
 *
 * Both presentations are built from one list of groups, so a control is
 * described once and the bar and the floating row can never drift apart in
 * what they offer or what they call it.
 */

import { Fragment } from 'preact'
import { useLayoutEffect, useRef } from 'preact/hooks'
import {
  type BlockStyle,
  applyBlockStyle,
  applyIndent,
  applyInline,
  applyList,
  applyQuote,
  applyCallout,
  formatSnapshot,
} from '../editor/format'
import type { EditorView } from '@codemirror/view'
import { applyTableOp, insertTable, tableContext } from '../editor/table'
import { editLinkAtCaret } from './linkActions'
import { openMenu, type MenuItem } from './Menu'
import { openTableMenu } from './tableMenu'
import { canTransform, openTransform } from './TransformDialog'
import { encryptSelectionFlow } from './encryptionUi'
import { encryptionStatus } from '../core/encryption'
import { getEntry } from '../core/vault'
import { activePath } from './state'

/** Whether the note on screen is encrypted whole. */
function openNoteEncrypted(): boolean {
  const p = activePath.value
  return !!p && !!getEntry(p)?.encrypted
}
import {
  IconChevronDown,
  IconCode,
  IconHighlight,
  IconIndent,
  IconLock,
  IconLink,
  IconListBullet,
  IconListCheck,
  IconListNumber,
  IconMore,
  IconSparkle,
  IconOutdent,
  IconQuote,
  IconCallout,
  IconTable,
} from './Icons'

/** A point, for the things that open at one. */
type At = { clientX: number; clientY: number }

interface BarItem {
  id: string
  /** What the overflow menu calls it — the hint without its shortcut. */
  label: string
  /** Tooltip and accessible name, shortcut included. */
  hint: string
  /** What the bar shows. The style pills show their own text. */
  glyph: preact.ComponentChildren
  /** Set for the paragraph pills, which are text rather than icon buttons. */
  pill?: BlockStyle
  pressed?: boolean
  disabled?: boolean
  /**
   * True for the ones that open a dialog or a menu rather than acting at once.
   * Those have to run on the click; see `wire` below.
   */
  opens?: boolean
  run: (at: At) => void
}

interface BarGroup {
  id: string
  aria: string
  items: BarItem[]
}

export interface FormatBarProps {
  /** Read at click time: the view is rebuilt whenever the open note changes. */
  getView: () => EditorView | null
  variant: 'bar' | 'float'
}

export function FormatBar({ getView, variant }: FormatBarProps) {
  const f = formatSnapshot.value
  /*
   * Where the table buttons would act: the cell being worked in, and only
   * otherwise the caret's table.
   *
   * The cell comes first for the same reason the commands themselves prefer it.
   * Rich text never shows a table's source, so once an operation has run the
   * caret is sitting wherever that rewrite parked it — inside the table, which
   * would have this describing the header while the buttons act on row four.
   */
  const table = tableContext.value ?? f.table

  /**
   * Run a command against the live view.
   *
   * The bar takes focus back afterwards. The floating row only does when
   * focus has actually gone somewhere: its presses never take it, and on a
   * phone a table cell is its own editing host — pulling focus from the cell
   * into the note would move the caret out from under the keyboard.
   */
  const run = (cmd: (view: EditorView) => unknown) => () => {
    const view = getView()
    if (!view) return
    cmd(view)
    if (variant === 'bar' || !view.dom.contains(view.dom.ownerDocument.activeElement)) view.focus()
  }

  /*
   * Highlight, in a table cell, fills the cell.
   *
   * The cell is its own editing host, so the editor's selection is nowhere
   * near it and the ordinary command would highlight whatever text the caret
   * was last parked on. And focus is left where it is rather than handed to
   * the note, which would take it out of the cell: on the bar, and on the
   * phone's row while the keyboard is up, the cell keeps it; with the keyboard
   * down the cell stays marked, as it does for every other table edit.
   */
  const cell = tableContext.value
  const highlightCell = () => {
    const view = getView()
    if (!view) return
    const refocus = variant === 'bar' || view.dom.contains(view.dom.ownerDocument.activeElement)
    applyTableOp(view, 'highlight-cell', { refocus })
  }

  /**
   * Table controls.
   *
   * Outside a table the button inserts one. Inside, it opens the operations as
   * a menu — which is a popover with a pointer and a bottom sheet on a phone,
   * so "add a column" is the same two taps on either, and the bar does not have
   * to find room for seven more targets it only sometimes needs.
   *
   * The menu itself is shared with the handles on the table (see tableMenu.ts),
   * which open the same operations narrowed to one row or column.
   */
  const tableMenu = (at: At) => {
    const view = getView()
    if (!view) return
    // The keyboard is up on either presentation, so the new table's first
    // cell takes the caret and the next character lands in it.
    if (!table) {
      insertTable(view)
      return
    }
    openTableMenu(at, getView, table)
  }

  const groups: BarGroup[] = [
    {
      id: 'styles',
      aria: 'Paragraph style',
      items: (
        [
          ['title', 'Title', 'Title (⌘⌥1)'],
          ['heading', 'Heading', 'Heading (⌘⌥2)'],
          ['subheading', 'Subheading', 'Subheading (⌘⌥3)'],
          ['body', 'Body', 'Body (⌘⌥0)'],
        ] as Array<[BlockStyle, string, string]>
      ).map(([id, label, hint]) => ({
        id,
        label,
        hint,
        glyph: label,
        pill: id,
        pressed: f.block === id,
        run: run(applyBlockStyle(id)),
      })),
    },
    {
      id: 'marks',
      aria: 'Text style',
      items: [
        { id: 'bold', label: 'Bold', hint: 'Bold (⌘B)', glyph: <b>B</b> },
        { id: 'italic', label: 'Italic', hint: 'Italic (⌘I)', glyph: <i>I</i> },
        { id: 'underline', label: 'Underline', hint: 'Underline (⌘U)', glyph: <u>U</u> },
        { id: 'strike', label: 'Strikethrough', hint: 'Strikethrough (⌘⇧X)', glyph: <s>S</s> },
        {
          id: 'highlight',
          label: 'Highlight',
          hint: 'Highlight (⌘⇧H)',
          glyph: <IconHighlight size={17} />,
        },
        { id: 'code', label: 'Monospaced', hint: 'Monospaced (⌘E)', glyph: <IconCode size={17} /> },
      ].map((m) =>
        m.id === 'highlight' && cell
          ? { ...m, label: 'Highlight cell', pressed: cell.highlighted.cell, run: highlightCell }
          : {
              ...m,
              pressed: f.marks[m.id as keyof typeof f.marks],
              run: run(applyInline(m.id as Parameters<typeof applyInline>[0])),
            },
      ),
    },
    /*
     * Lists, indentation and the quote are three groups rather than one row
     * of six: they are different kinds of thing, and the separators between
     * them say so — on the bar, and as rules in the overflow menu.
     */
    {
      id: 'lists',
      aria: 'Lists',
      items: [
        {
          id: 'bullet',
          label: 'Bulleted list',
          hint: 'Bulleted list (⌘⇧8)',
          glyph: <IconListBullet size={18} />,
          pressed: f.list === 'bullet',
          run: run(applyList('bullet')),
        },
        {
          id: 'number',
          label: 'Numbered list',
          hint: 'Numbered list (⌘⇧0)',
          glyph: <IconListNumber size={18} />,
          pressed: f.list === 'number',
          run: run(applyList('number')),
        },
        {
          id: 'check',
          label: 'Checklist',
          hint: 'Checklist (⌘⇧7)',
          glyph: <IconListCheck size={18} />,
          pressed: f.list === 'check',
          run: run(applyList('check')),
        },
      ],
    },
    {
      id: 'indent',
      aria: 'Indentation',
      items: [
        {
          id: 'outdent',
          label: 'Decrease indent',
          hint: 'Decrease indent (⌘[)',
          glyph: <IconOutdent size={18} />,
          disabled: !f.canOutdent,
          run: run(applyIndent(-1)),
        },
        {
          id: 'indent',
          label: 'Increase indent',
          hint: 'Increase indent (⌘])',
          glyph: <IconIndent size={18} />,
          disabled: !f.canIndent,
          run: run(applyIndent(1)),
        },
      ],
    },
    {
      id: 'quote',
      aria: 'Quotes and callouts',
      items: [
        {
          id: 'quote',
          label: 'Block quote',
          hint: 'Block quote (⌘⇧9)',
          glyph: <IconQuote size={18} />,
          // Inside a callout it is the Callout button that is pressed: that
          // quote is the callout's, and this one would only strip it line by line.
          pressed: f.quote && !f.callout,
          run: run(applyQuote),
        },
        {
          id: 'callout',
          label: 'Callout',
          hint: 'Callout',
          glyph: <IconCallout size={18} />,
          pressed: f.callout,
          run: run(applyCallout),
        },
      ],
    },
    /*
     * Link and table sit together: both are things you *insert* rather than
     * styling you toggle, and both open something rather than acting at once.
     * They keep the editor's selection the same way every other button does.
     */
    {
      id: 'insert',
      aria: 'Insert',
      items: [
        {
          id: 'link',
          label: f.link ? 'Edit link' : 'Add link',
          hint: 'Link (⌘⇧L)',
          glyph: <IconLink size={18} />,
          pressed: f.link,
          opens: true,
          run: () => editLinkAtCaret(getView()),
        },
        {
          id: 'table',
          label: table ? 'Table rows and columns' : 'Insert table',
          hint: table ? 'Table rows and columns' : 'Insert table',
          glyph: <IconTable size={18} />,
          pressed: !!table,
          opens: true,
          run: tableMenu,
        },
      ],
    },
  ]

  /*
   * The model, where the model applies: on a selection.
   *
   * Here rather than only in the command palette, which is where it started and
   * where nobody found it. The bar is already the thing that acts on selected
   * text, so a control that rewrites selected text belongs beside the ones that
   * embolden it — and being a group like any other, it collapses into the ⋯
   * overflow when the pane is narrow and appears on the phone's floating row
   * without another line of code.
   *
   * Absent rather than disabled when no provider is configured, the same as
   * every other AI affordance; greyed out when there is nothing selected, since
   * that is a thing you fix by selecting something rather than by going to
   * Settings.
   */
  if (canTransform()) {
    groups.push({
      id: 'ai',
      aria: 'Change with a model',
      items: [
        {
          id: 'transform',
          label: 'Change this passage…',
          hint: f.hasSelection
            ? 'Change this passage (⌘⇧U)'
            : 'Select some text to change it (⌘⇧U)',
          glyph: <IconSparkle size={18} />,
          disabled: !f.hasSelection,
          opens: true,
          run: () => openTransform(),
        },
      ],
    })
  }

  /*
   * Encrypt the selection in place (docs/encryption.md §4.2). Only once
   * encryption is set up — before that the palette offers it, and starts setup
   * — and not in a note that is encrypted whole, where it would add nothing.
   */
  const status = encryptionStatus.value
  if ((status === 'locked' || status === 'unlocked') && !openNoteEncrypted()) {
    groups.push({
      id: 'secret',
      aria: 'Encrypt',
      items: [
        {
          id: 'encrypt',
          label: 'Encrypt selection',
          hint: f.hasSelection ? 'Encrypt selection' : 'Select some text to encrypt it',
          glyph: <IconLock size={17} />,
          disabled: !f.hasSelection,
          opens: true,
          run: () => encryptSelectionFlow(getView()),
        },
      ],
    })
  }

  /**
   * Wire a button to its command without stealing the selection.
   *
   * Pressing a button is what moves focus out of the editor, and an editor
   * without focus has no selection to format — so the press default is
   * suppressed and the command runs from the down event instead. Preventing
   * `touchstart` also stops the browser synthesising the mouse events after it,
   * which is what keeps a single tap from running the command twice.
   *
   * The ones that *open* something are the exception, and have to run on the
   * click. These overlays put a scrim over the screen the moment they open, and
   * a scrim that appears between a mousedown and its click swallows that click
   * and closes itself again. The press is still cancelled, so the editor keeps
   * its selection and a table cell keeps its focus while the menu decides what
   * it is acting on.
   *
   * The floating row is wired differently, because it scrolls: a cancelled
   * `touchstart` is also a cancelled scroll, and a swipe that began on a
   * button — which on a row made of buttons is every swipe — would go nowhere.
   * So the touch is left alone until it ends, and only a touch that ended
   * where it began counts as a tap. Cancelling `touchend` is what stops the
   * browser following it with the mouse events and the focus change, so the
   * keyboard stays where it is.
   */
  const wire = (it: Pick<BarItem, 'opens' | 'run'>) =>
    variant === 'float'
      ? {
          onMouseDown: (e: MouseEvent) => e.preventDefault(),
          onClick: (e: MouseEvent) => it.run(e),
          onTouchStart: (e: TouchEvent) => {
            const t = e.touches[0]
            tap = t ? { x: t.clientX, y: t.clientY, moved: false } : null
          },
          onTouchMove: (e: TouchEvent) => {
            const t = e.touches[0]
            if (!tap || !t) return
            if (Math.hypot(t.clientX - tap.x, t.clientY - tap.y) > TAP_SLOP) tap.moved = true
          },
          onTouchEnd: (e: TouchEvent) => {
            if (e.cancelable) e.preventDefault()
            const t = e.changedTouches[0]
            const was = tap
            tap = null
            if (!was || was.moved) return
            it.run({ clientX: t?.clientX ?? 0, clientY: t?.clientY ?? 0 })
          },
          onTouchCancel: () => (tap = null),
        }
      : it.opens
        ? {
            onMouseDown: (e: MouseEvent) => e.preventDefault(),
            onClick: (e: MouseEvent) => it.run(e),
            onTouchStart: (e: TouchEvent) => {
              // Cancelling touchstart also cancels the click the browser would
              // synthesise from it, so this is the only handler that runs on touch.
              e.preventDefault()
              const t = e.touches[0]
              it.run({ clientX: t?.clientX ?? 0, clientY: t?.clientY ?? 0 })
            },
          }
        : {
            onMouseDown: (e: Event) => {
              e.preventDefault()
              it.run(ORIGIN)
            },
            onTouchStart: (e: Event) => {
              e.preventDefault()
              it.run(ORIGIN)
            },
          }

  const button = (it: BarItem) => (
    <button
      key={it.id}
      data-id={it.id}
      class={it.pill ? `fmt-style fmt-style-${it.pill}` : 'fmt-btn'}
      title={it.hint}
      aria-label={it.hint}
      aria-pressed={it.pressed}
      disabled={it.disabled}
      {...wire(it)}
    >
      {it.glyph}
    </button>
  )

  const groupBody = (g: BarGroup) => g.items.map(button)

  if (variant === 'float') {
    /*
     * Every group on one line, separators between them, and the line scrolls.
     * Nothing goes to an overflow menu: a sideways swipe is cheaper on a phone
     * than a menu, and the row is the one place to look for all of it.
     *
     * A flex child of the editor pane, which already stops at the top of the
     * keyboard — so the row sits on the keys and the note above it is simply
     * a line shorter, rather than having the row drawn over its last line.
     */
    return (
      <div class="fmt-float" role="toolbar" aria-label="Formatting">
        <div class="fmt-float-track">
          {groups.map((g, i) => (
            <Fragment key={g.id}>
              {i > 0 && <span class="fmt-sep" />}
              <div
                class={`fmt-row${g.id === 'styles' ? ' fmt-styles' : ''}`}
                role="group"
                aria-label={g.aria}
              >
                {groupBody(g)}
              </div>
            </Fragment>
          ))}
        </div>
      </div>
    )
  }

  return <Bar groups={groups} button={button} wire={wire} />
}

/** A press that isn't aimed anywhere: the commands that act at once ignore it. */
const ORIGIN: At = { clientX: 0, clientY: 0 }

/** How far a finger may drift and still be tapping rather than scrolling. */
const TAP_SLOP = 8

/** The touch in progress on the floating row. Only one finger taps at a time. */
let tap: { x: number; y: number; moved: boolean } | null = null

/**
 * Whether a group sits on the bar as one dropdown rather than a button each.
 *
 * Only the paragraph styles. As pills they were the widest thing on the bar —
 * four words, close to half its natural width — and the least often reached
 * for: a paragraph's style is set once, while bold and lists are pressed all
 * through the writing. So they fold into one control that names the current
 * style and opens the four, the way Notes' "Aa" does on the desktop, and the
 * width they gave back goes to the buttons that are pressed far more often.
 * The marks stay out on the bar for the same reason: a popover in front of
 * bold would be one more click on the commonest thing the bar does.
 *
 * The phone's floating row keeps its pills. It scrolls rather than running
 * out of room, so there is nothing for a dropdown to save there.
 */
const collapsed = (g: BarGroup) => g.id === 'styles'

/** The menu rows for a run of a group's controls. */
function menuRows(items: BarItem[], at: () => At, separated: boolean): MenuItem[] {
  return items.map((it, i) => ({
    label: it.label,
    // A style row is set in the style it applies, so the menu reads as a
    // specimen the way the pills did; the label is the whole of it.
    icon: it.pill ? undefined : it.glyph,
    labelClass: it.pill ? `fmt-style-${it.pill}` : undefined,
    disabled: it.disabled,
    checked: it.pressed,
    separated: separated && i === 0,
    onSelect: () => it.run(at()),
  }))
}

/**
 * The bar, and the "…" that appears when it runs out of room.
 *
 * The editor pane is the one that never yields width, so when the calendar is
 * inline and the sidebar and list are open there can be less than half the
 * bar's natural width to put it in — and it was simply clipped at the pane's
 * edge, against the calendar. It scrolls sideways, but with the scrollbar
 * hidden nothing said so, which made Link and Table look like features that
 * did not exist rather than controls just out of view.
 *
 * Controls overflow one at a time, from the end. They used to go a group at a
 * time, which kept every group whole but threw away whatever room was left
 * when the next group did not quite fit — a group of three buttons going to
 * the menu with two buttons' worth of empty bar beside it read as a bar that
 * was hiding things for no reason. A group cut part-way keeps its label and
 * its separator; the menu starts with the rest of it.
 */
function Bar({
  groups,
  button,
  wire,
}: {
  groups: BarGroup[]
  button: (it: BarItem) => preact.ComponentChildren
  wire: (it: Pick<BarItem, 'opens' | 'run'>) => Record<string, unknown>
}) {
  const ref = useRef<HTMLDivElement>(null)
  /**
   * How many controls are on the bar, counted in bar order; the rest are in
   * the menu. A ref, not state: only the menu reads it, and only when it
   * opens, so a resize has no reason to re-render the bar.
   */
  const shown = useRef(Infinity)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return

    const measure = () => {
      const more = el.querySelector<HTMLElement>('[data-fmt-more]')
      const rows = Array.from(el.querySelectorAll<HTMLElement>('[data-fmt-part="group"]'))
      const seps = Array.from(el.querySelectorAll<HTMLElement>('[data-fmt-part="sep"]'))
      if (!more || !rows.length) return
      /** Each group's controls, as the bar draws them: a dropdown is one. */
      const controls = rows.map((r) => Array.from(r.children) as HTMLElement[])

      /*
       * Natural widths first, which means un-hiding everything before reading
       * anything: a control left hidden from the last pass measures zero and
       * the bar would then never grow back when the pane widens. Everything is
       * `flex: 0 0 auto`, so these widths are the same whether or not the bar
       * is currently too narrow to hold them.
       *
       * The attributes are this pass's alone — the render never sets them — so
       * there is one place that decides what is hidden, and a re-render on the
       * next keystroke cannot put back an answer this has since changed.
       */
      for (const x of [more, ...rows, ...seps, ...controls.flat()]) x.removeAttribute('data-overflow')

      const css = getComputedStyle(el)
      const gap = parseFloat(css.columnGap) || 0
      const inner = parseFloat(getComputedStyle(rows[0]).columnGap) || 0
      const room =
        el.clientWidth - (parseFloat(css.paddingLeft) || 0) - (parseFloat(css.paddingRight) || 0)
      /*
       * Margins included, and fractional. `offsetWidth` leaves margins out —
       * each separator carries 5px either side — and rounds, and a bar decided
       * on rounded widths is a pixel out often enough to clip its last control.
       */
      const width = (x: HTMLElement) => {
        const m = getComputedStyle(x)
        return (
          x.getBoundingClientRect().width +
          (parseFloat(m.marginLeft) || 0) +
          (parseFloat(m.marginRight) || 0)
        )
      }
      const sep = seps.length ? width(seps[0]) : 0
      /*
       * What each control costs the bar: its own width and what showing it
       * brings along — the gap to the control before it, or, for the first of
       * a group, the separator and the gap either side of it.
       */
      const costs = controls.flatMap((cs, g) =>
        cs.map((c, i) => width(c) + (i ? inner : g ? 2 * gap + sep : 0)),
      )

      let next = costs.length
      if (costs.reduce((a, c) => a + c, 0) > room) {
        // Room for the "…" has to come out of the budget before deciding what
        // fits, or the last control in would be pushed straight back out by it.
        const budget = room - width(more) - gap
        let used = 0
        next = 0
        for (const c of costs) {
          if (used + c > budget) break
          used += c
          next++
        }
      }

      let k = 0
      controls.forEach((cs, g) => {
        // A group with nothing left on the bar goes, and the separator that
        // introduces it goes with it.
        if (k >= next) {
          rows[g].setAttribute('data-overflow', '1')
          if (g) seps[g - 1]?.setAttribute('data-overflow', '1')
        }
        for (const c of cs) if (k++ >= next) c.setAttribute('data-overflow', '1')
      })
      if (next >= costs.length) more.setAttribute('data-overflow', '1')
      shown.current = next
    }

    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    /*
     * The style dropdown too: its width follows the style it names, and that
     * changes with the caret without the bar changing size at all.
     */
    const pick = el.querySelector('[data-fmt-styles]')
    if (pick) ro.observe(pick)
    return () => ro.disconnect()
    /*
     * Set up once, not on every render. The bar re-renders on every keystroke
     * — `formatSnapshot` republishes on each document and selection change —
     * and building a ResizeObserver per keystroke to answer a question only
     * the pane's width can change is pure waste. Nothing this measures depends
     * on the render that triggered it: `measure` reads the DOM, and pressed and
     * disabled states move no button by a pixel. The one control whose width
     * does follow the caret is observed above. `groups.length` changes only
     * when a group comes or goes, which is a different set of things to fit.
     */
  }, [groups.length])

  /** Below a control on the bar, left-aligned with it: where its menu opens. */
  const below = (sel: string): At => {
    const box = ref.current?.querySelector(sel)?.getBoundingClientRect()
    return { clientX: box ? box.left : 0, clientY: box ? box.bottom + 4 : 0 }
  }

  const openOverflow = () => {
    const at = () => below('[data-fmt-more]')
    const items: MenuItem[] = []
    let k = 0
    for (const g of groups) {
      const units = collapsed(g) ? [g.items] : g.items.map((it) => [it])
      const hidden = units.filter((_, i) => k + i >= shown.current).flat()
      k += units.length
      // A group boundary is worth a rule; the ones a group draws inside
      // itself are not, in a list where every row is already on its own.
      if (hidden.length) items.push(...menuRows(hidden, at, items.length > 0))
    }
    openMenu(at(), items, 'More formatting')
  }

  const styleControl = (g: BarGroup) => {
    const current = g.items.find((it) => it.pressed)
    const open = () => {
      const at = () => below('[data-fmt-styles]')
      openMenu(at(), menuRows(g.items, at, false))
    }
    return (
      <button
        key={g.id}
        class="fmt-style-pick"
        data-fmt-styles="1"
        title="Paragraph style"
        aria-label={`Paragraph style: ${current?.label ?? 'mixed'}`}
        aria-haspopup="menu"
        {...wire({ opens: true, run: open })}
      >
        <span>{current?.label ?? 'Style'}</span>
        <IconChevronDown size={14} />
      </button>
    )
  }

  return (
    <div class="fmt-bar" role="toolbar" aria-label="Formatting" ref={ref}>
      {groups.map((g, i) => (
        <Fragment key={g.id}>
          {i > 0 && <span class="fmt-sep" data-fmt-part="sep" />}
          <div
            class="fmt-row"
            role="group"
            aria-label={g.aria}
            data-fmt-part="group"
          >
            {collapsed(g) ? styleControl(g) : g.items.map(button)}
          </div>
        </Fragment>
      ))}
      <button
        class="fmt-btn fmt-more"
        data-fmt-more="1"
        title="More formatting"
        aria-label="More formatting"
        aria-haspopup="menu"
        onMouseDown={(e: MouseEvent) => e.preventDefault()}
        onClick={openOverflow}
      >
        <IconMore size={18} />
      </button>
    </div>
  )
}
