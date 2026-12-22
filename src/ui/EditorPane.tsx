/** Right-of-centre column: the note itself. */

import { render } from 'preact'
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { EditorView } from '@codemirror/view'
import {
  createEditorState,
  fontCompartment,
  previewCompartment,
  previewExtensions,
  setDoc,
} from '../editor/setup'
import { FormatBar } from './FormatBar'
import { Properties } from './Properties'
import {
  encryptionFailure,
  getEntry,
  getRaw,
  getText,
  isEncrypted,
  openNote as openEncryptedNote,
  isTrashed,
  notes,
  renameNote,
  restoreFromTrash,
  revision,
  saveNote,
  deleteNote,
  createNote,
  purge,
  trashTitle,
} from '../core/vault'
import { activeEditor } from '../editor/context'
import { restoreScroll, revealLine } from '../editor/navTarget'
import { registerScrollReader, takeScrollRestore } from './backForward'
import { canTransform, openTransform } from './TransformDialog'
import { askAboutNote } from './AskDialog'
import { Composer } from './Composer'
import { canAsk } from '../app/ask'
import { isConversation } from '../core/ask'
import { rebaseBuffer } from '../core/rebase'
import { settings, update } from '../core/settings'
import { syncSoon } from '../core/sync'
import { onBeforeVaultSwitch } from '../core/vaults'
import {
  EDITOR_MODES,
  activePath,
  closeMobileEditor,
  editorMaximized,
  historyOpen,
  mobileEditorOpen,
  notify,
  openNote,
  opensForWriting,
  propertiesOpen,
  takeOpenCaret,
  noteNavigation,
  readingMode,
} from './state'
import { confirmDelete } from './sharedUi'
import {
  bringBack,
  canFocusPopout,
  canPopOut,
  focusPopout,
  isPoppedOut,
  isPopoutWindow,
  openPopout,
} from './popout'
import { beginEditing, endEditing, installTapToEdit } from '../editor/reading'
import { templateBodyFor } from '../core/templates'
import { offerTitleFromHeading } from './titleDrift'
import { UNTITLED } from '../core/vault'
import { holdProvisional, settleProvisional } from '../core/provisional'
import { externalSource, isLocked, parseFrontmatter } from '../core/markdown'
import { layoutMode, railState, toggleRail } from './layout'
import { debounce, longDateTime } from '../core/util'
import {
  IconCamera,
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconCode,
  IconDots,
  IconEye,
  IconHistory,
  IconImagePlus,
  IconSparkle,
  IconLock,
  IconMaximize,
  IconMinimize,
  IconPaperclip,
  IconPencil,
  IconPopout,
  IconRail,
  IconRichText,
  IconTrash,
  IconUpload,
} from './Icons'
import { printNote, registerLiveBuffer } from './printNote'
import { openMenu, openMenuClass, type MenuItem } from './Menu'
import { openWhereMenu, WHERE_MENU } from './whereMenu'
import { NoteNav } from './NoteNav'
import { hasCamera, hasPhotoLibrary, pickAndInsert } from '../editor/pickImage'
import { openFilePicker } from './pickFile'
import { insertVaultFiles } from '../editor/paste'
import { LinkedMentions } from './LinkedMentions'
import { detachAndOpen, openNotesAbout } from './meetingNotes'
import { importKind } from '../core/imports'
import { lockVault, onBeforeLock, vaultKeys } from '../core/encryption'
import {
  beforeRename,
  decryptNoteFlow,
  encryptNoteFlow,
  encryptSelectionFlow,
  explain,
  onFlushRequest,
  openEncryptionDialog,
} from './encryptionUi'
import { IconLockOpen } from './Icons'

/**
 * A save that did not land.
 *
 * Autosave is the only thing standing between what has been typed and what
 * survives the tab being closed, and the realistic way it fails is the browser
 * refusing the write because the origin is out of storage. Silence there is the
 * worst possible answer: the text is still on screen, so everything looks
 * normal right up until the reload that loses it. Say so instead, and keep
 * saying so — the buffer still holds the work, and the next keystroke tries
 * again.
 */
function reportSaveFailure(e: unknown) {
  console.error('[slate] could not save note', e)
  notify(
    'This note could not be saved on this device — storage may be full. Copy anything unsaved somewhere safe.',
    'error',
  )
}

/**
 * A buffer that could not have been typed in: the note is an import in the
 * buffer *and* in the vault. Such a buffer holds nothing to save, and saving it
 * anyway is how a stale copy goes back over a newer one — the importer's next
 * rewrite, arriving while an earlier one's save was still pending or as the
 * note was left, was written over by the version before it, source and all.
 *
 * Both sides, not only the buffer: someone typing `source:` and `uid:` into a
 * note of their own has a buffer that says "imported" and a vault that does
 * not yet, and that keystroke is an edit like any other. That is the only
 * case, though — a live note of their own under the buffer. Over a path with
 * nothing live at it, an imported buffer is always stale: Detach moves the
 * note away before the buffer has caught up, and the flush as the editor
 * follows it saved the import back over the tombstone it left, reviving it.
 */
export function importerOwns(path: string, text: string): boolean {
  if (externalSource(parseFrontmatter(text).data) === undefined) return false
  const f = getRaw(path)
  if (!f || f.deleted) return true
  return externalSource(parseFrontmatter(f.text ?? '').data) !== undefined
}

