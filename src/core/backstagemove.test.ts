/**
 * A vault from before the rename, when Slate's own folder was `backstage/`.
 *
 * Two things are guarded. Until the files are moved, Slate goes on treating
 * them as its own: hidden, and read when the new address has nothing. And the
 * move itself takes Slate's files and nothing else, leaves a link that pointed
 * at one pointing at it still, and is harmless to run again.
 */

import { describe, expect, it, vi } from 'vitest'

let seq = 0

async function fresh() {
  vi.resetModules()
  ;(globalThis as { __SLATE_DB__?: string }).__SLATE_DB__ = `slate-backstagemove-${++seq}`
  const vault = await import('./vault')
  await vault.initVault()
  const move = await import('./backstagemove')
  const devices = await import('./devices')
  return { vault, move, devices }
}

/** A file as a sync from an older Slate would have brought it in. */
function pulled(path: string, text: string) {
  return {
    path,
    kind: 'note' as const,
    text,
    mime: path.endsWith('.json') ? 'application/json' : 'text/markdown',
    size: text.length,
    hash: `h-${path}-${text.length}`,
    mtime: Date.now(),
    ctime: Date.now(),
    deleted: false,
    dirty: false,
    sync: {},
  }
}

const MEETING = [
  '---',
  'source: slate-bridge',
  'uid: abc@example.com',
  'title: Design review',
  'start: 2026-09-21T10:00',
  'end: 2026-09-21T11:00',
  '---',
  '',
].join('\n')

async function oldVault() {
  const t = await fresh()
  await t.vault.installFromRemote([
    pulled('backstage/config.json', '{"sortBy":"title"}'),
    pulled('backstage/devices/id-phone.json', '{"id":"id-phone","name":"Phone","updatedAt":1,"writes":{}}'),
    pulled('backstage/trash/2026-09-01T10-00-00--Old idea.md', 'an old idea'),
    pulled('backstage/calendar/Work/2026/09/Design review (b361).md', MEETING),
    // Somebody's own folder that happens to share the name: not Slate's.
    pulled('backstage/Stage notes.md', 'lighting cues'),
  ])
  const notes = await t.vault.createNote(
    'Calendar',
    'Design review notes',
    'meeting: "[[backstage/calendar/Work/2026/09/Design review (b361)]]"\n',
  )
  return { ...t, notes }
}

describe('before the move', () => {
  it('keeps Slate’s files at the old address out of every list', async () => {
    const { vault } = await oldVault()
    const listed = vault.notes.value.map((n) => n.path)
    expect(listed).not.toContain('backstage/trash/2026-09-01T10-00-00--Old idea.md')
    expect(listed).not.toContain('backstage/calendar/Work/2026/09/Design review (b361).md')
    // Not Slate's, so it is listed like any note.
    expect(listed).toContain('backstage/Stage notes.md')
  })

  it('reads settings, device records and the trash from there', async () => {
    const { vault } = await oldVault()
    expect(await vault.readBackstage('config.json')).toEqual({ sortBy: 'title' })
    expect(vault.trashItems().map((f) => f.path)).toEqual([
      'backstage/trash/2026-09-01T10-00-00--Old idea.md',
    ])
    // Still a meeting on the agenda, and the trashed copy of one is not.
    expect(vault.backstageEvents.value.map((e) => e.path)).toEqual([
      'backstage/calendar/Work/2026/09/Design review (b361).md',
    ])
  })

  /*
   * Read from the old address meanwhile, or a vault with encryption set up
   * looks like one without. A keyring this version cannot parse is the cheap
   * way to see it was read: an error, rather than no keyring at all.
   */
  it('finds the keyring there', async () => {
    const { vault } = await fresh()
    const enc = await import('./encryption')
    expect(enc.keyringState.value).toEqual({})
    await vault.installFromRemote([pulled('backstage/encryption/keyring.json', '{"format":"not one"}')])
    expect(enc.keyringState.value.error).toBeDefined()
  })

  it('prefers the new address once there is something at it', async () => {
    const { vault } = await oldVault()
    await vault.writeBackstage('config.json', { sortBy: 'modified' })
    expect(await vault.readBackstage('config.json')).toEqual({ sortBy: 'modified' })
  })
})

