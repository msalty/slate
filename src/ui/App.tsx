import { useEffect } from 'preact/hooks'
import { Sidebar } from './Sidebar'
import { NoteList } from './NoteList'
import { EditorPane, newNoteInFolder } from './EditorPane'
import { RightRail } from './RightRail'
import { CommandPalette } from './CommandPalette'
import { Settings } from './Settings'
import { VersionHistory } from './VersionHistory'
import { Lightbox } from './Lightbox'
import { ContextMenu } from './Menu'
import { TagFolderDialog } from './TagFolderDialog'
import { LinkDialog } from './LinkDialog'
import { FilePicker } from './FilePicker'
import { FileUsesDialog } from './FileUsesDialog'
import { NotePicker } from './NotePicker'
import { PromptDialog } from './PromptDialog'
import { openSecretMenu } from './encryptionUi'
import type { SecretMenuRequest } from '../editor/secrets'
import { EncryptionDialog } from './EncryptionDialog'
import { VaultLock } from './VaultLock'
import { lastLock } from '../core/encryption'
import { ConfirmDialog } from './ConfirmDialog'
import { SharedDialogs } from './SharedView'
import { escapeClaimed, modalOpen } from './modal'
import { NewEventDialog } from './NewEventDialog'
import { SuggestNameDialog } from './SuggestNameDialog'
import { TranscribeDialog } from './TranscribeDialog'
import { TransformDialog, canTransform, openTransform } from './TransformDialog'
import { SummaryDialog } from './SummaryDialog'
import { AskDialog } from './AskDialog'
import { MissingBanner } from './MissingBanner'
import { PaneResizer } from './PaneResizer'
import { editLinkAtCaret, handleUriClick } from './linkActions'
import { openDueMenu } from './DueMenu'
import { onTableBandRequest } from './tableMenu'
import { applyDue } from '../editor/due'
import { Browse } from './Browse'
import { MobileCalendar, MobileNav, MobileTasks } from './Mobile'
import { QuickAdd, closeQuickAdd, openQuickAdd, quickAddOpen } from './QuickAdd'
import { clearedSearch, parseLaunchIntent } from '../core/capture'
import { parseConnectLink, withoutConnectLink } from '../core/connectlink'
import { settings, update } from '../core/settings'
import { connectBackend } from '../app/backend'
import { askServerAi } from '../app/serverai'
import { reconnectFromUi } from './folderReconnect'
import { printNote } from './printNote'
import { answerMissing, missing, recentConflicts, recentFailures, status, sync } from '../core/sync'
import {
  answerFolderMissing,
  folderConflicts,
  folderConnected,
  folderFailures,
  folderMissing,
  folderName,
  folderNeedsPermission,
  folderStatus,
  folderSync,
  folderProblem,
} from '../core/foldersync'
import { isAttachment, ready, resolveLinkFrom, settleVault } from '../core/vault'
import {
  activePath,
  anchorTarget,
  closeMobileEditor,
  editorMaximized,
  closePlace,
  enterCompact,
  goToScope,
  historyDepth,
  justSwipedBack,
  markHistory,
  lightboxPath,
  mobileEditorOpen,
  mobileTab,
  nextEditorMode,
  notify,
  openDailyNote,
  openNote,
  openPalette,
  paletteOpen,
  propertiesOpen,
  scope,
  settingsOpen,
  openSettings,
  connectLink,
  visibleNotes,
} from './state'
import { Toaster } from './Toast'
import { InstallBanner } from './InstallBanner'
import { ServerBanner, serverNotice } from './ServerCard'
import { askServer, watchCheckIns } from '../app/server'
import { installMirror, resumePopouts } from './popout'
import {
  closeDrawer,
  drawer,
  installKeyboardWatcher,
  installLayoutWatcher,
  layoutMode,
  leavingDrawer,
  listInline,
  panelsAnimating,
  railMounted,
  railState,
  sidebarMounted,
  sidebarState,
  toggleRail,
  toggleSidebar,
} from './layout'
import { VaultSwitcher } from './VaultSwitcher'
import { activeVault, hasMultipleVaults } from '../core/vaults'
import { relativeTime, startOfDay } from '../core/util'
import { IconFolder, IconSettings, IconSync, IconWarn } from './Icons'