export function EditorPane() {
  const hostRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const pathRef = useRef<string | undefined>(undefined)

  // What printing reads, so ⌘P right after typing prints what is on screen
  // and not the last autosave, which can be a few keystrokes behind.
  useEffect(
    () =>
      registerLiveBuffer(() => {
        const view = viewRef.current
        const p = pathRef.current
        return view && p ? { path: p, text: view.state.doc.toString() } : undefined
      }),
    [],
  )
  // Where the note is scrolled to, asked for as the back arrow's trail leaves
  // it — so that coming back to it with the arrows comes back to the same place.
  useEffect(
    () =>
      registerScrollReader((p) => {
        const view = viewRef.current
        if (!view || pathRef.current !== p) return undefined
        return { effect: view.scrollSnapshot(), parsedTo: view.viewport.to }
      }),
    [],
  )
  const [scrolled, setScrolled] = useState(false)
  /** The title as typed, while it is being typed — what the title's width follows. */
  const [titleDraft, setTitleDraft] = useState<string | undefined>(undefined)
  const navTarget = noteNavigation.value
  const path = activePath.value
  // A different note, or this one renamed from elsewhere: nothing typed is pending.
  useEffect(() => setTitleDraft(undefined), [path, path && getEntry(path)?.title])
  const compact = layoutMode.value === 'compact'
  /*
   * This note has been handed to a window of its own. The pane keeps the note
   * selected — the list should not jump — but it holds no editor for it: see
   * the top of the rebuild effect, and the card rendered in its place below.
   */
  /**
   * `read-only: true` in the note's own properties.
   *
   * Held here as well as in the editor state because the header renders from
   * the component, and the note can be locked and unlocked from the properties
   * form without the vault having caught up.
   */
  const [locked, setLocked] = useState(false)
  /**
   * The program that owns this note (`source:`), if one does.
   *
   * Held the same way as `locked` and for the same reason, and stricter than
   * it: a locked note is a form whose properties are yours to fill in, and an
   * imported one is not yours at all. Whatever is typed into it is written over
   * on the importer's next run — or, since a folder has no conditional write,
   * turned into a conflict copy of a meeting you do not own, every week. So it
   * is a page with a banner, and the one thing to do is Detach it.
   */
  const [owner, setOwner] = useState<string | undefined>(undefined)
  const popped = !!path && isPoppedOut(path)
  /** True in a popped-out window, which is one note and no app around it. */
  const detached = isPopoutWindow()
  // Reading the vault's revision here is what makes the editor notice writes it
  // did not make: a sync pull, a restore from history, a task toggled elsewhere.
  const rev = revision.value
  const entry = path ? getEntry(path) : undefined
  const file = path ? getRaw(path) : undefined
  // A note open from Deleted is shown, not edited — you restore it
  // first. Reading one is how you decide whether you want it back.
  const trashed = !!path && isTrashed(path)

  /*
   * An encrypted note (docs/encryption.md §5, §9). The editor only ever holds
   * its decrypted text, and only while the vault is unlocked; locked, or when
   * the body will not decrypt, the note is its properties and a panel saying
   * so, and there is no editor to type into at all.
   */
  const encrypted = !!path && !!file && !file.deleted && isEncrypted(path)
  const keys = vaultKeys.value
  const failure = encrypted && keys ? encryptionFailure(path!) : undefined
  const sealedView = encrypted && (!keys || !!failure)
  /**
   * Whether the note in the editor is saved encrypted. Kept through a deletion
   * from elsewhere, so the buffer saved as the note goes is encrypted too.
   */
  const sealedRef = useRef(false)
  if (path && pathRef.current === path && file && !file.deleted) sealedRef.current = encrypted
  /** Bumped when a note waiting to be decrypted has been, to build its editor. */
  const [opened, setOpened] = useState(0)

  /**
   * The text the buffer and the vault last agreed on — the base for folding in
   * a version that arrives from somewhere else while the note is open.
   */
  const baseRef = useRef('')

  /**
   * Autosave. 400ms is short enough that a crash loses nothing meaningful and
   * long enough that a burst of typing is one write rather than dozens.
   * The flush on note change and on unmount is what makes it safe.
   */
  const saveRef = useRef(
    debounce((p: string, text: string, sealed: boolean) => {
      if (importerOwns(p, text)) return
      baseRef.current = text
      void saveNote(p, text, { sealed }).then(() => {
        syncSoon()
        offerTitleFromHeading(p, text)
      }, reportSaveFailure)
    }, 400),
  )

  /**
   * Write the buffer down now. Returns the write, for the one caller that has
   * to know it landed rather than merely started — see `onBeforeVaultSwitch`
   * below; everywhere else this is fired at an unload and nothing can wait.
   */
  const flush = (): Promise<void> => {
    const view = viewRef.current
    const p = pathRef.current
    if (!view || !p || isTrashed(p)) return Promise.resolve()
    saveRef.current.flush()
    const text = view.state.doc.toString()
    if (importerOwns(p, text)) return Promise.resolve()
    baseRef.current = text
    return saveNote(p, text, { sealed: sealedRef.current }).catch(reportSaveFailure)
  }

  /**
   * The editor has let go of `p`: save what was typed, then — if it was a new
   * note nobody wrote in — let it go (core/provisional.ts).
   *
   * Asked again once the save has landed, because letting go of a note is not
   * always leaving it. Turning a phone into a tablet swaps one editor for
   * another on the same note; this one going is not the note going, and it is
   * still the note on screen when the question comes.
   */
  const leave = (p: string) => {
    void flush().then(() => {
      const showing =
        activePath.peek() === p &&
        (detached || layoutMode.peek() !== 'compact' || mobileEditorOpen.peek())
      if (!showing) void settleProvisional(p)
    })
  }

  // Rebuild the editor when the open note changes. A fresh state per note means
  // undo history is scoped to the note, which is what people expect.
  useLayoutEffect(() => {
    /*
     * A note that has gone to a window of its own leaves this pane completely:
     * the buffer is flushed and the view destroyed before that window has
     * finished loading. Keeping a live editor on a note somebody else is now
     * typing into is how you get one window's stale copy saved over the
     * other's — the switch back rebuilds from what the vault holds by then.
     */
    if (popped) {
      /*
       * Flushed only while this buffer is still the copy the vault agrees
       * with. If something has written since — the window it is going to,
       * having got there first — then the newer text is next door, and saving
       * this one over it would undo somebody's typing to keep our own.
       */
      if (pathRef.current && baseRef.current === getText(pathRef.current)) flush()
      viewRef.current?.destroy()
      viewRef.current = null
      pathRef.current = undefined
      activeEditor.value = null
      return
    }
    /*
     * An encrypted note with no editor: locked (whatever was typed was saved,
     * encrypted, before the keys went — see onBeforeLock below), not yet
     * decrypted, or not decryptable. The pane shows its panel instead.
     */
    const waiting = !!path && !sealedView && isEncrypted(path) && getEntry(path)?.encrypted !== 'open'
    if (sealedView || waiting) {
      if (pathRef.current && pathRef.current !== path) leave(pathRef.current)
      viewRef.current?.destroy()
      viewRef.current = null
      pathRef.current = undefined
      activeEditor.value = null
      readingMode.value = true
      if (waiting) void openEncryptedNote(path!).catch(() => undefined).finally(() => setOpened((n) => n + 1))
      return
    }
    if (!hostRef.current) return
    if (pathRef.current && pathRef.current !== path) leave(pathRef.current)

    viewRef.current?.destroy()
    viewRef.current = null
    pathRef.current = path
    if (!path) return

    // The note as it reads: an encrypted note's decrypted text.
    const text = getText(path) ?? ''
    baseRef.current = text
    sealedRef.current = isEncrypted(path)

    /*
     * A note opens as a page to read: no caret in it, so a phone has no reason
     * to raise its keyboard over a note nobody has read yet, and the whole pane
     * is the note. Tapping the text is what starts editing, with the caret
     * where the tap landed. A brand new note is the exception — see
     * `opensForWriting`, which is the whole of the rule.
     */
    const data = parseFrontmatter(text).data
    const imported = externalSource(data)
    const writing = opensForWriting(path, text, isTrashed(path) || imported !== undefined)
    // Consumed with the request, whether or not it carried one.
    const caret = takeOpenCaret()
    readingMode.value = !writing
    // Properties belong to the note, and start hidden on every one of them.
    propertiesOpen.value = false
    setLocked(isLocked(data))
    setOwner(imported)

    /*
     * The note's footer — what links here — built per editor and rendered into
     * by this pane. The editor only hangs it past the last line (see
     * editor/footer.ts); everything in it is shell, and it is thrown away with
     * the editor it belongs to, so what is on screen is always this note's.
     */
    const footer = document.createElement('div')
    footer.className = 'cm-note-footer'
    render(<LinkedMentions path={path} />, footer)

    const state = createEditorState({
      doc: text,
      path,
      footer,
      mode: settings.value.editorMode,
      fontSize: settings.value.fontSize,
      readOnly: isTrashed(path),
      editable: writing,
      /*
       * A note opened to be written in starts at the end of whatever is
       * already in it, not at position 0. An empty note is the same either
       * way; one that opened with a template, a first checkbox or its own
       * date already in it is not, and position 0 puts the first keystroke
       * inside the heading. A template can name somewhere better with
       * `{{cursor}}`, and that is what arrives here.
       */
      caret: writing ? (caret ?? text.length) : undefined,
      onChange: (text) => {
        saveRef.current(path, text, sealedRef.current)
        // The lock lives in the note's own properties, so it can be put on and
        // taken off from the form while the note is open. Read from the buffer
        // rather than from the vault, which is a debounce behind it.
        const data = parseFrontmatter(text).data
        setLocked(isLocked(data))
        setOwner(externalSource(data))
      },
    })
    const view = new EditorView({ state, parent: hostRef.current })
    viewRef.current = view
    // Back or Forward to a note puts it where it was left, as a browser does
    // with a page; anything else opens it at the top.
    const spot = takeScrollRestore(path)
    if (spot) restoreScroll(view, spot.effect, spot.parsedTo)
    // Published so the format bar, the link dialog and the table controls can
    // act on the editor without each being handed a getter.
    activeEditor.value = view

    const onScroll = () => setScrolled(view.scrollDOM.scrollTop > 4)
    view.scrollDOM.addEventListener('scroll', onScroll, { passive: true })

    // Only a note opened to be written in takes focus. Everything else is a
    // page, and the one thing a page must not have is a caret.
    if (writing) view.focus()

    const stopTaps = installTapToEdit(view, (at, keepCaret) => {
      if (!readingMode.peek()) return
      /*
       * A note locked by its own properties stays a page.
       *
       * `beginEditing` refuses it too, but the flag has to be left alone as
       * well: flipping it would put the app in the writing state — Done, the
       * Insert button, no pencil — around an editor that accepts nothing.
       */
      if (view.state.readOnly) return
      readingMode.value = false
      beginEditing(view, at, keepCaret)
    })

    /*
     * Escape hands the note back: the caret goes, and on a desktop that is the
     * whole gesture — read, click to fix a line, Escape, keep reading.
     * `defaultPrevented` keeps it out of the way of the Escapes CodeMirror has
     * already answered: closing the autocomplete, the search panel, a cell.
     */
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || readingMode.peek()) return
      readingMode.value = true
      endEditing(view)
    }
    view.dom.addEventListener('keydown', onKeyDown)

    return () => {
      view.scrollDOM.removeEventListener('scroll', onScroll)
      view.dom.removeEventListener('keydown', onKeyDown)
      stopTaps()
      render(null, footer)
    }
  }, [path, popped, sealedView, opened])

  /**
   * Fold a version that arrived from elsewhere into the open buffer.
   *
   * Without this the editor keeps showing — and, on the next keystroke, saves —
   * the text it was seeded with, so a note open on two machines has each side
   * writing its stale copy back over the other's, forever.
   */
  useEffect(() => {
    const view = viewRef.current
    if (!path || !view || pathRef.current !== path) return
    /*
     * As it reads: for an encrypted note, its decrypted text. One whose new
     * text has not been decrypted yet is waited for: the decryption bumps the
     * revision, and this runs again.
     */
    if (getEntry(path)?.encrypted === 'sealed') return
    const incoming = getText(path)
    if (incoming === undefined || incoming === baseRef.current) return

    const buffer = view.state.doc.toString()
    const r = rebaseBuffer(baseRef.current, buffer, incoming)
    baseRef.current = r.changed ? r.text : incoming
    if (!r.changed) return

    setDoc(view, r.text, path)
    // A merge produced text neither side had; the vault needs it too, and the
    // debounced save the dispatch just scheduled would be 400ms late.
    if (r.text !== incoming) {
      void saveNote(path, r.text, { sealed: sealedRef.current }).then(() => syncSoon(), reportSaveFailure)
    }
    if (r.conflicted)
      notify('This note changed elsewhere while you were typing — both edits are marked in place')
  }, [path, rev])

  /*
   * A note that becomes an import under your hand — a sync pull bringing the
   * importer's keys while you are typing — is a page from then on, and the
   * chrome has to say so. The editor already refuses the next keystroke; left
   * in the writing state it kept Done, Insert and the formatting bar around a
   * text that took nothing, and Insert still wrote, since a dispatch is not
   * stopped by `readOnly`. Done here, after the render, because the change is
   * noticed inside CodeMirror's own update, where no new one may be started.
   */
  useEffect(() => {
    const view = viewRef.current
    if (!owner || !view || readingMode.peek()) return
    readingMode.value = true
    endEditing(view)
  }, [owner])

  /*
   * Being taken to a line — a task from a list, a heading from the outline.
   *
   * Reading mode either way: you asked to be shown something, not to type in
   * it, and a jump that took the caret would turn a note being read into one
   * being written. The alignment is the asker's to choose; see navTarget.ts.
   */
  useLayoutEffect(() => {
    const view = viewRef.current
    if (!view || popped || !navTarget || navTarget.path !== path) return
    readingMode.value = true
    endEditing(view)
    revealLine(view, navTarget.line, navTarget.align)
  }, [path, popped, navTarget])

  /*
   * Whether the note has the keyboard, which is when a phone shows its
   * floating formatting row — on top of the keys, as Notes does, and gone with
   * them. A table cell counts: it is its own editing host inside the editor,
   * and `focusin`/`focusout` bubble from it where `focus` would not.
   *
   * The loss is confirmed a moment later rather than believed at once. Every
   * table edit rebuilds the table's DOM and moves focus from the old cell to
   * the new one, and in between nothing is focused for a frame; the row
   * blinking out and back on each of those would be noise.
   */
  const [typing, setTyping] = useState(false)
  useEffect(() => {
    const view = viewRef.current
    if (!view || !compact) {
      setTyping(false)
      return
    }
    const doc = view.dom.ownerDocument
    const inside = () => view.dom.contains(doc.activeElement)
    let lost: ReturnType<typeof setTimeout> | undefined
    const onIn = () => {
      clearTimeout(lost)
      setTyping(true)
    }
    const onOut = () => {
      clearTimeout(lost)
      lost = setTimeout(() => setTyping(inside()), 120)
    }
    view.dom.addEventListener('focusin', onIn)
    view.dom.addEventListener('focusout', onOut)
    setTyping(inside())
    return () => {
      clearTimeout(lost)
      view.dom.removeEventListener('focusin', onIn)
      view.dom.removeEventListener('focusout', onOut)
    }
  }, [compact, path, popped])

  // Live/source toggle and font size reconfigure in place.
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: [
        previewCompartment.reconfigure(previewExtensions(settings.value.editorMode)),
        fontCompartment.reconfigure(
          EditorView.theme({ '&': { '--editor-font-size': `${settings.value.fontSize}px` } } as never),
        ),
      ],
    })
  }, [settings.value.editorMode, settings.value.fontSize])

  // Never leave an unsaved buffer behind.
  useEffect(() => {
    const onHide = () => void flush()
    addEventListener('pagehide', onHide)
    addEventListener('beforeunload', onHide)
    /*
     * Switching vaults navigates, which fires both of the above — but they can
     * only *start* a save, and the page may be gone before an async hash has
     * even reached IndexedDB. A switch is deliberate and frequent enough to be
     * worth waiting on properly, so it asks and waits instead.
     */
    const unhook = onBeforeVaultSwitch(() => flush())
    // An encrypted note's buffer is saved while it can still be encrypted.
    const unhookLock = onBeforeLock(() => (sealedRef.current ? flush() : undefined))
    const unhookFlush = onFlushRequest(() => flush())
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flush()
    })
    return () => {
      unhook()
      unhookLock()
      unhookFlush()
      removeEventListener('pagehide', onHide)
      removeEventListener('beforeunload', onHide)
      if (pathRef.current) leave(pathRef.current)
      viewRef.current?.destroy()
      viewRef.current = null
      activeEditor.value = null
    }
  }, [])

  if (!path || !entry) {
    return (
      <div class="pane editor-pane">
        <div class="pane-head">
          {/* Back still means something with nothing open — a note deleted a
              moment ago is exactly when you want the one before it. */}
          {!compact && <NoteNav />}
          <span class="spacer" />
          {!detached && (
            <button
              class="icon-btn"
              aria-pressed={railState.value !== 'hidden'}
              onClick={toggleRail}
              title="Calendar and tasks (⌘⇧R)"
            >
              <IconRail />
            </button>
          )}
        </div>
        <div class="empty" style={{ marginTop: '18vh' }}>
          {detached
            ? 'This note is no longer here. Close this window.'
            : 'Select a note, or press ⌘N to write a new one.'}
        </div>
      </div>
    )
  }

  /*
   * The note is out in a window of its own. What is left here is a card saying
   * where it went and two ways to get it back, so the pane is never just blank
   * with the note missing from it.
   */
  if (popped) {
    return (
      <div class="pane editor-pane">
        <div class="pane-head editor-head">
          {!compact && <NoteNav />}
          <span class="editor-title-input">{entry.title}</span>
          <span class="spacer" />
        </div>
        <div class="popped-card">
          <IconPopout size={24} />
          <h3>Open in its own window</h3>
          <p>Everything you write there is saved to this vault as you type.</p>
          <div class="popped-actions">
            {/* Nothing to raise for a window that outlived a reload of this one. */}
            {canFocusPopout(path) && (
              <button class="row-action" onClick={() => focusPopout(path)}>
                Show me
              </button>
            )}
            <button class="row-action" onClick={() => bringBack(path)}>
              Bring it back
            </button>
          </div>
        </div>
      </div>
    )
  }

  /*
   * The note's text as the vault holds it, for the questions the chrome asks
   * about the note rather than about the buffer: is this a conversation, and
   * what does its frontmatter say. Read here rather than off the view because
   * a component reads signals to re-render, and `rev` is what changes when a
   * save lands — chrome drawn from the buffer instead is redrawn only by
   * coincidence, and goes stale the moment the view is rebuilt underneath it.
   */
  void rev
  // As it reads: an encrypted note's front matter alone, while it is locked.
  const noteText = getText(path) ?? ''
  const mode = settings.value.editorMode
  const rich = mode === 'rich'
  // Reading: the note is a page. Nothing that needs a caret to mean anything —
  // the formatting bar, the phone's floating row, Insert — is on screen for it.
  const reading = readingMode.value
  /** The phone's floating formatting row: rich text, being typed into. */
  const floatBar = rich && compact && !trashed && !reading && typing

  /** Start editing from the header, for a pointer that would rather not tap. */
  const startEditing = () => {
    const view = viewRef.current
    if (!view || view.state.readOnly) return
    readingMode.value = false
    beginEditing(view)
  }

  /**
   * Hand the note back — the other half of the pencil.
   *
   * Escape has always done this, and Escape is no use on a phone and invisible
   * on a desktop: a note you have touched stays a note you are writing in,
   * with the caret revealing the source of whatever it is beside, and no way
   * out of that but closing the note. So the pencil's slot in the header
   * becomes the way back the moment it is used, which is also where the eye
   * looks for it.
   */
  const stopEditing = () => {
    const view = viewRef.current
    if (!view) return
    readingMode.value = true
    endEditing(view)
  }

  /** The three presentations, as a menu with the active one ticked. */
  const modeItems: MenuItem[] = EDITOR_MODES.map((m) => ({
    label: m.label,
    icon: mode === m.id ? <IconCheck size={15} /> : <span style={{ width: 15 }} />,
    onSelect: () => update({ editorMode: m.id }),
  }))

  /**
   * Where a file can come from: the vault, the camera, or the device.
   *
   * "Photo Library" and "Choose File" were two spellings of the same native
   * upload on a desktop, where there is no photo library to open — so the
   * library only appears on the devices whose OS actually offers one, and the
   * slot that freed up goes to the thing that was missing: the files already
   * in Slate. Every route ends in the same `![[…]]` embed.
   */
  const insertMenu = (e: { clientX: number; clientY: number }) => {
    const view = viewRef.current
    if (!view) return
    // The note may stop taking edits while a picker is open; say so rather
    // than let what was picked vanish.
    const refused = () => notify('This note is read-only now, so nothing was inserted.', 'error')
    const upload = () => pickAndInsert(view, 'file', refused)
    const items: MenuItem[] = [
      {
        label: 'File in Slate…',
        icon: <IconPaperclip size={16} />,
        onSelect: () =>
          openFilePicker({
            onPick: (p) => {
              view.focus()
              if (!insertVaultFiles(view, [p])) refused()
            },
            onUpload: upload,
            // Nothing inserted, so put the caret back where they left it.
            onCancel: () => view.focus(),
          }),
      },
    ]
    if (hasCamera()) {
      items.push({
        label: 'Take Photo',
        icon: <IconCamera size={16} />,
        separated: true,
        onSelect: () => pickAndInsert(view, 'camera', refused),
      })
    }
    if (hasPhotoLibrary()) {
      items.push({
        label: 'Photo Library',
        icon: <IconImagePlus size={16} />,
        separated: !hasCamera(),
        onSelect: () => pickAndInsert(view, 'library', refused),
      })
    }
    items.push({
      label: 'Upload a File…',
      icon: <IconUpload size={16} />,
      separated: !hasCamera() && !hasPhotoLibrary(),
      onSelect: upload,
    })
    openMenu(e, items, 'Insert')
  }

  return (
    <div
      class="pane editor-pane"
      /*
       * The Editor width preference, in every mode. Focus mode used to force
       * the reading column on the theory that a full-width line across a whole
       * screen is nobody's idea of distraction-free — but that is a decision
       * the setting already exists to make, and overriding it meant the same
       * app answered the same preference two different ways depending on which
       * window the note was in.
       */
      data-width={settings.value.editorWidth}
      data-scrolled={scrolled ? '1' : '0'}
      data-reading={reading ? '1' : '0'}
    >
      <div class="pane-head editor-head">
        {compact ? (
          <button class="icon-btn" onClick={closeMobileEditor} aria-label="Back">
            <IconChevronLeft size={20} />
          </button>
        ) : (
          <NoteNav />
        )}
        {trashed ? (
          <span class="editor-title-input" aria-label="Deleted note">
            {trashTitle(path)}
          </span>
        ) : (
        /*
         * The title sized to its own text rather than to the room in the bar,
         * so the chevron after it sits after the words and not at the far end
         * of an empty field. The mirror is what gives the width: it holds the
         * same text in the same cell of a grid, invisibly, so the field grows
         * and shrinks as it is typed into and gives way with an ellipsis when
         * the bar is too narrow — always before the chevron does.
         */
        <span
          class="editor-title"
          data-open={openMenuClass.value === WHERE_MENU ? '1' : undefined}
        >
        <span class="editor-title-fit">
        <span class="editor-title-mirror" aria-hidden="true">
          {titleDraft ?? entry.title}
        </span>
        <input
          class="editor-title-input"
          // The draft while there is one: anything that re-renders the header
          // mid-word would otherwise put the saved name back under the caret.
          value={titleDraft ?? entry.title}
          size={1}
          aria-label="Note title"
          onInput={(e) => setTitleDraft((e.target as HTMLInputElement).value)}
          onBlur={(e) => {
            const el = e.target as HTMLInputElement
            const next = el.value.trim()
            if (!next || next === entry.title) {
              // Emptied and left: the name it had, not a blank field.
              el.value = entry.title
              setTitleDraft(undefined)
              return
            }
            flush()
            const rename = async () => {
              const p = await renameNote(path, next)
              // The note reopens under its new path, which would otherwise put
              // it back to being read: naming a note you are writing in should
              // not take the pen out of your hand, and naming one you are
              // reading should not put one in it.
              openNote(p, { editing: !readingMode.peek() })
              // Renamed anyway while locked: links inside encrypted notes
              // couldn't even be found (docs/encryption.md §8.3).
              notify(
                !vaultKeys.peek() && notes.peek().some((n) => n.encrypted === 'sealed')
                  ? 'Renamed — links updated, except inside encrypted notes'
                  : 'Renamed — links updated',
              )
            }
            // Locked, ask first; the field shows the name it has until then.
            beforeRename(
              `“${entry.title}”`,
              () => void rename(),
              () => {
                el.value = entry.title
                setTitleDraft(undefined)
              },
            )
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
            if (e.key === 'Escape') {
              ;(e.target as HTMLInputElement).value = entry.title
              setTitleDraft(undefined)
              ;(e.target as HTMLInputElement).blur()
            }
          }}
        />
        </span>
        {/*
          * Where the note is: hidden until the title is pointed at or has the
          * keyboard, so the bar looks as it always has until it is asked. Not
          * on a phone, which has nothing to point with and keeps its header to
          * the way back, nor in a popped-out window, which has no list or
          * sidebar for the folders in it to open in.
          */}
        {!compact && !detached && (
          <button
            class="editor-where"
            aria-label="Where this note is"
            aria-haspopup="menu"
            title="Where this note is"
            // Leaves the keyboard where it was — in the title, if it was being
            // renamed — rather than taking it for a button about to be covered.
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              const r = (e.currentTarget.parentElement as HTMLElement).getBoundingClientRect()
              openWhereMenu({ clientX: r.left, clientY: r.bottom + 4 }, entry.folder)
            }}
          >
            <IconChevronDown size={12} />
          </button>
        )}
        </span>
        )}
        <span class="spacer" />
        {/*
          * The padlock of an encrypted note: open while it can be read, shut
          * while it cannot, and the way to change either.
          */}
        {encrypted && !trashed && (
          <button
            class="icon-btn note-enc"
            data-open={sealedView ? '0' : '1'}
            aria-label={sealedView ? 'Encrypted note, locked' : 'Encrypted note'}
            title={
              sealedView
                ? failure
                  ? 'Encrypted, and it can’t be decrypted'
                  : 'Encrypted — unlock the vault to read it'
                : 'Saved encrypted'
            }
            onClick={(e) =>
              openMenu(
                e,
                sealedView
                  ? failure
                    ? [{ label: 'Version history', onSelect: () => (historyOpen.value = true) }]
                    : [{ label: 'Unlock vault…', onSelect: () => openEncryptionDialog({ kind: 'unlock' }) }]
                  : [
                      { label: 'Lock vault', onSelect: () => void lockVault() },
                      { label: 'Remove encryption…', separated: true, onSelect: () => decryptNoteFlow(path) },
                    ],
                'Encrypted note',
              )
            }
          >
            {sealedView ? <IconLock size={16} /> : <IconLockOpen size={16} />}
          </button>
        )}
        {reading && !trashed && !locked && !owner && !sealedView && (
          <button
            class="icon-btn"
            aria-label="Edit note"
            title="Edit this note (or just tap it)"
            onClick={startEditing}
          >
            <IconPencil />
          </button>
        )}
        {/*
          * A note that says it is read-only says so where the pencil would be,
          * and the same button is the way in to the only part of it that can
          * be changed — including the checkbox that locked it.
          */}
        {!trashed && locked && !owner && (
          <button
            class="icon-btn"
            aria-label="Read-only note"
            aria-pressed={propertiesOpen.value}
            title="Read-only — only this note's properties can be changed"
            onClick={() => (propertiesOpen.value = !propertiesOpen.value)}
          >
            <IconLock />
          </button>
        )}
        {!reading && !trashed && !sealedView && (
          <button
            class="icon-btn"
            aria-label="Done editing"
            title="Done editing — read the note (Esc)"
            onClick={stopEditing}
          >
            <IconCheck />
          </button>
        )}
        {!reading && !trashed && !sealedView && (
          <button
            class="icon-btn"
            onClick={insertMenu}
            title="Insert photo or file"
            aria-label="Insert photo or file"
          >
            <IconImagePlus />
          </button>
        )}
        {/*
          * Here as well as on the formatting bar, because the bar is rich
          * text's alone — and rich text is not the default. A control that only
          * appears in a mode you have to go and choose is a control most people
          * never meet, which was the whole problem with putting this in the
          * command palette and nowhere else.
          *
          * Not greyed out without a selection, unlike its twin on the bar. The
          * bar is a row of selection-sensitive controls and greying is what the
          * rest of them do; a lone header icon that is dim almost all the time
          * reads as broken, and pressing it says what to do instead.
          */}
        {/*
          * A menu rather than the one action it used to be, because there are
          * now two things a model can do with the note in front of you and the
          * second — asking about it — had nowhere to live: both ways into a
          * conversation were list-shaped, so the most obvious question there is
          * could only be asked by going somewhere else first.
          *
          * The extra click this costs Change this passage is paid back by ⌘⇧U
          * and by its twin on the formatting bar, which both still go straight
          * there. What the ✦ says now is "the model, about this note", which is
          * a more honest label for a button than a single hidden verb.
          */}
        {!trashed && !sealedView && canTransform() && (
          <button
            class="icon-btn"
            data-id="note-ai"
            // The press is what moves focus out of the note, and Change this
            // passage acts on what is selected there — so the default is
            // cancelled and the editor keeps both its selection and its caret,
            // the same way every button on the formatting bar does it.
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) =>
              openMenu(
                e,
                [
                  // Absent while reading: there is no selection to change, and
                  // an item that can only tell you so is not worth a row.
                  ...(reading
                    ? []
                    : [
                        {
                          label: 'Change this passage… (⌘⇧U)',
                          onSelect: () => openTransform(),
                        },
                      ]),
                  {
                    label: 'Ask about this note…',
                    onSelect: () => askAboutNote(entry.path),
                  },
                ],
                entry.title,
              )
            }
            title="Ask about this note, or change a passage"
            aria-label="What a model can do with this note"
          >
            <IconSparkle />
          </button>
        )}
        {trashed ? (
          !detached && (
            <button
              class="icon-btn"
              aria-pressed={railState.value !== 'hidden'}
              onClick={toggleRail}
              title="Calendar and tasks (⌘⇧R)"
            >
              <IconRail />
            </button>
          )
        ) : compact ? (
          <button
            class="icon-btn"
            aria-label="Note actions"
            onClick={(e) =>
              openMenu(
                e,
                [
                  ...modeItems,
                  ...(canAsk()
                    ? [
                        {
                          label: 'Ask about this note…',
                          separated: true,
                          onSelect: () => askAboutNote(entry.path),
                        },
                      ]
                    : []),
                  ...(owner
                    ? []
                    : [
                        encrypted
                          ? { label: 'Remove encryption…', separated: true, onSelect: () => decryptNoteFlow(path) }
                          : { label: 'Encrypt note…', separated: true, onSelect: () => encryptNoteFlow(path) },
                        // A phone in live preview has no formatting row to
                        // offer it from, and the editor keeps its selection
                        // while this menu is open.
                        ...(!encrypted && viewRef.current?.state.selection.main.empty === false
                          ? [{ label: 'Encrypt selection', onSelect: () => encryptSelectionFlow(viewRef.current) }]
                          : []),
                      ]),
                  ...(sealedView
                    ? []
                    : [
                        {
                          // On a phone the print sheet is also where a PDF comes
                          // from: Save to Files, or share it on.
                          label: 'Print or save as PDF',
                          separated: true,
                          onSelect: () => void printNote(path),
                        },
                      ]),
                  {
                    label: 'Version history',
                    onSelect: () => {
                      historyOpen.value = true
                    },
                  },
                  {
                    label: 'Delete note',
                    danger: true,
                    separated: true,
                    onSelect: async () => {
                      if (!confirmDelete(path, entry.title)) return
                      saveRef.current.flush()
                      await deleteNote(path)
                      activePath.value = undefined
                      closeMobileEditor()
                      notify('Moved to Deleted')
                    },
                  },
                ],
                entry.title,
              )
            }
          >
            <IconDots size={19} />
          </button>
        ) : (
          <>
            <button
              class="icon-btn"
              aria-label="Editor mode"
              title={`Editor mode: ${EDITOR_MODES.find((m) => m.id === mode)?.label} (⌘⇧M cycles)`}
              onClick={(e) => openMenu(e, modeItems, 'Editor mode')}
            >
              {mode === 'rich' ? <IconRichText /> : mode === 'live' ? <IconEye /> : <IconCode />}
            </button>
            <button
              class="icon-btn"
              onClick={() => (historyOpen.value = true)}
              title="Version history"
            >
              <IconHistory />
            </button>
            {/*
              * A popped-out window is one note and no app around it: deleting
              * from it would leave an empty window with nowhere to go, and the
              * calendar rail it would toggle is not in this window to show.
              * Both are a click away in the window it came from.
              */}
            {!detached && (
              <>
                <button
                  class="icon-btn"
                  onClick={async () => {
                    if (!confirmDelete(path, entry.title, true)) return
                    saveRef.current.flush()
                    await deleteNote(path)
                    activePath.value = undefined
                    notify('Moved to Deleted')
                  }}
                  title="Delete note"
                >
                  <IconTrash />
                </button>
                <FocusButton path={path} flush={flush} />
                {/*
                  * There is no rail in focus mode to toggle, so the button that
                  * toggles it would be a light that turns on and off with
                  * nothing behind it. It comes back with the panels.
                  */}
                {!editorMaximized.value && (
                  <button
                    class="icon-btn"
                    aria-pressed={railState.value !== 'hidden'}
                    onClick={toggleRail}
                    title="Calendar and tasks (⌘⇧R)"
                  >
                    <IconRail />
                  </button>
                )}
              </>
            )}
          </>
        )}
      </div>

      {/*
        * The list's rows have no buttons on them — a right-click menu and a
        * swipe cover that — but a note you have opened out of Deleted is off
        * the list, and this banner is the only thing on screen that knows it
        * is deleted at all. So it keeps its two.
        */}
      {trashed && (
        <div class="trash-banner">
          <span>Deleted. Restore it to make changes.</span>
          <span class="spacer" />
          <button
            class="row-action"
            onClick={async () => {
              const p = await restoreFromTrash(path)
              activePath.value = p
              notify('Restored')
            }}
          >
            Restore
          </button>
          <button
            class="row-action row-action-danger"
            onClick={async () => {
              const name = trashTitle(path)
              if (!confirm(`Permanently delete "${name}"? This cannot be undone.`)) return
              await purge(path)
              activePath.value = undefined
              if (compact) closeMobileEditor()
              notify(`Deleted "${name}" for good`)
            }}
          >
            Delete
          </button>
        </div>
      )}

      {/*
        * An imported note says whose it is, where the trash says a note is
        * deleted, and offers the one way to change it: take it off the
        * importer's hands. Named after the provider because "an external
        * source" is not something anybody can go and look at.
        */}
      {!trashed && owner && (
        <div class="trash-banner source-banner">
          <span>Kept up to date from {owner}, so it can't be edited here.</span>
          <span class="spacer" />
          {/*
            * First, because it is what an import is usually opened for: your
            * own notes on the meeting or the person, linked to it, while the
            * import itself keeps up with the calendar or the address book.
            */}
          <button
            class="row-action"
            title={
              importKind(path) === 'contact'
                ? 'Open your notes on this person, or start them'
                : 'Open your notes on this meeting, or start them'
            }
            onClick={() => void openNotesAbout(path)}
          >
            Write notes
          </button>
          <button
            class="row-action"
            title={`Stop ${owner} updating this note, and file it with your own`}
            onClick={() => void detachAndOpen(path, owner)}
          >
            Detach from {owner}
          </button>
        </div>
      )}

      {rich && !compact && !trashed && !reading && (
        <FormatBar variant="bar" getView={() => viewRef.current} />
      )}

      {/*
        * Apple Notes' one piece of chrome inside the page: when the note was
        * last touched, centred and faint.
        *
        * In rich text it is also the way in to the note's properties, which
        * are hidden there rather than sitting at the top of the page as YAML.
        * The date is the right place for it — it is already the line that says
        * what this note *is* rather than what it says, and a permanent
        * "Properties" button over every note would be chrome the other two
        * modes manage without.
        */}
      {file && (
        <div key="date" class="editor-date" title={`Created ${longDateTime(file.ctime)}`}>
          {rich && !trashed ? (
            <button
              class="editor-date-button"
              aria-expanded={propertiesOpen.value}
              title={`Created ${longDateTime(file.ctime)} — click for the note's properties`}
              onClick={() => (propertiesOpen.value = !propertiesOpen.value)}
            >
              {longDateTime(file.mtime)}
            </button>
          ) : (
            longDateTime(file.mtime)
          )}
        </div>
      )}

      {/*
        * A locked note's properties are all of it that can be read or changed,
        * so they are shown open, in every editor mode.
        */}
      {!trashed && ((rich && propertiesOpen.value) || sealedView) && (
        <Properties
          /*
           * One panel per note, and the editor only while it holds this note.
           * The render that switches notes comes before the effect that tears
           * the old editor down, so an encrypted note opening without one
           * (locked) read the note just left, and kept showing its properties.
           */
          key={`properties:${path}`}
          path={path}
          getText={() =>
            (pathRef.current === path ? viewRef.current?.state.doc.toString() : undefined) ??
            getRaw(path)?.text ??
            ''
          }
          getView={() => (pathRef.current === path ? viewRef.current : null)}
          readOnly={!!owner}
        />
      )}

      {/*
        * Keyed, along with the date and the properties panel above it.
        *
        * Preact matches unkeyed children by tag, so a <div> that appears or
        * changes shape above this one is otherwise matched against *this* div:
        * the element the editor is mounted in gets handed to the panel, and the
        * note is emptied out of the DOM. It does not come back either — the
        * editor is built once per note and reconfigured in place, so nothing
        * would rebuild it. A key at each end of the mix-up is what prevents it.
        */}
      <div key="body" class="editor-body">
        {sealedView ? (
          <SealedPanel failure={failure} />
        ) : (
          <div class="editor-host" ref={hostRef} />
        )}
      </div>

      {floatBar && <FormatBar variant="float" getView={() => viewRef.current} />}

      {/*
        * The composer, on conversation notes only.
        *
        * Read off the buffer rather than off the file on disk, so that turning a
        * note into a conversation — by typing `type: conversation` into its
        * frontmatter — brings the strip up as you finish the word, and deleting
        * the line takes it away again. It is a property of the note, so the note
        * is what decides.
        *
        * Shown while the note is being *read*, unlike the formatting bar. Reading
        * mode means "no caret in the text", which is the normal way to look at a
        * conversation — and the composer is not a caret, it is the only way to
        * add to one. Gating it on editing would mean pressing the pencil before
        * every question, on a note whose entire purpose is the questions.
        *
        * Not in the trash, where nothing may write to the note at all. Hidden
        * while the phone's floating formatting row is up: that is while the
        * note itself has the keyboard, and two strips on top of the keys would
        * leave next to nothing of the conversation.
        */}
      {!trashed && !owner && !sealedView && canAsk() && isConversation(noteText) && !floatBar && (
          <Composer getView={() => viewRef.current} text={noteText} path={path} />
        )}
    </div>
  )
}

