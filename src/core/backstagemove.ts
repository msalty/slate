/**
 * Bring a vault from before the rename across: Slate's files at `backstage/`
 * move to `.backstage/` (see `BACKSTAGE` in core/types.ts and core/legacy.ts).
 *
 * Each file is moved the way any other is, through `relocate`, so a move is a
 * delete at the old path and a create at the new one on every sync target, and
 * a link written by path to an imported meeting (`[[backstage/calendar/…]]`)
 * is rewritten to follow it.
 *
 * **When.** Not at the instant the vault opens. A second device that moved its
 * own copy before its first sync would push a `.backstage/` the first device
 * had pushed already: identical files would meet harmlessly, but any that had
 * moved on in between (a device record, a setting changed on one side) would
 * meet as conflicts. So the move waits until every sync target this vault has
 * has finished a run, by which time whatever another device already moved has
 * arrived here, and the old copies with it are gone. A vault with no targets
 * has nobody to race and moves straight away. Wiring is in app/boot.ts.
 *
 * **Repeatable.** It runs after every completed sync, and does nothing at all
 * unless something is still at the old address, which is what a device still
 * running an older Slate would put back there. When a file is already at its
 * new address, that copy is the one Slate has been reading and writing since,
 * so the old one is the stale one and is simply removed.
 */

import { isLegacyBackstage, currentFor } from './legacy'
import { listAll, occupied, relocate, tombstone } from './vault'
import { activeVaultId } from './vaults'

/** Whether anything is still at the old address. */
export function hasLegacyBackstage(): boolean {
  return listAll().some((f) => !f.deleted && isLegacyBackstage(f.path))
}

let running: Promise<number> | undefined

/**
 * Move everything still at the old address. Resolves to how many files were
 * moved or, being stale, removed.
 *
 * One run at a time: a second call in this window while one is going waits for
 * it, and another window of the same vault that is already moving skips (its
 * moves reach this window the way every write does).
 */
export function moveLegacyBackstage(): Promise<number> {
  running ??= exclusive().finally(() => {
    running = undefined
  })
  return running
}

async function exclusive(): Promise<number> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  if (!locks) return run()
  let moved = 0
  await locks.request(`slate-backstage-move:${activeVaultId.value}`, { ifAvailable: true }, async (lock) => {
    if (lock) moved = await run()
  })
  return moved
}

async function run(): Promise<number> {
  const moves = new Map<string, string>()
  const stale: string[] = []
  for (const f of listAll()) {
    if (f.deleted || !isLegacyBackstage(f.path)) continue
    const to = currentFor(f.path)
    if (occupied(to)) stale.push(f.path)
    else moves.set(f.path, to)
  }
  if (moves.size) await relocate(moves)
  for (const path of stale) await tombstone(path)
  return moves.size + stale.length
}
