/**
 * A one-field dialog: a name to type, a button to confirm.
 *
 * `prompt()` would do the same job in a line of code, but not on a phone —
 * where it is a system alert that steals the whole screen — and not with a
 * hint under the field explaining what the change will do. Renaming a file
 * repoints every note that used it, and that is worth saying out loud.
 */

import { useEffect, useRef, useState } from 'preact/hooks'
import { signal } from '@preact/signals'
import { IconClose } from './Icons'
import { claimEscape, useModalLayer } from './modal'

interface Draft {
  title: string
  label: string
  value: string
  hint?: string
  confirm?: string
  placeholder?: string
  onSubmit: (value: string) => void | Promise<void>
}

/** A prompt as opened: numbered, so each one gets a field of its own. */
type Opened = Draft & { id: number }

const draft = signal<Opened | null>(null)
let opened = 0

export function openPrompt(d: Draft) {
  draft.value = { ...d, id: ++opened }
}

export function PromptDialog() {
  const d = draft.value
  /*
   * A fresh field for every prompt, keyed by the prompt itself. The dialog
   * stays mounted, and its field used to be set to the new prompt's value by
   * an effect, after the first paint: the last prompt's text showed for a
   * frame, and anything typed in that frame was wiped when the effect caught up.
   */
  return d ? <Prompt key={d.id} d={d} /> : null
}

function Prompt({ d }: { d: Opened }) {
  const { isTop, root } = useModalLayer(true)
  const [value, setValue] = useState(d.value)
  const ref = useRef<HTMLInputElement>(null)

  useEffect(() => {
    requestAnimationFrame(() => {
      const el = ref.current
      if (!el) return
      el.focus()
      // Select the stem, not the extension: renaming "IMG_0421.png" is almost
      // never about the ".png".
      const dot = d.value.lastIndexOf('.')
      el.setSelectionRange(0, dot > 0 ? dot : d.value.length)
    })
  }, [d])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isTop() && claimEscape(e)) draft.value = null
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [d])

  const close = () => (draft.value = null)
  const submit = () => {
    const next = value.trim()
    if (!next) return
    close()
    void d.onSubmit(next)
  }

  return (
    <div class="scrim" ref={root} onClick={close}>
      <div
        class="dialog"
        style={{ width: 'min(420px, 100%)' }}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        <div class="dialog-head">
          <h2>{d.title}</h2>
          <span style={{ flex: 1 }} />
          <button class="icon-btn" onClick={close} aria-label="Close">
            <IconClose />
          </button>
        </div>
        <div class="dialog-body">
          <label class="field">
            <span>{d.label}</span>
            <input
              ref={ref}
              class="prompt-input"
              type="text"
              value={value}
              placeholder={d.placeholder}
              autocapitalize="off"
              autocorrect="off"
              spellcheck={false}
              onInput={(e) => setValue((e.target as HTMLInputElement).value)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return
                // Closing gives the focus back to the button that opened this,
                // and the rest of the same key press would click it again.
                e.preventDefault()
                submit()
              }}
            />
            {d.hint && <small>{d.hint}</small>}
          </label>
        </div>
        <div class="dialog-foot">
          <span style={{ flex: 1 }} />
          <button class="btn" onClick={close}>
            Cancel
          </button>
          <button class="btn btn-primary" disabled={!value.trim()} onClick={submit}>
            {d.confirm ?? 'Save'}
          </button>
        </div>
      </div>
    </div>
  )
}