/**
 * Where an encrypted note's body would be, while it cannot be read: the vault
 * is locked, or the body will not decrypt (docs/encryption.md §9).
 */
function SealedPanel({ failure }: { failure?: unknown }) {
  return (
    <div class="popped-card sealed-card">
      <IconLock size={24} />
      <h3>{failure ? 'This note can’t be decrypted' : 'Encrypted'}</h3>
      <p>
        {failure
          ? explain(failure, false)
          : 'Unlock the vault to read and edit this note. Its properties can be changed while it’s locked.'}
      </p>
      <div class="popped-actions">
        {failure ? (
          <button class="row-action" onClick={() => (historyOpen.value = true)}>
            Version history
          </button>
        ) : (
          <button class="row-action" onClick={() => openEncryptionDialog({ kind: 'unlock' })}>
            Unlock
          </button>
        )}
      </div>
    </div>
  )
}

/**
 * Focus mode, and — with Shift held — the way out of the window altogether.
 *
 * One button for two things, the way Gmail's compose window does it: press it
 * and the note takes the whole app; hold Shift and it becomes a popout, which
 * hands the note to a window of its own. The icon changes under the pointer so
 * the second one is discoverable at all, and Shift-click works whether or not
 * anybody waited to watch it change.
 *
 * Shift is only listened for while the pointer is actually over the button.
 * Watching it the whole time would re-render this pane on every capital letter
 * typed into the note, which is a lot of work for an icon nobody is looking at.
 */
