/** Other tools' files, which no sync target reads, writes or deletes. */

import { describe, expect, it } from 'vitest'
import { isIgnoredEntry, isIgnoredPath } from './ignore'

describe('isIgnoredPath', () => {
  it('ignores the owner file Office keeps beside an open document', () => {
    expect(
      isIgnoredPath('attachments/2026/09/~$2026Q3 Mid Price list_AMER_FINAL_EFF 090726 v2.xlsx'),
    ).toBe(true)
    expect(isIgnoredPath('~$Report.docx')).toBe(true)
  })

  it('leaves the document itself, and a tilde anywhere else in a name, alone', () => {
    expect(
      isIgnoredPath('attachments/2026/09/2026Q3 Mid Price list_AMER_FINAL_EFF 090726 v2.xlsx'),
    ).toBe(false)
    expect(isIgnoredPath('Notes/approx ~5 minutes.md')).toBe(false)
    expect(isIgnoredPath('Notes/~home.md')).toBe(false)
  })

  it('ignores editor backups, dot-directories and system clutter', () => {
    expect(isIgnoredPath('Draft.md~')).toBe(true)
    expect(isIgnoredPath('.obsidian/workspace.json')).toBe(true)
    expect(isIgnoredPath('Work/.DS_Store')).toBe(true)
    expect(isIgnoredPath('Pictures/Thumbs.db')).toBe(true)
  })

  /* The device records and trash have to keep syncing. */
  it('never matches Slate’s own files', () => {
    expect(isIgnoredPath('.backstage/devices/id-mac.json')).toBe(false)
    expect(isIgnoredPath('.backstage/trash/Old.md')).toBe(false)
    expect(isIgnoredPath('.backstage')).toBe(false)
  })

  /*
   * Exempt at the root and only there: anywhere else a `.backstage` is some
   * other tool's, and the rule still holds inside Slate's own folder.
   */
  it('exempts .backstage only at the vault’s root', () => {
    expect(isIgnoredPath('Work/.backstage/config.json')).toBe(true)
    expect(isIgnoredPath('.backstage/.DS_Store')).toBe(true)
    expect(isIgnoredPath('.backstage/calendar/.abc.slate-bridge.tmp')).toBe(true)
    expect(isIgnoredEntry('', '.backstage')).toBe(false)
    expect(isIgnoredEntry('Work', '.backstage')).toBe(true)
    expect(isIgnoredEntry('', '.obsidian')).toBe(true)
  })
})
