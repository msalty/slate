/** Renaming a file, and with it every reference to it. */

import { basename } from '../core/util'
import { renameAttachment } from '../core/vault'
import { beforeRename } from './encryptionUi'
import { openPrompt } from './PromptDialog'
import { notify } from './state'

export const RENAME_HINT = 'Every note that uses this file is updated to point at the new name.'

export function renameFile(path: string, next: string): void {
  beforeRename(basename(path), async () => {
    const dest = await renameAttachment(path, next)
    if (dest !== path) notify(`Renamed to ${basename(dest)}`)
  })
}

export function renameFilePrompt(path: string): void {
  openPrompt({
    title: 'Rename file',
    label: 'Name',
    value: basename(path),
    confirm: 'Rename',
    hint: RENAME_HINT,
    onSubmit: (next) => renameFile(path, next),
  })
}