export function App() {
  const s = settings.value
  const mode = layoutMode.value
  /*
   * Focus mode: the note takes the window and every panel stands down. A phone
   * has nothing to hide — its editor is already the whole screen — so the flag
   * is only ever read outside compact, which is also why crossing a breakpoint
   * with it set restores the panels rather than losing the mode.
   */
  const zen = mode !== 'compact' && editorMaximized.value

  /*
   * Both engines' news, in one banner each.
   *
   * A conflict copy made by the folder sweep is exactly as worth knowing about
   * as one made by the server — more so, arguably, since the other editor
   * involved is open on the same desk. Reading only the cloud engine's signals
   * meant a note edited in Obsidian and in Slate at once was resolved correctly
   * and then said nothing about it, leaving a `(conflict — …)` file to be found
   * by accident.
   */
  const conflicts = [...recentConflicts.value, ...folderConflicts.value]
  const failures = [...recentFailures.value, ...folderFailures.value]
  const clearConflicts = () => {
    recentConflicts.value = []
    folderConflicts.value = []
  }
  const clearFailures = () => {
    recentFailures.value = []
    folderFailures.value = []
  }

  /* ---- layout ------------------------------------------------------ */
  useEffect(() => installLayoutWatcher(), [])
  useEffect(() => installKeyboardWatcher(), [])

  /*
   * Two ordinary tabs of the vault are the same arrangement as a popout and the
   * window that opened it: two copies of the app over one IndexedDB, each with
   * its own in-memory picture of every file. Without a word between them, a save
   * in one is invisible to the other, and the other's next write is made from
   * what it was holding before — so the mirror goes in wherever the app boots,
   * not only where a note has been popped out.
   *
   * Notes that were popped out before this window was reloaded are still out
   * there too, and this window has forgotten them; asking is a no-op in a
   * session that has never popped anything out.
   */
  useEffect(() => {
    installMirror()
    resumePopouts()
  }, [])

  /*
   * The vault locking itself is worth a word: the next encrypted note will ask
   * for the password, and without this nobody would know why.
   */
  useEffect(
    () =>
      lastLock.subscribe((lock) => {
        if (!lock) return
        if (lock.reason === 'idle') {
          notify(`Vault locked after ${settings.peek().autoLockMinutes} minutes without use.`)
        } else if (lock.reason === 'keyring-changed') {
          notify('This vault’s encryption keys changed on another device. Unlock again to carry on.', 'error')
        }
      }),
    [],
  )

  /* ---- theme ------------------------------------------------------- */
  useEffect(() => {
    const root = document.documentElement
    if (s.theme === 'system') root.removeAttribute('data-theme')
    else root.setAttribute('data-theme', s.theme)
    document
      .querySelector('meta[name="color-scheme"]')
      ?.setAttribute('content', s.theme === 'system' ? 'light dark' : s.theme)
    // For the script in index.html, which runs before the settings can be read.
    try {
      if (s.theme === 'system') localStorage.removeItem('slate.theme')
      else localStorage.setItem('slate.theme', s.theme)
    } catch {
      // Storage refused: the theme still applies, a moment later at launch.
    }
    /*
     * Read the colour off the root element, which is where the theme tokens
     * resolve for the system chrome: Android colours the navigation bar from
     * the root background and the status bar from this meta tag, so taking
     * both from the same element is what keeps the two ends of the screen
     * agreeing with the app between them.
     *
     * Every tag, not the first one: index.html ships a light and a dark
     * theme-color, and the browser honours whichever one's media matches. An
     * in-app override is not a media query and cannot be expressed as one, so
     * the only way to be sure the tag that wins is the one carrying the theme
     * the user actually chose is for all of them to agree.
     */
    const apply = () => {
      const c = getComputedStyle(root).backgroundColor
      for (const m of document.querySelectorAll('meta[name="theme-color"]')) {
        m.setAttribute('content', c)
      }
    }
    apply()
    /*
     * On 'system' the colour is the phone's to decide, and the phone can
     * change its mind while the app is open — sunset, or a scheduled dark
     * mode. The tokens follow that on their own through the media query; the
     * meta tag is a manual copy of them, so it has to be told.
     */
    if (s.theme !== 'system') return
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    mq.addEventListener('change', apply)
    return () => mq.removeEventListener('change', apply)
  }, [s.theme])

  /*
   * The window says which vault it is showing, once there is a choice.
   *
   * Two vaults open side by side is the arrangement this feature is for on a
   * desktop, and two windows called "Slate" in the switcher, the taskbar and
   * the tab strip is how you end up writing the wrong thing in the wrong one.
   */
  useEffect(() => {
    const v = activeVault()
    document.title = hasMultipleVaults() && v ? `${v.name} — Slate` : 'Slate'
  }, [activeVault()?.name, hasMultipleVaults()])

  /* ---- the server this came from, if it is Slate's own --------------- */
  useEffect(() => {
    void askServer()
    return watchCheckIns()
  }, [])
  const notice = serverNotice()

  /* ---- backend ----------------------------------------------------- */
  useEffect(() => {
    // With AI from the server in use, a change made there arrives by itself.
    void connectBackend().then(() => {
      if (settings.peek().ai.provider === 'server') void askServerAi()
    })
  }, [
    s.backend,
    s.webdav.url,
    s.webdav.username,
    s.webdav.password,
    s.webdav.root,
    s.gdrive.clientId,
    s.gdrive.folderName,
    s.autoSync,
    s.syncIntervalSec,
    s.folder.enabled,
    s.folder.pollSec,
  ])

  /* ---- links, tags and embeds coming out of the editor -------------- */
  useEffect(() => {
    const onLink = async (e: Event) => {
      const { target, exists, anchor, from } = (
        e as CustomEvent<{ target: string; exists: boolean; anchor?: string; from?: string }>
      ).detail
      /*
       * `[[#Costs]]` names no note, because it means this one — so the note it
       * opens is the note it was clicked in. Which also means there is nothing
       * to create when it does not resolve: an empty target is never an
       * invitation to make a note with no name.
       */
      // A note that has just arrived by sync is there to open, not to create.
      settleVault()
      const path = target ? resolveLinkFrom(target, from ?? activePath.value ?? '') : activePath.value
      // `[[attachments/invoice.pdf]]` is a file, not a note: it opens the way
      // the same file embedded does, in the viewer.
      if (path && isAttachment(path)) {
        lightboxPath.value = path
        return
      }
      if (path) {
        openNote(path, anchorTarget(path, anchor))
        return
      }
      if (!target) return
      if (!exists) {
        await newNoteInFolder('', target, { fallback: `# ${target}\n\n` })
        notify(`Created "${target}"`)
      }
    }
    const onLightbox = (e: Event) => {
      lightboxPath.value = (e as CustomEvent<{ path: string }>).detail.path
    }
    const onUri = (e: Event) => {
      handleUriClick(
        (e as CustomEvent<Parameters<typeof handleUriClick>[0]>).detail,
      )
    }
    const onLinkDialog = () => editLinkAtCaret()
    // An inline secret's chip: reveal, copy, edit, decrypt.
    const onSecret = (e: Event) => openSecretMenu((e as CustomEvent<SecretMenuRequest>).detail)
    const onDue = (e: Event) => {
      const { x, y, pos, current } = (
        e as CustomEvent<{ x: number; y: number; pos: number; current?: number }>
      ).detail
      openDueMenu({ clientX: x, clientY: y }, current, (date) => applyDue(pos, date))
    }
    const onTag = (e: Event) => {
      goToScope({ kind: 'tag', tag: (e as CustomEvent<{ tag: string }>).detail.tag })
    }
    // Clicking a `$(property)` in the body: the same form the note's date
    // opens, asked for from the value that needs changing.
    const onProperties = () => (propertiesOpen.value = true)
    addEventListener('slate:properties', onProperties)
    addEventListener('slate:open-link', onLink)
    addEventListener('slate:lightbox', onLightbox)
    addEventListener('slate:open-tag', onTag)
    addEventListener('slate:uri', onUri)
    addEventListener('slate:link-dialog', onLinkDialog)
    addEventListener('slate:due', onDue)
    addEventListener('slate:secret', onSecret)
    addEventListener('slate:table-band', onTableBandRequest)
    return () => {
      removeEventListener('slate:properties', onProperties)
      removeEventListener('slate:open-link', onLink)
      removeEventListener('slate:lightbox', onLightbox)
      removeEventListener('slate:open-tag', onTag)
      removeEventListener('slate:uri', onUri)
      removeEventListener('slate:link-dialog', onLinkDialog)
      removeEventListener('slate:due', onDue)
      removeEventListener('slate:secret', onSecret)
      removeEventListener('slate:table-band', onTableBandRequest)
    }
  }, [])

  /* ---- keyboard ----------------------------------------------------- */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey
      if (!mod) {
        if (e.key !== 'Escape') return
        if (drawer.value) {
          closeDrawer()
          return
        }
        /*
         * Escape leaves focus mode — but only once the note has stopped being
         * written in. The editor answers Escape first by handing the caret
         * back (see EditorPane), and that same keypress must not also throw
         * the panels back up: one Escape puts the pen down, the next one
         * leaves. Anything with its own Escape — a dialog, the palette, the
         * lightbox — is likewise still busy with this one.
         */
        const inEditor = !!(e.target as HTMLElement | null)?.closest?.('.cm-editor')
        /*
         * Asked of the page rather than of a list of signals.
         *
         * It used to name four — the palette, settings, history, the lightbox —
         * and there are fourteen. Every one of them but the lightbox draws a
         * scrim, because that is what being modal *is* here, so asking whether
         * one is on screen asks the question directly and cannot fall behind a
         * list somebody has to remember to add to. The New Event dialog was the
         * one that noticed: Escape closed it and left focus mode in the same
         * keypress, and during a save, when it rightly refused to close, Escape
         * still threw the panels back up.
         *
         * Three questions, cheapest and most certain first. Has anything
         * already *claimed* this Escape — the lightbox does, and so does every
         * dialog that closes on it — in which case it is spoken for. Is a modal
         * layer on the stack at all. And failing both, does the element the key
         * was pressed in sit inside a scrim: a dialog answers Escape by closing
         * itself, so the scrim can be gone from the page by the time this runs,
         * but the target still has it as an ancestor, detached or not. A
         * context menu's scrim is called something else, and being left out of
         * that last question is how one of them used to close and drop out of
         * focus mode on the same key.
         */
        const dialog =
          escapeClaimed(e) ||
          modalOpen() ||
          !!(e.target as HTMLElement | null)?.closest?.('.scrim, .menu-scrim') ||
          !!lightboxPath.value
        if (editorMaximized.value && !inEditor && !dialog) editorMaximized.value = false
        return
      }
      const k = e.key.toLowerCase()

      if (k === 'k' && !e.shiftKey) {
        /*
         * From inside the editor too, which it did not used to be.
         *
         * ⌘K was the wikilink while writing and the palette everywhere else, so
         * the one shortcut for reaching anything in the app was the one
         * shortcut that did not work where people actually are. The wikilink
         * moved to ⌘⇧K; this is now unconditional.
         */
        e.preventDefault()
        paletteOpen.value = !paletteOpen.value
      } else if (k === 'n' && !e.shiftKey) {
        e.preventDefault()
        void newNoteInFolder(scope.value.kind === 'folder' ? scope.value.path : '')
      } else if (k === 's' && !e.shiftKey) {
        e.preventDefault()
        void sync()
      } else if (k === 'p' && !e.shiftKey) {
        /*
         * The browser's own ⌘P would print the app — panels, list and all —
         * which is never what anybody pressing it here means. It prints the
         * note instead, and the dialog it opens is where "Save as PDF" is.
         */
        e.preventDefault()
        const path = activePath.value
        if (path) void printNote(path)
        else notify('Open a note to print it.')
      } else if (k === ',') {
        e.preventDefault()
        settingsOpen.value = true
      } else if (k === '\\') {
        e.preventDefault()
        toggleSidebar()
      } else if (k === 'r' && e.shiftKey) {
        e.preventDefault()
        toggleRail()
      } else if (k === 'm' && e.shiftKey) {
        e.preventDefault()
        update({ editorMode: nextEditorMode(settings.value.editorMode) })
      } else if (k === 'f' && e.shiftKey) {
        // Nothing to maximise on a phone, where the editor is the screen.
        if (layoutMode.value === 'compact') return
        e.preventDefault()
        editorMaximized.value = !editorMaximized.value
      } else if (k === 'o' && e.shiftKey) {
        /*
         * The outline, which is the palette on `@` — so it reaches the editor
         * the same way ⌘K does, and there is one list to learn rather than a
         * panel somewhere with its own behaviour. Nothing to show without a
         * note; the palette says so rather than opening on an empty list.
         */
        e.preventDefault()
        openPalette('@')
      } else if (k === 'u' && e.shiftKey) {
        /*
         * Reached from inside the editor, unlike ⌘K — which is the point. It
         * acts on the selection, so the caret is necessarily in the text and
         * the hand is on the keyboard that just made it.
         */
        if (!canTransform()) return
        e.preventDefault()
        openTransform()
      }
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [])

  /* ---- what the URL asked for on the way in ------------------------- */
  /*
   * A launcher shortcut, the Android share sheet, or an iOS Shortcut pointed
   * at the same URL. The parameters are cleared before anything is written, so
   * a reload — or a tab the browser restores tomorrow — cannot capture the
   * same line twice; that also makes this effect a no-op on every run after
   * the first, since there is then nothing left in the URL to parse.
   */
  useEffect(() => {
    if (!ready.value) return
    const intent = parseLaunchIntent(location.search)
    if (!intent) return
    history.replaceState(
      null,
      '',
      `${location.pathname}${clearedSearch(location.search)}${location.hash}`,
    )
    if (intent.kind === 'daily') void openDailyNote(startOfDay(Date.now()))
    else openQuickAdd({ mode: intent.mode, text: intent.text })
  }, [ready.value])

  /*
   * A setup link, as the container's admin page shows in a QR code: Settings
   * opens on Sync with the details filled in. Nothing is saved or connected
   * until the password is typed and "Connect and test" pressed. Cleared from
   * the address first, like the launch parameters above.
   */
  useEffect(() => {
    if (!ready.value) return
    const link = parseConnectLink(location.search, location.origin)
    if (!new URLSearchParams(location.search).has('connect')) return
    history.replaceState(null, '', `${location.pathname}${withoutConnectLink(location.search)}${location.hash}`)
    if (!link) {
      notify('That setup link is not for this server, so it was ignored.', 'error')
      return
    }
    connectLink.value = link
    openSettings('sync')
  }, [ready.value])

  /* ---- select something sensible on first load ---------------------- */
  useEffect(() => {
    if (!ready.value || activePath.value) return
    // Never auto-open a note on a phone: it would land the user in the editor
    // instead of their list.
    if (layoutMode.value !== 'compact') {
      const first = visibleNotes.value[0]
      if (first) activePath.value = first.path
    }
  }, [ready.value])

  /* ---- Android back button closes the editor before leaving the app -- */
  useEffect(() => {
    if (mode !== 'compact') return
    const onPop = () => {
      // Innermost first: the capture sheet is over everything else, so Back
      // puts it away rather than leaving the app from underneath it.
      if (quickAddOpen.value) closeQuickAdd()
      else if (lightboxPath.value) lightboxPath.value = undefined
      /*
       * A menu or a dialog is over whatever opened it, and Escape already
       * closes the top one, so Back is that key.
       */
      else if (modalOpen())
        (document.activeElement ?? document.body).dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        )
      else if (mobileEditorOpen.value) closeMobileEditor()
      // No slide of its own: iOS has already moved the screen under the finger.
      else if (mobileTab.value === 'browse' && !justSwipedBack()) closePlace(undefined)
      // Every screen made its own entry on the way in; this is the last one.
      if (!historyDepth()) markHistory()
    }
    enterCompact()
    markHistory()
    addEventListener('popstate', onPop)
    return () => removeEventListener('popstate', onPop)
  }, [mode])

  if (!ready.value) {
    return (
      <div class="empty" style={{ marginTop: '30vh' }}>
        Opening your vault…
      </div>
    )
  }

  const editorOverlay = mode === 'compact' && mobileEditorOpen.value && !!activePath.value

  return (
    <>
      <div
        class="shell"
        data-mode={mode}
        data-sidebar={sidebarState.value}
        data-rail={railState.value}
        data-list={listInline.value ? '1' : '0'}
        data-zen={zen ? '1' : '0'}
        /*
         * Whether the panels may move rather than jump. Set only by a toggle and
         * only for as long as the movement lasts — see layout.ts, where the
         * reasoning about resizes lives.
         */
        data-animate={panelsAnimating.value ? '1' : '0'}
        /*
         * Only once there is more than one vault. A colour that identifies a
         * set of one identifies nothing, and a stripe down the sidebar of an
         * app nobody has asked to keep two things apart is decoration.
         */
        data-vaults={hasMultipleVaults() ? 'multi' : 'one'}
        /*
         * The grid reads these; the resizers write them straight to the DOM
         * while dragging, so a resize costs one custom property, not a render.
         */
        style={{
          '--sidebar-w': `${s.sidebarWidth}px`,
          '--list-w': `${s.listWidth}px`,
          '--vault-colour': activeVault()?.colour ?? 'transparent',
        }}
      >
        {/*
          --- sidebar: inline on wide, a drawer otherwise ---

          Mounted rather than shown: on wide it stays in the tree while hidden so
          its column has something to collapse, and a drawer outlives its own
          close by the length of the slide out. `sidebarState` still says whether
          it is actually showing.
        */}
        {sidebarMounted.value && (
          <div
            class="pane sidebar"
            data-floating={
              sidebarState.value === 'floating' || leavingDrawer.value === 'sidebar' ? '1' : '0'
            }
            data-closing={leavingDrawer.value === 'sidebar' ? '1' : '0'}
          >
            <div class="pane-head">
              <VaultSwitcher />
              <span class="spacer" />
              <VaultLock />
              <button
                class="icon-btn"
                onClick={() => (settingsOpen.value = true)}
                title="Settings (⌘,)"
              >
                <IconSettings />
              </button>
            </div>
            <Sidebar />
            {sidebarState.value === 'inline' && (
              <PaneResizer
                variable="--sidebar-w"
                setting="sidebarWidth"
                min={170}
                max={420}
                fallback={232}
                label="Resize the sidebar"
              />
            )}
          </div>
        )}

        {/* --- the main columns --- */}
        {mode === 'compact' ? (
          <div class="mobile-stack">
            {mobileTab.value === 'notes' && <NoteList />}
            {mobileTab.value === 'tasks' && <MobileTasks />}
            {mobileTab.value === 'calendar' && <MobileCalendar />}
            {mobileTab.value === 'browse' && <Browse />}
            <MobileNav />
            {editorOverlay && (
              <div class="editor-overlay">
                <EditorPane />
              </div>
            )}
          </div>
        ) : (
          <>
            <NoteList>
              <PaneResizer
                variable="--list-w"
                setting="listWidth"
                min={240}
                max={560}
                fallback={320}
                label="Resize the note list"
              />
            </NoteList>
            <EditorPane />
          </>
        )}

        {/* --- calendar rail: inline when there's room, a drawer otherwise --- */}
        {railMounted.value && (
          <div
            class="rail-host"
            data-floating={
              railState.value === 'floating' || leavingDrawer.value === 'rail' ? '1' : '0'
            }
            data-closing={leavingDrawer.value === 'rail' ? '1' : '0'}
          >
            <RightRail />
          </div>
        )}

        {/* --- one scrim for whichever drawer is open, and for the one leaving --- */}
        {(drawer.value || leavingDrawer.value) && mode !== 'compact' && (
          <div
            class="drawer-scrim"
            data-closing={drawer.value ? '0' : '1'}
            onClick={closeDrawer}
            aria-hidden="true"
          />
        )}
      </div>

      {conflicts.length > 0 && (
        <div class="conflict-banner">
          <IconWarn size={14} />
          <span style={{ flex: 1 }}>
            {conflicts.length} note
            {conflicts.length === 1 ? ' was' : 's were'} edited in two places. Both versions were
            kept.
          </span>
          <button
            class="status-btn"
            onClick={() => {
              openNote(conflicts[0])
              clearConflicts()
            }}
          >
            Review
          </button>
          <button class="status-btn" onClick={clearConflicts}>
            Dismiss
          </button>
        </div>
      )}

      {/*
       * Files the last run could not carry. A sync that quietly gives up on
       * some of the vault while reporting success is worse than one that
       * fails outright, because nothing ever prompts anyone to look. They are
       * still pending and the next run retries them; this is so the retry is
       * not the only thing that knows.
       */}
      <MissingBanner paths={missing.value} where="the server" answer={answerMissing} />
      <MissingBanner paths={folderMissing.value} where={`“${folderName.value}”`} answer={answerFolderMissing} />

      {failures.length > 0 && (
        <div class="conflict-banner">
          <IconWarn size={14} />
          <span style={{ flex: 1 }}>
            {failures.length} file
            {failures.length === 1 ? '' : 's'} could not sync ({failures[0].path}
            {failures.length > 1 ? ' and others' : ''}). They are still saved here and will be
            tried again.
          </span>
          <button
            class="status-btn"
            onClick={() => {
              void sync()
              if (folderConnected.value) void folderSync()
            }}
          >
            Retry now
          </button>
          <button class="status-btn" onClick={clearFailures}>
            Dismiss
          </button>
        </div>
      )}

      {/*
       * Asking to install waits its turn behind the two banners above, which
       * are about notes, and stays off a note being written on a phone.
       */}
      {conflicts.length === 0 &&
        failures.length === 0 &&
        missing.value.length + folderMissing.value.length === 0 &&
        !editorOverlay &&
        (notice ? <ServerBanner what={notice} /> : <InstallBanner />)}

      {mode !== 'compact' && !zen && <StatusBar />}
      <CommandPalette />
      <Settings />
      <VersionHistory />
      <TagFolderDialog />
      <LinkDialog />
      <FilePicker />
      <NotePicker />
      <PromptDialog />
      <SharedDialogs />
      <EncryptionDialog />
      <ConfirmDialog />
      <NewEventDialog />
      <Lightbox />
      <FileUsesDialog />
      <SuggestNameDialog />
      <TranscribeDialog />
      <TransformDialog />
      <SummaryDialog />
      <AskDialog />
      <ContextMenu />
      <QuickAdd />
      <Toaster />
    </>
  )
}