describe('moving across', () => {
  it('moves Slate’s files into .backstage/ and leaves everything else where it was', async () => {
    const { vault, move } = await oldVault()
    expect(move.hasLegacyBackstage()).toBe(true)
    expect(await move.moveLegacyBackstage()).toBe(4)

    expect(vault.getText('.backstage/config.json')).toBe('{"sortBy":"title"}')
    expect(vault.exists('.backstage/devices/id-phone.json')).toBe(true)
    expect(vault.exists('.backstage/trash/2026-09-01T10-00-00--Old idea.md')).toBe(true)
    expect(vault.exists('.backstage/calendar/Work/2026/09/Design review (b361).md')).toBe(true)
    // Gone from the old address, as tombstones, so sync removes them there too.
    expect(vault.getRaw('backstage/config.json')?.deleted).toBe(true)
    expect(vault.getRaw('backstage/config.json')?.dirty).toBe(true)
    // Somebody's own note is no business of this.
    expect(vault.getText('backstage/Stage notes.md')).toBe('lighting cues')
    expect(move.hasLegacyBackstage()).toBe(false)
  })

  it('keeps a link written by path to a meeting pointing at the meeting', async () => {
    const { vault, move, notes } = await oldVault()
    await move.moveLegacyBackstage()
    expect(vault.getText(notes)).toBe(
      'meeting: "[[.backstage/calendar/Work/2026/09/Design review (b361)]]"\n',
    )
    expect(vault.resolveLink('.backstage/calendar/Work/2026/09/Design review (b361)')).toBe(
      '.backstage/calendar/Work/2026/09/Design review (b361).md',
    )
  })

  it('keeps the moved files hidden, the meeting on the agenda and the trash in Deleted', async () => {
    const { vault, move } = await oldVault()
    await move.moveLegacyBackstage()
    expect(vault.notes.value.some((n) => n.path.startsWith('.backstage/'))).toBe(false)
    expect(vault.backstageEvents.value.map((e) => e.path)).toEqual([
      '.backstage/calendar/Work/2026/09/Design review (b361).md',
    ])
    expect(vault.trashItems().map((f) => f.path)).toEqual([
      '.backstage/trash/2026-09-01T10-00-00--Old idea.md',
    ])
  })

  /*
   * What a device still on an older Slate does: writes the old address again.
   * The new copy is the one this device has been reading and writing, so the
   * old one is stale, and goes.
   */
  it('removes a stale old copy instead of moving it over the new one', async () => {
    const { vault, move } = await oldVault()
    await vault.writeBackstage('config.json', { sortBy: 'modified' })
    await move.moveLegacyBackstage()
    expect(await vault.readBackstage('config.json')).toEqual({ sortBy: 'modified' })
    expect(vault.getRaw('backstage/config.json')?.deleted).toBe(true)
  })

  it('does nothing when there is nothing at the old address', async () => {
    const { move } = await oldVault()
    await move.moveLegacyBackstage()
    expect(await move.moveLegacyBackstage()).toBe(0)
  })

  it('reads device records from either address, and never records a write to them', async () => {
    const { devices } = await fresh()
    expect(devices.isDevicePath('backstage/devices/id-phone.json')).toBe(true)
    expect(devices.isDevicePath('.backstage/devices/id-phone.json')).toBe(true)
    expect(devices.isDevicePath('backstage/Stage notes.md')).toBe(false)
  })
})

describe('when it runs', () => {
  async function booted() {
    const t = await fresh()
    await t.vault.installFromRemote([pulled('backstage/config.json', '{"sortBy":"title"}')])
    const s = await import('./settings')
    const boot = await import('../app/boot')
    const sync = await import('./sync')
    const folder = await import('./foldersync')
    return { ...t, s, boot, sync, folder }
  }

  it('moves straight away in a vault with nothing to sync with', async () => {
    const { vault, boot } = await booted()
    await boot.applySharedSettingsSafe()
    await vi.waitFor(() => expect(vault.exists('.backstage/config.json')).toBe(true))
  })

  /*
   * The first run of each is what brings down whatever another device already
   * moved. Moving before it would push a second `.backstage/` to meet the first.
   */
  it('waits until every sync target has finished a run', async () => {
    const { vault, s, boot, sync, folder } = await booted()
    s.update({ backend: 'webdav' })
    s.updateFolder({ enabled: true })
    await boot.applySharedSettingsSafe()

    sync.status.value = { ...sync.status.value, lastSyncAt: Date.now() }
    await new Promise((r) => setTimeout(r, 30))
    expect(vault.exists('.backstage/config.json')).toBe(false)

    folder.folderStatus.value = { ...folder.folderStatus.value, lastSyncAt: Date.now() }
    await vi.waitFor(() => expect(vault.exists('.backstage/config.json')).toBe(true))
  })

  it('moves what an older device puts back, after a later run', async () => {
    const { vault, s, boot, sync } = await booted()
    s.update({ backend: 'webdav' })
    await boot.applySharedSettingsSafe()
    sync.status.value = { ...sync.status.value, lastSyncAt: 1 }
    await vi.waitFor(() => expect(vault.exists('.backstage/config.json')).toBe(true))

    await vault.installFromRemote([pulled('backstage/trash/2026-09-02T10-00-00--Later.md', 'later')])
    sync.status.value = { ...sync.status.value, lastSyncAt: 2 }
    await vi.waitFor(() =>
      expect(vault.exists('.backstage/trash/2026-09-02T10-00-00--Later.md')).toBe(true),
    )
  })
})

describe('nothing made by hand lands in .backstage/', () => {
  it('takes the dot off a folder, a renamed folder and a note', async () => {
    const { vault } = await fresh()
    const folders = await import('./folders')
    expect(await folders.createFolder('', '.backstage')).toBe('backstage')
    expect(await folders.createFolder('', '.ideas')).toBe('ideas')
    await vault.createNote('Plans', 'One', 'x')
    expect(await folders.renameFolder('Plans', '.drafts')).toBe('drafts')
    expect(await vault.createNote('', '.NET notes', 'x')).toBe('NET notes.md')
  })
})
