/**
 * The Reconnect button, wherever it is offered: the status bar, the command
 * palette and the folder card in Settings.
 *
 * It answers two different problems with one click — a permission the browser
 * wants handed back, and a folder that could not be reopened at all — and the
 * second can still fail after the click, when the folder has been moved or
 * deleted. Then the way out is to choose it again, which is a picker followed
 * by a preview of what connecting would do, and that lives in Settings.
 */

import { folderName, reconnectFolder } from '../core/foldersync'
import { notify, settingsOpen } from './state'

export async function reconnectFromUi(): Promise<boolean> {
  const name = folderName.value
  try {
    if (await reconnectFolder()) {
      notify(`Reconnected to “${name}”.`)
      return true
    }
    notify('Permission was not granted, so the folder is still disconnected.', 'error')
  } catch (e) {
    const what = name ? `“${name}”` : 'The folder'
    notify(
      `${what} could not be opened (${(e as Error).message}). Choose it again under Connected folder.`,
      'error',
    )
    settingsOpen.value = true
  }
  return false
}