/**
 * The connected folder's corner of the status bar.
 *
 * Only ever one of three things: nothing at all, the folder's name, or a button
 * — because the one state a folder can get into that the app cannot fix for
 * itself is a lost permission, and the only way out of it is a click. Leaving
 * that to be discovered in Settings would mean a folder that has quietly
 * stopped keeping up with the vault and says so nowhere anybody is looking.
 */
function FolderStatus() {
  if (folderNeedsPermission.value) {
    return (
      <button
        class="status-btn"
        onClick={() => void reconnectFromUi()}
        title={
          folderProblem.value
            ? `“${folderName.value}” could not be reopened: ${folderProblem.value}`
            : `Slate needs permission to use “${folderName.value}” again`
        }
      >
        <IconWarn size={11} style={{ verticalAlign: '-1px', marginRight: 4 }} />
        Reconnect {folderName.value ? `“${folderName.value}”` : 'folder'}
      </button>
    )
  }
  if (!folderConnected.value) return null
  const fs = folderStatus.value
  return (
    <button
      class="status-btn"
      onClick={() => void folderSync()}
      title={fs.detail ?? `Connected to ${folderName.value}`}
    >
      <IconFolder size={11} style={{ verticalAlign: '-1px', marginRight: 4 }} />
      {folderName.value}
      {fs.pendingCount > 0 ? ` · ${fs.pendingCount}` : ''}
    </button>
  )
}