function FocusButton({ path, flush }: { path: string; flush: () => void }) {
  const [hovering, setHovering] = useState(false)
  const [shift, setShift] = useState(false)
  const maximized = editorMaximized.value
  const offersPopout = hovering && shift && canPopOut()

  useEffect(() => {
    if (!hovering) {
      setShift(false)
      return
    }
    const track = (e: KeyboardEvent) => setShift(e.shiftKey)
    addEventListener('keydown', track)
    addEventListener('keyup', track)
    return () => {
      removeEventListener('keydown', track)
      removeEventListener('keyup', track)
    }
  }, [hovering])

  const label = offersPopout
    ? 'Open in a new window'
    : maximized
      ? 'Leave focus mode'
      : 'Focus mode'

  return (
    <button
      class="icon-btn"
      aria-label={label}
      aria-pressed={maximized}
      title={
        canPopOut()
          ? `${maximized ? 'Leave focus mode' : 'Focus mode'} (⌘⇧F) — hold Shift for a new window`
          : `${maximized ? 'Leave focus mode' : 'Focus mode'} (⌘⇧F)`
      }
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
      onClick={(e) => {
        // `e.shiftKey`, not the hover state: the key as it is at the moment of
        // the click is what the person actually asked for.
        if (e.shiftKey && canPopOut()) {
          /*
           * Flushed here rather than left to the rebuild effect, so the write
           * is already on its way to IndexedDB while the new window is still
           * loading and it opens on the last thing typed.
           */
          flush()
          editorMaximized.value = false
          if (!openPopout(path))
            notify('Your browser blocked the new window. Allow pop-ups for Slate.', 'error')
          return
        }
        editorMaximized.value = !maximized
      }}
    >
      {offersPopout ? <IconPopout /> : maximized ? <IconMinimize /> : <IconMaximize />}
    </button>
  )
}

/**
 * Create a note and open it ready to write in — the one path every "new note"
 * in the app goes through, so a folder's template applies wherever a note is
 * made rather than only from the button someone remembered to wire up.
 *
 * `seed` is text the caller needs in the note whatever else happens: the tags
 * that make it match the Tag Folder it was created from, a first checkbox. It
 * goes after the template. `fallback` is the body to use only when no template
 * applies, for the callers that already had boilerplate of their own.
 */
export async function newNoteInFolder(
  folder: string,
  title: string = UNTITLED,
  opts: { seed?: string; fallback?: string } = {},
) {
  const t = templateBodyFor(folder, title)
  const body = `${t ? t.text : (opts.fallback ?? '')}${opts.seed ?? ''}`
  const p = await createNote(folder, title, body)
  // Until something is written in it: left as it was made, it goes again.
  holdProvisional(p)
  openNote(p, { editing: true, caret: t?.caret })
  return p
}
