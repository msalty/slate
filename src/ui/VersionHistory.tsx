/**
 * Local version history.
 *
 * Every save, every sync pull and every delete writes a snapshot to IndexedDB.
 * It is device-local and not synced — it is the safety net for "I pasted over
 * three paragraphs an hour ago", which is the failure mode a sync engine cannot
 * protect you from because it faithfully replicated the mistake.
 *
 * Each entry says which device the text came from, so "who changed this, and
 * where were they" is answerable without opening the note on every machine.
 */

import { useEffect, useState } from 'preact/hooks'
import { versionsFor, type Version } from '../core/db'
import { getRaw, saveNote, withoutOwner } from '../core/vault'
import { externalSource, parseFrontmatter } from '../core/markdown'
import { activePath, historyOpen, notify } from './state'
import { formatBytes } from '../core/util'
import { IconClose } from './Icons'
import { claimEscape, useModalLayer } from './modal'
import { isSealedText, openText, vaultKeys } from '../core/sealed'
import { explain, whenUnlocked } from './encryptionUi'

const REASON: Record<Version['reason'], string> = {
  edit: 'Edited',
  'sync-pull': 'Pulled from server',
  'conflict-merge': 'Before merge',
  delete: 'Before delete',
  import: 'Imported',
}

export function VersionHistory() {
  const { isTop, root } = useModalLayer(historyOpen.value)
  const [list, setList] = useState<Version[]>([])
  const [sel, setSel] = useState<Version | undefined>()
  const path = activePath.value
  /*
   * What the selected version says. An encrypted version is decrypted to be
   * read (docs/encryption.md §8.2), and only read: restoring writes back what
   * was stored, which is still encrypted, under whichever key made it.
   */
  const keys = vaultKeys.value
  const [shown, setShown] = useState<{ text?: string; problem?: string }>({})
  useEffect(() => {
    if (!sel) return setShown({})
    if (!isSealedText(sel.text)) return setShown({ text: sel.text })
    if (!keys) return setShown({ problem: 'locked' })
    let live = true
    setShown({})
    openText(sel.text).then(
      (text) => live && setShown({ text }),
      (e) => live && setShown({ problem: explain(e, false) }),
    )
    return () => {
      live = false
    }
  }, [sel, keys])

  useEffect(() => {
    if (!historyOpen.value || !path) return
    void versionsFor(path).then((v) => {
      setList(v)
      setSel(v[0])
    })
  }, [historyOpen.value, path])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isTop() && claimEscape(e)) historyOpen.value = false
    }
    if (historyOpen.value) addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [historyOpen.value])

  if (!historyOpen.value || !path) return null
  const current = getRaw(path)
  /*
   * An imported note's history is still worth reading — it is what the
   * importer wrote, run by run — but restoring one is an edit like any other,
   * and the importer owns the file.
   */
  const owner = externalSource(parseFrontmatter(current?.text ?? '').data)

  return (
    <div class="scrim" ref={root} onClick={() => (historyOpen.value = false)}>
      <div
        class="dialog"
        style={{ width: 'min(900px, 100%)' }}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        <div class="dialog-head">
          <h2>Version history</h2>
          <span style={{ flex: 1 }} />
          <button class="icon-btn" onClick={() => (historyOpen.value = false)} aria-label="Close">
            <IconClose />
          </button>
        </div>

        <div style={{ display: 'flex', minHeight: 0, flex: 1 }}>
          <div
            style={{
              width: 240,
              borderRight: '1px solid var(--border)',
              overflowY: 'auto',
              padding: 8,
              flex: '0 0 auto',
            }}
          >
            {list.length === 0 && (
              <div class="empty" style={{ padding: 20 }}>
                No earlier versions yet.
              </div>
            )}
            {list.map((v) => (
              <button
                key={v.id}
                class="version-row"
                style={{
                  background: sel?.id === v.id ? 'var(--row-active)' : undefined,
                }}
                onClick={() => setSel(v)}
              >
                {new Date(v.at).toLocaleString(undefined, {
                  month: 'short',
                  day: 'numeric',
                  hour: 'numeric',
                  minute: '2-digit',
                })}
                <small>
                  {/*
                    * Which machine this text came from. Absent on versions
                    * recorded before attribution existed, and on a pull whose
                    * author this device has not heard of yet — so it is shown
                    * when it is known and quietly skipped when it isn't.
                    */}
                  {REASON[v.reason]}
                  {v.device ? ` · ${v.device}` : ''} · {formatBytes(v.text.length)}
                  {isSealedText(v.text) ? ' · Encrypted' : ''}
                </small>
              </button>
            ))}
          </div>

          <div style={{ flex: 1, overflowY: 'auto', padding: 16, minWidth: 0 }}>
            <pre
              style={{
                margin: 0,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                fontFamily: 'var(--font-mono)',
                fontSize: 12.5,
                lineHeight: 1.6,
              }}
            >
              {!sel ? 'Select a version.' : shown.problem === 'locked' ? '' : (shown.text ?? shown.problem ?? '')}
            </pre>
            {shown.problem === 'locked' && (
              <div class="empty" style={{ padding: 20 }}>
                <p>This version is encrypted. Unlock the vault to read it.</p>
                <button class="btn" onClick={() => whenUnlocked(() => undefined)}>
                  Unlock
                </button>
              </div>
            )}
          </div>
        </div>

        <div class="dialog-foot">
          <span style={{ flex: 1, fontSize: 12, color: 'var(--text-faint)', alignSelf: 'center' }}>
            {owner
              ? `Kept up to date from ${owner} — detach it to restore an earlier version.`
              : 'Restoring keeps the current text as a new version, so this is never destructive.'}
          </span>
          <button class="btn" onClick={() => (historyOpen.value = false)}>
            Cancel
          </button>
          <button
            class="btn btn-primary"
            // An encrypted version is restored only once it can be read.
            disabled={!sel || sel.text === current?.text || !!owner || shown.problem === 'locked'}
            onClick={async () => {
              if (!sel) return
              /*
               * A version from before a Detach still names the importer, and
               * restored as it was it would hand the note straight back —
               * read-only, off the list, and a second file claiming the uid
               * of the meeting the importer has since written afresh. What is
               * restored is the text; whose it is was settled by the Detach.
               */
              try {
                await saveNote(path, withoutOwner(sel.text))
              } catch (e) {
                notify(explain(e, false), 'error')
                return
              }
              historyOpen.value = false
              notify('Restored earlier version')
            }}
          >
            Restore this version
          </button>
        </div>
      </div>
    </div>
  )
}