function StatusBar() {
  const st = status.value
  const s = settings.value
  return (
    <div class="statusbar">
      <span class="status-dot" data-phase={st.phase} />
      <span class="status-text">
        {st.detail ?? (s.backend === 'none' ? 'Saved on this device' : 'Ready')}
        {st.lastSyncAt && st.phase === 'idle' ? ` · ${relativeTime(st.lastSyncAt)}` : ''}
      </span>
      {st.pendingCount > 0 && <span style={{ color: 'var(--accent)' }}>{st.pendingCount} pending</span>}
      <span style={{ flex: 1 }} />
      <FolderStatus />
      {s.backend === 'none' ? (
        <button class="status-btn" onClick={() => (settingsOpen.value = true)}>
          Set up sync
        </button>
      ) : (
        <button
          class="status-btn"
          onClick={() => void sync()}
          disabled={st.phase !== 'idle' && st.phase !== 'error' && st.phase !== 'offline'}
          title="Sync now (⌘S)"
        >
          <IconSync size={12} style={{ verticalAlign: '-2px', marginRight: 4 }} />
          {st.phase === 'idle' || st.phase === 'error' || st.phase === 'offline'
            ? 'Sync now'
            : `${Math.round((st.progress ?? 0) * 100)}%`}
        </button>
      )}
    </div>
  )
}
