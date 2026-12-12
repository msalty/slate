/**
 * The banner that asks to install Slate. See app/install.ts for why it exists
 * and how each browser installs.
 *
 * It asks once and then stays out of the way: "Not now" puts it away for a
 * month, and it never shows while one of the sync banners has something more
 * urgent to say, nor over a note being edited on a phone.
 */

import {
  emptyAppNote,
  installWay,
  promptInstall,
  snooze,
  snoozeTick,
  snoozed,
  type InstallWay,
} from '../app/install'
import { settings } from '../core/settings'
import { notes } from '../core/vault'
import { notify } from './state'
import { IconInstall, IconShare } from './Icons'

/** Where the install item is, for the browsers that install by hand. */
export function InstallSteps({ way, lower = false }: { way: InstallWay; lower?: boolean }) {
  if (way === 'ios') {
    return (
      <>
        {lower ? 'tap' : 'Tap'} <IconShare size={14} class="install-glyph" aria-label="Share" />{' '}
        Share, then{' '}
        <b>Add to Home Screen</b>.
      </>
    )
  }
  if (way === 'mac') {
    return (
      <>
        {lower ? 'choose' : 'Choose'} <b>File › Add to Dock</b>.
      </>
    )
  }
  return null
}

export function InstallBanner() {
  void snoozeTick.value
  const way = installWay.value
  if (!way || snoozed()) return null

  const empty = emptyAppNote(way, settings.value.backend !== 'none', notes.value.length)

  const install = async () => {
    if (await promptInstall()) notify('Installing Slate. It opens from your apps from now on.')
  }

  return (
    <div class="conflict-banner install-banner" role="region" aria-label="Install Slate">
      <IconInstall size={16} class="install-icon" />
      <span class="install-text">
        {way === 'prompt' ? (
          <>
            <b>Install Slate</b> to open it in its own window, offline, with storage the browser is
            far less likely to clear.
          </>
        ) : (
          <>
            <b>{way === 'ios' ? 'Add Slate to your Home Screen.' : 'Add Slate to the Dock.'}</b>{' '}
            Safari deletes what a site keeps on this device after seven days without a visit; the
            app keeps your notes. <InstallSteps way={way} />
            {empty && <> {empty}</>}
          </>
        )}
      </span>
      <span class="install-actions">
        {way === 'prompt' && (
          <button class="btn btn-primary install-go" onClick={() => void install()}>
            Install
          </button>
        )}
        <button class="status-btn" onClick={() => snooze()}>
          Not now
        </button>
      </span>
    </div>
  )
}

/**
 * The same offer in Settings › About, where it stays after "Not now": the
 * banner snoozes, this does not.
 */
export function InstallRow() {
  const way = installWay.value
  if (!way) return null
  if (way === 'prompt') {
    return (
      <button
        class="btn install-row"
        onClick={async () => {
          if (await promptInstall()) notify('Installing Slate. It opens from your apps from now on.')
        }}
      >
        Install app
      </button>
    )
  }
  return (
    <p class="install-row install-how">
      To install Slate, <InstallSteps way={way} lower />
    </p>
  )
}
