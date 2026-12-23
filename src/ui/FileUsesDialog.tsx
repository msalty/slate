/**
 * Which notes use a file.
 *
 * A file's own menu could only say whether it was orphaned, so "can I delete
 * this?" and "where did this come from?" both meant searching for its name.
 * This lists the notes that embed or link it, and each row opens one.
 *
 * It also says what it cannot know: an encrypted note can't be read while the
 * vault is locked, so what it uses is not in the list.
 */

import { useEffect, useRef } from 'preact/hooks'
import { signal } from '@preact/signals'
import { fileUses, getEntry, unreadableNotes } from '../core/vault'
import { basename, relativeTime } from '../core/util'
import type { NoteIndexEntry } from '../core/types'
import { lightboxPath, openNote } from './state'
import { IconClose } from './Icons'
import { claimEscape, useModalLayer } from './modal'

const file = signal<string | undefined>(undefined)

export function openFileUses(path: string) {
  file.value = path
}

/** "Used in 3 notes", for a menu row or a button. */
export function usesLabel(path: string): string {
  const n = fileUses.value.get(path)?.length ?? 0
  return n ? `Used in ${n} note${n === 1 ? '' : 's'}` : 'Not used in any note'
}

/** What to add wherever "no note uses this" is said, while some can't be read. */
export function unreadableNotice(): string | undefined {
  const n = unreadableNotes.value
  if (!n) return undefined
  return `${n} encrypted note${n === 1 ? '' : 's'} can’t be checked until ${n === 1 ? 'it is' : 'they are'} unlocked.`
}

export function FileUsesDialog() {
  const path = file.value
  const { isTop, root } = useModalLayer(!!path)
  const closeRef = useRef<HTMLButtonElement>(null)
  const close = () => (file.value = undefined)

  useEffect(() => {
    if (!path) return
    requestAnimationFrame(() => closeRef.current?.focus())
    // Captured, as in the note picker: this can open over the image viewer.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !isTop() || !claimEscape(e)) return
      e.preventDefault()
      e.stopPropagation()
      close()
    }
    addEventListener('keydown', onKey, true)
    return () => removeEventListener('keydown', onKey, true)
  }, [path])

  if (!path) return null

  const notes = (fileUses.value.get(path) ?? [])
    .map((p) => getEntry(p))
    .filter((e): e is NoteIndexEntry => !!e)
    .sort((a, b) => b.mtime - a.mtime)
  const notice = unreadableNotice()

  return (
    <div class="scrim" ref={root} onClick={close}>
      <div
        class="dialog"
        style={{ width: 'min(460px, 100%)' }}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={`Where ${basename(path)} is used`}
        data-id="file-uses"
      >
        <div class="dialog-head">
          <h2>{usesLabel(path)}</h2>
          <span style={{ flex: 1 }} />
          <button class="icon-btn" ref={closeRef} onClick={close} aria-label="Close">
            <IconClose />
          </button>
        </div>
        <div class="dialog-body">
          <p class="dialog-text file-uses-name">{path}</p>
          {notes.map((n) => (
            <button
              key={n.path}
              class="mention-row"
              onClick={() => {
                close()
                lightboxPath.value = undefined
                openNote(n.path)
              }}
            >
              <span class="mention-title">{n.title}</span>
              <span class="mention-excerpt">
                {n.folder || 'Vault root'} · {relativeTime(n.mtime)}
              </span>
            </button>
          ))}
          {notice && <p class="dialog-text">{notice}</p>}
        </div>
      </div>
    </div>
  )
}
