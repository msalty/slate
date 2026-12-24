/**
 * Going into a folder on a phone, and coming back out of it.
 *
 * Back has three ways of being asked for and one meaning, "where I was", so
 * what is checked here is the stack behind them: that a place opened from a
 * note goes back to the note, that a tab keeps its place while another is
 * looked at, and that a folder renamed or deleted underneath does not leave a
 * screen for something that is not there.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

let seq = 0

async function phone() {
  vi.resetModules()
  ;(globalThis as { __SLATE_DB__?: string }).__SLATE_DB__ = `slate-browse-${++seq}`
  const v = await import('../core/vault')
  await v.initVault()
  const layout = await import('./layout')
  layout.viewportWidth.value = 390
  const st = await import('./state')
  await v.createNote('Work', 'Plan', 'The budget\n\n#work')
  await v.createNote('Work/Clients', 'Acme', 'The budget\n\n#work')
  await v.createNote('Home', 'Shed', 'The budget\n\n#home')
  return { v, st, layout }
}
type Phone = Awaited<ReturnType<typeof phone>>

describe('the Browse stack', () => {
  let p: Phone
  beforeEach(async () => {
    p = await phone()
  })
  const work = { kind: 'folder', path: 'Work' } as const
  const clients = { kind: 'folder', path: 'Work/Clients' } as const

  it('opens a folder in Browse, from wherever it was asked for', () => {
    p.st.setScope(work)
    expect(p.st.mobileTab.value).toBe('browse')
    expect(p.st.scope.value).toEqual(work)
  })

  it('goes back one screen at a time, and says when there are none left', () => {
    p.st.showTab('browse')
    p.st.openPlace(work)
    p.st.openPlace(clients)
    expect(p.st.closePlace()).toBe(true)
    expect(p.st.scope.value).toEqual(work)
    expect(p.st.closePlace()).toBe(true)
    expect(p.st.scope.value).toEqual({ kind: 'all' })
    expect(p.st.mobileTab.value).toBe('browse')
    expect(p.st.closePlace()).toBe(false)
  })

  it('does not stack a place on itself', () => {
    p.st.showTab('browse')
    p.st.openPlace(work)
    p.st.openPlace({ ...work })
    expect(p.st.browseStack.value).toHaveLength(1)
  })

  it('goes back to the note a tag was tapped in', () => {
    p.st.openNote('Work/Plan.md')
    p.st.goToScope({ kind: 'tag', tag: 'work' })
    expect(p.st.mobileEditorOpen.value).toBe(false)
    p.st.closePlace()
    expect(p.st.mobileTab.value).toBe('notes')
    expect(p.st.mobileEditorOpen.value).toBe(true)
    expect(p.st.activePath.value).toBe('Work/Plan.md')
  })

  it('keeps each tab as it was left, search included', () => {
    p.st.query.value = 'budget'
    p.st.showTab('browse')
    p.st.openPlace(work)
    p.st.query.value = 'acme'
    p.st.showTab('notes')
    expect(p.st.scope.value).toEqual({ kind: 'all' })
    expect(p.st.query.value).toBe('budget')
    p.st.showTab('browse')
    expect(p.st.scope.value).toEqual(work)
    expect(p.st.query.value).toBe('acme')
  })

  it('goes to the first screen when its own tab is pressed again', () => {
    p.st.openPlace(work)
    p.st.showTab('browse')
    expect(p.st.browseStack.value).toEqual([])
    expect(p.st.scope.value).toEqual({ kind: 'all' })
  })

  it('follows a renamed folder, and drops one that has gone', () => {
    p.st.showTab('browse')
    p.st.openPlace(work)
    p.st.openPlace(clients)
    p.st.settlePlaces((at) => (at.kind === 'folder' ? { kind: 'folder', path: at.path.replace('Work', 'Job') } : at))
    expect(p.st.scope.value).toEqual({ kind: 'folder', path: 'Job/Clients' })
    p.st.settlePlaces((at) => (at.kind === 'folder' && at.path === 'Job/Clients' ? undefined : at))
    expect(p.st.scope.value).toEqual({ kind: 'folder', path: 'Job' })
  })

  it('leaves the task list to its tab and a day to the calendar', () => {
    p.st.goToScope({ kind: 'tasks' })
    expect(p.st.mobileTab.value).toBe('tasks')
    p.st.goToScope({ kind: 'day', date: new Date(2026, 4, 6).getTime() })
    expect(p.st.mobileTab.value).toBe('calendar')
    expect(p.st.selectedDay.value).toBe(new Date(2026, 4, 6).getTime())
    p.st.goToScope({ kind: 'all' })
    expect(p.st.mobileTab.value).toBe('notes')
  })

  it('opens what a wide window was showing as a screen', () => {
    p.layout.viewportWidth.value = 1440
    p.st.setScope(work)
    p.layout.viewportWidth.value = 390
    p.st.enterCompact()
    expect(p.st.mobileTab.value).toBe('browse')
    expect(p.st.browseStack.value.map((s) => s.at)).toEqual([work])
  })
})

describe('a folder’s own screen', () => {
  const titles = (p: Phone) => p.st.visibleNotes.value.map((n) => n.title).sort()

  it('lists the notes in it, its folders having screens of their own', async () => {
    const p = await phone()
    p.st.setScope({ kind: 'folder', path: 'Work' })
    expect(titles(p)).toEqual(['Plan'])
    p.layout.viewportWidth.value = 1440
    expect(titles(p)).toEqual(['Acme', 'Plan'])
  })

  it('searches what is in it, folders included, and nothing outside', async () => {
    const p = await phone()
    p.st.setScope({ kind: 'folder', path: 'Work' })
    p.st.query.value = 'budget'
    expect(titles(p)).toEqual(['Acme', 'Plan'])
    p.layout.viewportWidth.value = 1440
    expect(titles(p)).toEqual(['Acme', 'Plan', 'Shed'])
  })
})
