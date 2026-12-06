/**
 * Setting up encryption, unlocking, changing the password and replacing the
 * recovery key: one dialog, since each is a secret or two to type and, for two
 * of them, a recovery key to save. See docs/encryption.md §3 and §9.
 *
 * The recovery key is shown once, and nothing is written until it has been
 * typed back: closing the dialog before then leaves the vault as it was.
 */

import { useEffect, useRef, useState } from 'preact/hooks'
import type { Secret } from '../core/crypto/keyring'
import {
  type PendingKeyring,
  changeVaultPassword,
  prepareEncryption,
  prepareKeyRotation,
  prepareNewRecoveryKey,
  unlockVault,
} from '../core/encryption'
import { getEntry } from '../core/vault'
import { activeVault } from '../core/vaults'
import { IconClose } from './Icons'
import { claimEscape, useModalLayer } from './modal'
import { notify } from './state'
import { encryptNow, encryptionDialog, explain, passwordStrength, runReencrypt } from './encryptionUi'
import { editSecretIn } from '../editor/secrets'
import type { EditorView } from '@codemirror/view'

export function EncryptionDialog() {
  const mode = encryptionDialog.value
  const { isTop, root } = useModalLayer(!!mode)
  const close = () => (encryptionDialog.value = null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isTop() && claimEscape(e)) close()
    }
    if (mode) addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [mode])

  if (!mode) return null
  const title = {
    setup: 'Set up encryption',
    unlock: 'Unlock vault',
    'change-password': 'Change encryption password',
    'new-recovery': 'New recovery key',
    'encrypt-note': 'Encrypt note',
    'edit-secret': 'Edit encrypted text',
    'rotate-key': 'Change the vault key',
  }[mode.kind]

  return (
    <div class="scrim" ref={root} onClick={close}>
      <div
        class="dialog enc-dialog"
        style={{ width: 'min(460px, 100%)' }}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div class="dialog-head">
          <h2>{title}</h2>
          <span style={{ flex: 1 }} />
          <button class="icon-btn" onClick={close} aria-label="Close">
            <IconClose />
          </button>
        </div>
        {/*
          * Each step in a box of its own. A step swaps its body and foot for the
          * next step's (the password, then the recovery key), and done straight
          * inside the dialog that left the foot above the body for someone.
          */}
        <div class="enc-step" key={mode.kind}>
          {mode.kind === 'setup' && <Setup key="setup" close={close} then={mode.then} />}
          {mode.kind === 'unlock' && <Unlock key="unlock" close={close} then={mode.then} />}
          {mode.kind === 'change-password' && (
            <ChangePassword key="change" close={close} useRecovery={!!mode.useRecovery} />
          )}
          {mode.kind === 'new-recovery' && <NewRecovery key="recovery" close={close} />}
          {mode.kind === 'encrypt-note' && <EncryptNote key={mode.path} close={close} path={mode.path} />}
          {mode.kind === 'edit-secret' && <EditSecret key={mode.token} close={close} {...mode} />}
          {mode.kind === 'rotate-key' && <RotateKey key="rotate" close={close} />}
        </div>
      </div>
    </div>
  )
}

type Close = { close: () => void }

/* ------------------------------------------------------------------ parts */

function useAutofocus<T extends HTMLElement>() {
  const ref = useRef<T>(null)
  useEffect(() => {
    requestAnimationFrame(() => ref.current?.focus())
  }, [])
  return ref
}

/** The current password, or the recovery key instead, for proving who you are. */
function SecretField(props: {
  value: string
  onInput: (v: string) => void
  useRecovery: boolean
  onToggle: (v: boolean) => void
  onEnter: () => void
  label?: string
}) {
  const ref = useAutofocus<HTMLInputElement>()
  return (
    <label class="field">
      <span>{props.useRecovery ? 'Recovery key' : (props.label ?? 'Password')}</span>
      <input
        ref={ref}
        class={props.useRecovery ? 'enc-recovery-input' : undefined}
        type={props.useRecovery ? 'text' : 'password'}
        autocomplete={props.useRecovery ? 'off' : 'current-password'}
        autocapitalize="off"
        spellcheck={false}
        placeholder={props.useRecovery ? 'XXXX-XXXX-XXXX-…' : undefined}
        value={props.value}
        onInput={(e) => props.onInput((e.target as HTMLInputElement).value)}
        onKeyDown={(e) => e.key === 'Enter' && props.onEnter()}
      />
      <small>
        <button
          type="button"
          class="link-btn"
          onClick={() => {
            props.onToggle(!props.useRecovery)
            props.onInput('')
          }}
        >
          {props.useRecovery ? 'Use the password instead' : 'Use the recovery key instead'}
        </button>
      </small>
    </label>
  )
}

