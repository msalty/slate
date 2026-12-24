/** Files arriving by sync are drawn together, and nothing acts on the list as it was before them. */

import { describe, expect, it, vi } from 'vitest'
import type { VaultFile } from './types'

let seq = 0

async function freshVault() {
  vi.resetModules()
  ;(globalThis as { __SLATE_DB__?: string }).__SLATE_DB__ = `slate-arrivals-${seq++}`
  const vault = await import('./vault')
  await vault.initVault()
  return vault
}

const pulled = (path: string, text: string): VaultFile => ({
  path,
  kind: 'note',
  text,
  mime: 'text/markdown',
  size: text.length,
  hash: `h:${text}`,
  mtime: 1,
  ctime: 1,
  dirty: false,
  sync: { baseHash: `h:${text}`, baseText: text, remoteRev: '1' },
})

describe('notes arriving by sync', () => {
  it('are drawn once for a run of new ones', async () => {
    const vault = await freshVault()
    const before = vault.revision.value
    for (let i = 0; i < 50; i++) await vault.installFromRemote([pulled(`N${i}.md`, `${i}`)])
    // Not one each. Timing decides whether the wait ran out on the way.
    expect(vault.revision.value - before).toBeLessThan(10)
    vault.settleVault()
    expect(vault.notes.value).toHaveLength(50)
    const settled = vault.revision.value
    vault.settleVault()
    expect(vault.revision.value).toBe(settled)
  })

  it('are drawn without being asked for', async () => {
    const vault = await freshVault()
    await vault.installFromRemote([pulled('A.md', 'a')])
    await vi.waitFor(() => expect(vault.notes.value).toHaveLength(1), 3000)
  })

  it('are drawn at once when the note is already here, which may be open', async () => {
    const vault = await freshVault()
    await vault.installFromRemote([pulled('A.md', 'a')])
    vault.settleVault()
    const before = vault.revision.value
    await vault.installFromRemote([pulled('A.md', 'b')])
    expect(vault.revision.value).toBe(before + 1)
  })

  it('open as the daily note rather than getting a second one', async () => {
    const vault = await freshVault()
    const { dailyNotePath } = await import('./daily')
    const day = new Date(2026, 8, 4).getTime()
    await vault.installFromRemote([pulled('Journal/2026-09-04.md', '# mine')])
    expect(await dailyNotePath(day)).toMatchObject({ path: 'Journal/2026-09-04.md', created: false })
  })

  it('that take a shared name still leave links meaning what they did', async () => {
    const vault = await freshVault()
    // None of these drawn yet when the last one arrives.
    await vault.installFromRemote([pulled('Work/Name.md', 'work')])
    await vault.installFromRemote([pulled('Links.md', 'see [[Name]] and [[Nick]]')])
    await vault.installFromRemote([pulled('Work/Other.md', '---\naliases: [Nick]\n---\n')])
    await vault.installFromRemote([pulled('Archive/Name.md', '---\naliases: [Nick]\n---\n')])
    expect(vault.getText('Links.md')).toBe('see [[Work/Name]] and [[Work/Other]]')
  })
})
