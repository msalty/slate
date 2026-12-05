/**
 * Due dates written back into real notes.
 *
 * `withDue` is covered as a pure function in markdown.test.ts; what matters
 * here is the other half — that the task list, which is a view over every
 * note's source, edits the right line of the right file and leaves the rest of
 * it untouched.
 */

import { describe, expect, it, vi } from 'vitest'
import { startOfDay } from './util'

type Vault = typeof import('./vault')

let seq = 0

async function fresh(): Promise<Vault> {
  vi.resetModules()
  ;(globalThis as { __SLATE_DB__?: string }).__SLATE_DB__ = `slate-tasks-${++seq}`
  const vault = await import('./vault')
  await vault.initVault()
  return vault
}

const sep4 = startOfDay(new Date(2026, 8, 4))

describe('a note of blank checkboxes', () => {
  const DAILY = '# Monday\n\n## Today\n\n- [ ] \n\n## Habits\n\n- [ ] Move\n- [ ] \n'

  it('contributes only the checkboxes somebody wrote something on', async () => {
    const v = await fresh()
    const p = await v.createNote('', 'Daily', DAILY)
    const mine = v.tasks.value.filter((t) => t.path === p)
    expect(mine.map((t) => t.text)).toEqual(['Move'])
    // Line 8 of the note, so ticking it in a list still ticks the right line.
    expect(mine[0].line).toBe(8)
  })

  it('does not count as a note with tasks when every one of them is blank', async () => {
    const v = await fresh()
    const p = await v.createNote('', 'Fresh daily', '# Tuesday\n\n## Today\n\n- [ ] \n- [ ] \n')
    expect(v.notes.value.find((n) => n.path === p)?.hasTasks).toBe(false)
    expect(v.tasks.value.some((t) => t.path === p)).toBe(false)
  })
})

describe('a note that hides its tasks', () => {
  const GROCERIES = '---\nhide-tasks: true\n---\n# Groceries\n\n- [ ] Milk\n- [ ] Eggs 📅 2026-09-04\n'

  it('keeps its checkboxes out of every task roll-up', async () => {
    const v = await fresh()
    const p = await v.createNote('', 'Groceries', GROCERIES)
    await v.createNote('', 'Work', '# Work\n\n- [ ] Ship it\n')
    expect(v.tasks.value.some((t) => t.path === p)).toBe(false)
    expect(v.tasks.value.map((t) => t.text)).toEqual(['Ship it'])
  })

  it('still knows the tasks are there, so the note itself can tick them', async () => {
    const v = await fresh()
    const p = await v.createNote('', 'Groceries', GROCERIES)
    const entry = v.notes.value.find((n) => n.path === p)
    expect(entry?.hideTasks).toBe(true)
    expect(entry?.tasks.map((t) => t.text)).toEqual(['Milk', 'Eggs'])
  })

  it('hands them back the moment the property is switched off', async () => {
    const v = await fresh()
    const p = await v.createNote('', 'Groceries', GROCERIES)
    await v.saveNote(p, GROCERIES.replace('hide-tasks: true', 'hide-tasks: false'))
    expect(v.tasks.value.filter((t) => t.path === p).map((t) => t.text)).toEqual(['Eggs', 'Milk'])
  })
})

describe('setDue', () => {
  it('adds a date to the task on the given line and nothing else', async () => {
    const v = await fresh()
    const p = await v.createNote(
      '',
      'Trip',
      '# Trip\n\n- [ ] Book flights\n- [ ] Renew passport\n\nSome prose.\n',
    )
    await v.setDue(p, 2, sep4)
    expect(v.getText(p)).toBe(
      '# Trip\n\n- [ ] Book flights 📅 2026-09-04\n- [ ] Renew passport\n\nSome prose.\n',
    )
  })

  it('replaces a date already there rather than adding a second', async () => {
    const v = await fresh()
    const p = await v.createNote('', 'T', '- [ ] Ship it 📅 2026-01-01\n')
    await v.setDue(p, 0, sep4)
    expect(v.getText(p)).toBe('- [ ] Ship it 📅 2026-09-04\n')
  })

  it('clears a date', async () => {
    const v = await fresh()
    const p = await v.createNote('', 'T', '- [ ] Ship it 📅 2026-01-01\n')
    await v.setDue(p, 0, undefined)
    expect(v.getText(p)).toBe('- [ ] Ship it\n')
  })

  it('shows up on the task the list is built from', async () => {
    const v = await fresh()
    const p = await v.createNote('', 'T', '- [ ] Ship it\n')
    await v.setDue(p, 0, sep4)
    const task = v.tasks.value.find((t) => t.path === p)!
    expect(task.due).toBe(sep4)
    // The marker is source, not part of what the row says.
    expect(task.text).toBe('Ship it')
  })

  it('refuses a line that is not a task, leaving the note alone', async () => {
    const v = await fresh()
    const before = '# Heading\n\nJust a paragraph.\n'
    const p = await v.createNote('', 'T', before)
    await v.setDue(p, 2, sep4)
    expect(v.getText(p)).toBe(before)
  })

  it('does not write when the date is already the one asked for', async () => {
    const v = await fresh()
    const p = await v.createNote('', 'T', '- [ ] Ship it 📅 2026-09-04\n')
    const before = v.getEntry(p)!.mtime
    await new Promise((r) => setTimeout(r, 2))
    await v.setDue(p, 0, sep4)
    expect(v.getEntry(p)!.mtime).toBe(before)
  })
})

/**
 * The calendar's second signal.
 *
 * A day with work owed on it has to look different from an empty one, or the
 * only way to find it is clicking days at random. Open tasks only: the mark
 * means this day is still going to ask something of you, so a day whose jobs
 * are all crossed off has nothing to say — whatever the "show completed"
 * switch is set to.
 */
describe('openTasksByDueDay', () => {
  it('counts the open tasks due on each day', async () => {
    const v = await fresh()
    await v.createNote('', 'A', '- [ ] One\n- [ ] Two\n')
    const p = v.tasks.value[0].path
    await v.setDue(p, 0, sep4)
    await v.setDue(p, 1, sep4)
    expect(v.openTasksByDueDay.value.get(sep4)).toBe(2)
  })

  it('ignores the ones already crossed off', async () => {
    const v = await fresh()
    const p = await v.createNote('', 'B', '- [x] Done already 📅 2026-09-04\n- [ ] Still to do\n')
    await v.setDue(p, 1, sep4)
    expect(v.openTasksByDueDay.value.get(sep4)).toBe(1)
  })

  it('leaves a day whose work is all finished out of the map entirely', async () => {
    const v = await fresh()
    await v.createNote('', 'C', '- [x] Finished 📅 2026-09-04\n')
    expect(v.openTasksByDueDay.value.has(sep4)).toBe(false)
  })

  it('says nothing about an undated task', async () => {
    const v = await fresh()
    await v.createNote('', 'D', '- [ ] Someday\n')
    expect(v.openTasksByDueDay.value.size).toBe(0)
  })
})