/** A new password, twice, with a strength reading that warns and never refuses. */
function NewPassword(props: {
  value: string
  confirm: string
  onInput: (v: string) => void
  onConfirm: (v: string) => void
  onEnter: () => void
  autofocus?: boolean
}) {
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (props.autofocus) requestAnimationFrame(() => ref.current?.focus())
  }, [])
  const strength = passwordStrength(props.value)
  const mismatch = props.confirm !== '' && props.confirm !== props.value
  return (
    <>
      <label class="field">
        <span>New password</span>
        <input
          ref={ref}
          type="password"
          autocomplete="new-password"
          value={props.value}
          onInput={(e) => props.onInput((e.target as HTMLInputElement).value)}
        />
        {strength.level > 0 && (
          <small class="enc-strength" data-level={strength.level}>
            <span class="enc-meter" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            {strength.label}
            {strength.hint && ` — ${strength.hint}`}
          </small>
        )}
      </label>
      <label class="field">
        <span>The same again</span>
        <input
          type="password"
          autocomplete="new-password"
          value={props.confirm}
          onInput={(e) => props.onConfirm((e.target as HTMLInputElement).value)}
          onKeyDown={(e) => e.key === 'Enter' && props.onEnter()}
        />
        {mismatch && <small data-invalid="1">These don’t match yet.</small>}
      </label>
    </>
  )
}

function Problem({ text }: { text: string }) {
  return text ? (
    <div class="callout callout-danger" role="alert">
      {text}
    </div>
  ) : null
}

const toSecret = (value: string, useRecovery: boolean): Secret =>
  useRecovery ? { recoveryKey: value } : { password: value }

/**
 * The recovery key, shown once: copy it, download it, then type its last group
 * back to prove it was kept. Only then does `finish` write anything.
 */
function SaveRecoveryKey(props: {
  pending: PendingKeyring
  intro: string
  done: string
  close: () => void
  /** What setup was started for, carried on once it is done. */
  then?: () => void
}) {
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const key = props.pending.recoveryKey
  const last = key.slice(-4)
  const matches = typed.trim().toUpperCase() === last
  const ref = useAutofocus<HTMLButtonElement>()
  const input = useRef<HTMLInputElement>(null)
  const [nudge, setNudge] = useState(0)

  // Once the message under the field has rendered, bring the field's top into
  // view, so its label, the box and the message all show, and put the caret in it.
  useEffect(() => {
    if (!nudge) return
    input.current?.closest('.field')?.scrollIntoView({ block: 'start', behavior: 'smooth' })
    input.current?.focus({ preventScroll: true })
  }, [nudge])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(key)
      notify('Recovery key copied. Paste it somewhere safe, like a password manager.')
    } catch {
      notify('Couldn’t copy. Select the key and copy it, or download it.', 'error')
    }
  }

  const download = () => {
    const vault = activeVault()?.name ?? 'Slate'
    const text =
      `Slate recovery key\n\nVault: ${vault}\nCreated: ${new Date().toLocaleString()}\n\n${key}\n\n` +
      `This unlocks the vault's encrypted notes if the password is forgotten.\n` +
      `Keep it somewhere safe and private, away from the vault itself.\n`
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }))
    a.download = `Slate recovery key - ${vault}.txt`
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }

  const finish = async () => {
    if (busy) return
    // Not disabled until then: a button that does nothing when pressed reads as
    // broken, and the field it waits for can be scrolled out of sight.
    if (!matches) {
      setProblem(
        typed.trim()
          ? 'That isn’t the last group. Check the four characters after the final hyphen.'
          : 'Type the last four characters of the recovery key to confirm you’ve saved it.',
      )
      setNudge((n) => n + 1)
      return
    }
    setBusy(true)
    setProblem('')
    try {
      await props.pending.finish()
      notify(props.done)
      props.close()
      props.then?.()
    } catch (e) {
      setProblem(explain(e, false))
      setBusy(false)
    }
  }

  return (
    <>
      <div class="dialog-body">
        <p class="enc-text">{props.intro}</p>
        <output class="enc-key" aria-label="Recovery key">
          {key}
        </output>
        <div class="enc-key-actions">
          <button ref={ref} class="btn" onClick={() => void copy()}>
            Copy
          </button>
          <button class="btn" onClick={download}>
            Download
          </button>
        </div>
        <p class="enc-text">
          Slate won’t show it again. Keep it away from the vault: in a password manager, or on
          paper.
        </p>
        <label class="field">
          <span>To confirm, type the last group: the four characters after the final hyphen</span>
          <input
            ref={input}
            class="enc-recovery-input"
            type="text"
            autocomplete="off"
            autocapitalize="characters"
            spellcheck={false}
            maxLength={4}
            value={typed}
            placeholder="Last 4 characters"
            onInput={(e) => {
              setTyped((e.target as HTMLInputElement).value)
              setProblem('')
            }}
            onKeyDown={(e) => e.key === 'Enter' && void finish()}
          />
        </label>
        <Problem text={problem} />
      </div>
      <div class="dialog-foot">
        <span style={{ flex: 1 }} />
        <button class="btn" onClick={props.close}>
          Cancel
        </button>
        <button class="btn btn-primary" disabled={busy} onClick={() => void finish()}>
          {busy ? 'Saving…' : 'I’ve saved it'}
        </button>
      </div>
    </>
  )
}

