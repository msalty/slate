/**
 * A name for a file, suggested by the model and decided by you.
 *
 * The rename dialog with a wait in front of it. Like the transcription, what
 * came back is in a field to edit, what was sent is said underneath, and
 * closing it changes nothing.
 */

import { useEffect, useRef, useState } from 'preact/hooks'
import { signal } from '@preact/signals'
import { suggestName, type NameSuggestion } from '../app/suggestname'
import { basename } from '../core/util'
import { IconClose } from './Icons'
import { claimEscape, useModalLayer } from './modal'
import { RENAME_HINT, renameFile } from './renameFile'

/** Numbered, so asking again about the same file starts afresh. */
const target = signal<{ path: string; id: number } | undefined>(undefined)
let opened = 0

export function openSuggestName(path: string) {
  target.value = { path, id: ++opened }
}

export function SuggestNameDialog() {
  const t = target.value
  return t ? <Suggest key={t.id} path={t.path} /> : null
}

function Suggest({ path }: { path: string }) {
  const { isTop, root } = useModalLayer(true)
  const was = basename(path)
  const [name, setName] = useState(was)
  const [got, setGot] = useState<NameSuggestion | undefined>()
  const [error, setError] = useState<string | undefined>()
  const input = useRef<HTMLInputElement>(null)
  const close = () => (target.value = undefined)

  useEffect(() => {
    const stop = new AbortController()
    void suggestName(path, stop.signal)
      .then((s) => {
        if (stop.signal.aborted) return
        setGot(s)
        if (s.name) setName(s.name)
        requestAnimationFrame(() => {
          const el = input.current
          if (!el) return
          el.focus()
          const dot = el.value.lastIndexOf('.')
          el.setSelectionRange(0, dot > 0 ? dot : el.value.length)
        })
      })
      .catch((e: Error) => !stop.signal.aborted && setError(e.message))
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isTop() && claimEscape(e)) close()
    }
    addEventListener('keydown', onKey)
    return () => {
      stop.abort()
      removeEventListener('keydown', onKey)
    }
  }, [])

  const next = name.trim()
  const ready = !!got && !!next && next !== was
  const submit = () => {
    if (!ready) return
    close()
    renameFile(path, next)
  }

  return (
    <div class="scrim" ref={root} onClick={close}>
      <div
        class="dialog"
        style={{ width: 'min(460px, 100%)' }}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={`Suggest a name for ${was}`}
        data-id="suggest-name"
      >
        <div class="dialog-head">
          <h2>Suggest a name</h2>
          <span style={{ flex: 1 }} />
          <button class="icon-btn" onClick={close} aria-label="Close">
            <IconClose />
          </button>
        </div>
        <div class="dialog-body">
          <p class="dialog-text file-uses-name">{was}</p>
          {!got && !error && (
            <p class="transcribe-status" role="status">
              Reading the file…
            </p>
          )}
          {error && (
            <div class="callout callout-danger" style={{ whiteSpace: 'pre-wrap' }}>
              {error}
            </div>
          )}
          {got && (
            <>
              {!got.name && <div class="callout">The model could not tell what this file is.</div>}
              {got.name === was && <div class="callout">The model would keep the name it has.</div>}
              <label class="field">
                <span>Name</span>
                <input
                  ref={input}
                  class="prompt-input"
                  type="text"
                  value={name}
                  autocapitalize="off"
                  autocorrect="off"
                  spellcheck={false}
                  onInput={(e) => setName((e.target as HTMLInputElement).value)}
                  onKeyDown={(e) => e.key === 'Enter' && submit()}
                />
                <small>{RENAME_HINT}</small>
              </label>
              <small class="transcribe-sent">Sent to your provider: {got.sent}.</small>
            </>
          )}
        </div>
        <div class="dialog-foot">
          <span style={{ flex: 1 }} />
          <button class="btn" onClick={close}>
            Cancel
          </button>
          <button class="btn btn-primary" disabled={!ready} onClick={submit}>
            Rename
          </button>
        </div>
      </div>
    </div>
  )
}
