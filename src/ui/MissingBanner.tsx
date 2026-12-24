/**
 * Files a sync target stopped listing, and the question of what that means.
 *
 * No Dismiss: nothing has happened to the files and nothing will until this is
 * answered, and it goes by itself if the target lists them again. See
 * `SyncEngine.unexplained` in core/engine.ts.
 */

import { notify } from './state'
import { IconWarn } from './Icons'

export function MissingBanner({
  paths,
  where,
  answer,
}: {
  paths: readonly string[]
  where: string
  answer: (a: 'keep' | 'delete') => Promise<void>
}) {
  if (!paths.length) return null
  const say = (a: 'keep' | 'delete') =>
    void answer(a).catch((e) => notify((e as Error).message ?? String(e), 'error'))

  return (
    <div class="conflict-banner missing-banner" role="alert">
      <IconWarn size={14} />
      <span>
        {paths.length} files are missing from {where} ({paths[0]} and others). They are still here.
        If you didn’t delete them, keep them.
      </span>
      <button class="status-btn" onClick={() => say('keep')}>
        Keep and send back
      </button>
      <button class="status-btn" onClick={() => say('delete')}>
        Move to Deleted
      </button>
    </div>
  )
}