/* ------------------------------------------------------------------ modes */

function Setup({ close, then }: Close & { then?: () => void }) {
  const [pw, setPw] = useState('')
  const [again, setAgain] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const [pending, setPending] = useState<PendingKeyring>()

  if (pending) {
    return (
      <SaveRecoveryKey
        pending={pending}
        intro="This is your recovery key. If you ever forget your password, it is the only other way into your encrypted notes."
        done="Encryption is set up, and the vault is unlocked."
        close={close}
        then={then}
      />
    )
  }

  const ready = pw !== '' && pw === again && !busy
  const next = async () => {
    if (!ready) return
    setBusy(true)
    setProblem('')
    try {
      setPending(await prepareEncryption(pw))
    } catch (e) {
      setProblem(explain(e, false))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div class="dialog-body">
        <p class="enc-text">
          One password protects this vault’s encrypted notes, on every device. Front matter —
          tags, properties — stays readable, so it can still be searched.
        </p>
        <NewPassword
          value={pw}
          confirm={again}
          onInput={setPw}
          onConfirm={setAgain}
          onEnter={() => void next()}
          autofocus
        />
        <div class="callout">
          Nobody can get your notes back without this password or the recovery key you’ll be
          shown next — not even with access to your devices or your sync service.
        </div>
        <Problem text={problem} />
      </div>
      <div class="dialog-foot">
        <span style={{ flex: 1 }} />
        <button class="btn" onClick={close}>
          Cancel
        </button>
        <button class="btn btn-primary" disabled={!ready} onClick={() => void next()}>
          {busy ? 'Securing…' : 'Continue'}
        </button>
      </div>
    </>
  )
}

function Unlock({ close, then }: Close & { then?: () => void }) {
  const [value, setValue] = useState('')
  const [useRecovery, setUseRecovery] = useState(false)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')

  const go = async () => {
    if (!value || busy) return
    setBusy(true)
    setProblem('')
    try {
      const keys = await unlockVault(toSecret(value, useRecovery))
      close()
      if (keys.missing.length) {
        notify(
          'Unlocked, but some older encrypted text needs the recovery key. Settings → Encryption explains.',
          'error',
        )
      }
      then?.()
    } catch (e) {
      setProblem(explain(e, useRecovery))
      setBusy(false)
    }
  }

  return (
    <>
      <div class="dialog-body">
        <SecretField
          value={value}
          onInput={setValue}
          useRecovery={useRecovery}
          onToggle={setUseRecovery}
          onEnter={() => void go()}
        />
        <Problem text={problem} />
      </div>
      <div class="dialog-foot">
        <span style={{ flex: 1 }} />
        <button class="btn" onClick={close}>
          Cancel
        </button>
        <button class="btn btn-primary" disabled={!value || busy} onClick={() => void go()}>
          {busy ? 'Unlocking…' : 'Unlock'}
        </button>
      </div>
    </>
  )
}

function ChangePassword({ close, useRecovery: startWithRecovery }: Close & { useRecovery: boolean }) {
  const [current, setCurrent] = useState('')
  const [useRecovery, setUseRecovery] = useState(startWithRecovery)
  const [pw, setPw] = useState('')
  const [again, setAgain] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const ready = current !== '' && pw !== '' && pw === again && !busy

  const go = async () => {
    if (!ready) return
    setBusy(true)
    setProblem('')
    try {
      await changeVaultPassword(toSecret(current, useRecovery), pw)
      notify('Password changed. Use the new one on every device from now on.')
      close()
    } catch (e) {
      setProblem(explain(e, useRecovery))
      setBusy(false)
    }
  }

  return (
    <>
      <div class="dialog-body">
        <SecretField
          label="Current password"
          value={current}
          onInput={setCurrent}
          useRecovery={useRecovery}
          onToggle={setUseRecovery}
          onEnter={() => void go()}
        />
        <NewPassword value={pw} confirm={again} onInput={setPw} onConfirm={setAgain} onEnter={() => void go()} />
        <div class="callout">
          Nothing is re-encrypted, so this is quick. Copies of the vault made before today still
          open with the old password; if it may have leaked, change the vault key instead
          (Settings → Encryption).
        </div>
        <Problem text={problem} />
      </div>
      <div class="dialog-foot">
        <span style={{ flex: 1 }} />
        <button class="btn" onClick={close}>
          Cancel
        </button>
        <button class="btn btn-primary" disabled={!ready} onClick={() => void go()}>
          {busy ? 'Changing…' : 'Change password'}
        </button>
      </div>
    </>
  )
}

function NewRecovery({ close }: Close) {
  const [current, setCurrent] = useState('')
  const [useRecovery, setUseRecovery] = useState(false)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const [pending, setPending] = useState<PendingKeyring>()

  if (pending) {
    return (
      <SaveRecoveryKey
        pending={pending}
        intro="This is your new recovery key. Once you confirm it, the old one stops working."
        done="New recovery key saved. The old one no longer unlocks this vault."
        close={close}
      />
    )
  }

  const go = async () => {
    if (!current || busy) return
    setBusy(true)
    setProblem('')
    try {
      setPending(await prepareNewRecoveryKey(toSecret(current, useRecovery)))
    } catch (e) {
      setProblem(explain(e, useRecovery))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div class="dialog-body">
        <p class="enc-text">Make a new recovery key, for instance if the old one may have been seen.</p>
        <SecretField
          value={current}
          onInput={setCurrent}
          useRecovery={useRecovery}
          onToggle={setUseRecovery}
          onEnter={() => void go()}
        />
        <Problem text={problem} />
      </div>
      <div class="dialog-foot">
        <span style={{ flex: 1 }} />
        <button class="btn" onClick={close}>
          Cancel
        </button>
        <button class="btn btn-primary" disabled={!current || busy} onClick={() => void go()}>
          {busy ? 'Checking…' : 'Continue'}
        </button>
      </div>
    </>
  )
}

/* ---------------------------------------------------------- encrypt a note */

const TOLD_KEY = 'slate:enc-history-told'

/**
 * Encrypt one note: what it does, and the one choice there is to make, which
 * is whether this device's plain-text history of it goes too (§8.4). The sync
 * service's own history is out of Slate's reach, and the first time this
 * dialog opens it says so.
 */
function EncryptNote({ close, path }: Close & { path: string }) {
  const [drop, setDrop] = useState(true)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const [firstTime] = useState(() => {
    try {
      return localStorage.getItem(TOLD_KEY) !== '1'
    } catch {
      return false
    }
  })
  const ref = useAutofocus<HTMLButtonElement>()
  const title = getEntry(path)?.title ?? 'This note'

  const go = async () => {
    if (busy) return
    setBusy(true)
    setProblem('')
    try {
      await encryptNow(path, drop)
      try {
        localStorage.setItem(TOLD_KEY, '1')
      } catch {
        // Told again next time, which is harmless.
      }
      close()
      notify('Encrypted. Its properties stay readable.')
    } catch (e) {
      setProblem(explain(e, false))
      setBusy(false)
    }
  }

  return (
    <>
      <div class="dialog-body">
        <p class="enc-text">
          <strong>{title}</strong> will be stored and synced encrypted. Its properties — tags,
          aliases, dates — stay readable so it can still be found, and so does its name.
        </p>
        <label class="check">
          <input type="checkbox" checked={drop} onChange={(e) => setDrop((e.target as HTMLInputElement).checked)} />
          <span>
            Delete its earlier versions on this device
            <small>Version history keeps copies of the note as it was, and those aren’t encrypted.</small>
          </span>
        </label>
        {firstTime && (
          <div class="callout">
            Copies made before now aren’t affected: your sync service may keep its own history of
            the file (Google Drive and Nextcloud both do), and Slate can’t reach that.
          </div>
        )}
        <Problem text={problem} />
      </div>
      <div class="dialog-foot">
        <span style={{ flex: 1 }} />
        <button class="btn" onClick={close}>
          Cancel
        </button>
        <button ref={ref} class="btn btn-primary" disabled={busy} onClick={() => void go()}>
          {busy ? 'Encrypting…' : 'Encrypt'}
        </button>
      </div>
    </>
  )
}

/* ------------------------------------------------------------ edit secret */

/** An inline secret's text, to change: saving makes a new token in its place. */
function EditSecret(props: Close & { token: string; pos: number; view: EditorView; plain: string }) {
  const { close, token, pos, view } = props
  const [value, setValue] = useState(props.plain)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const ref = useAutofocus<HTMLTextAreaElement>()

  const save = async () => {
    if (busy) return
    if (!value) return setProblem('Encrypted text can’t be empty. Use Remove encryption, or delete it in the note.')
    if (value === props.plain) return close()
    setBusy(true)
    setProblem('')
    try {
      if (!(await editSecretIn(view, token, value, pos))) {
        setProblem('It has changed in the note since this opened.')
        setBusy(false)
        return
      }
      close()
    } catch (e) {
      setProblem(explain(e, false))
      setBusy(false)
    }
  }

  return (
    <>
      <div class="dialog-body">
        <label class="field">
          <span>Encrypted text</span>
          <textarea
            ref={ref}
            class="enc-secret-input"
            rows={Math.min(8, Math.max(2, value.split('\n').length))}
            autocapitalize="off"
            autocomplete="off"
            spellcheck={false}
            value={value}
            onInput={(e) => setValue((e.target as HTMLTextAreaElement).value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault()
                void save()
              }
            }}
          />
          <small>Saved encrypted, in place of the old text.</small>
        </label>
        <Problem text={problem} />
      </div>
      <div class="dialog-foot">
        <span style={{ flex: 1 }} />
        <button class="btn" onClick={close}>
          Cancel
        </button>
        <button class="btn btn-primary" disabled={busy} onClick={() => void save()}>
          {busy ? 'Saving…' : 'Save'}
        </button>
      </div>
    </>
  )
}

/* ------------------------------------------------------------- rotate key */

/**
 * A new vault key (docs/encryption.md §3.4), for a password or recovery key
 * that may have leaked: a new password, a new recovery key, and every note
 * encrypted again under the new key once the recovery key has been saved.
 */
function RotateKey({ close }: Close) {
  const [current, setCurrent] = useState('')
  const [useRecovery, setUseRecovery] = useState(false)
  const [pw, setPw] = useState('')
  const [again, setAgain] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const [pending, setPending] = useState<PendingKeyring>()
  const ready = current !== '' && pw !== '' && pw === again && !busy

  if (pending) {
    return (
      <SaveRecoveryKey
        pending={pending}
        intro="This is the new recovery key. Once you confirm it, the new password and this key are the only ways in, and every encrypted note is re-encrypted under the new key."
        done="The vault key is changed. Use the new password on every device."
        close={close}
        then={() => void runReencrypt()}
      />
    )
  }

  const next = async () => {
    if (!ready) return
    setBusy(true)
    setProblem('')
    try {
      setPending(await prepareKeyRotation(toSecret(current, useRecovery), pw))
    } catch (e) {
      setProblem(explain(e, useRecovery))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div class="dialog-body">
        <p class="enc-text">
          If your password or recovery key may have leaked, change the key itself: every encrypted
          note is encrypted again under a new key, with a new password and a new recovery key.
        </p>
        <SecretField
          label="Current password"
          value={current}
          onInput={setCurrent}
          useRecovery={useRecovery}
          onToggle={setUseRecovery}
          onEnter={() => void next()}
        />
        <NewPassword value={pw} confirm={again} onInput={setPw} onConfirm={setAgain} onEnter={() => void next()} />
        <div class="callout">
          Copies made before now — backups, your sync service’s file history — stay encrypted
          under the old key, and still open with the old password. This protects what comes after.
          Other devices lock, and open again with the new password.
        </div>
        <Problem text={problem} />
      </div>
      <div class="dialog-foot">
        <span style={{ flex: 1 }} />
        <button class="btn" onClick={close}>
          Cancel
        </button>
        <button class="btn btn-primary" disabled={!ready} onClick={() => void next()}>
          {busy ? 'Securing…' : 'Continue'}
        </button>
      </div>
    </>
  )
}
