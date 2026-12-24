/**
 * The phone shell.
 *
 * One tab visible at a time with a bottom pill bar, and the editor pushed over
 * the top of whichever tab you came from. Opening a note from Tasks and backing
 * out returns you to Tasks, not to the note list — the tab is the place you
 * were, and the editor is a layer above it.
 */

import { useState } from 'preact/hooks'
import { tasks } from '../core/vault'
import { settings, update } from '../core/settings'
import type { TaskItem } from '../core/types'
import { groupTasks, type TaskGroup } from '../core/taskgroups'
import { parseSearch } from '../core/searchquery'
import { searchTerms, startOfDay } from '../core/util'
import {
  activePath,
  calendarMonth,
  matchingTasks,
  mobileEditorOpen,
  mobileTab,
  browseStack,
  openDailyNote,
  selectedDay,
  showTab,
  type MobileTab,
} from './state'
import {
  AddTaskRow,
  AgendaPanel,
  CalendarPanel,
  DayNotesPanel,
  DayTasksPanel,
  goToToday,
  railDay,
  shiftMonth,
  TASK_CAP,
  TaskRow,
} from './RightRail'
import { openQuickAdd } from './QuickAdd'
import { openMenu, useLongPress } from './Menu'
import {
  IconCalendar,
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconDots,
  IconFolder,
  IconNotes,
  IconPlus,
} from './Icons'
import { inviteCount } from './SharedView'

const TABS: Array<{ id: MobileTab; label: string; icon: preact.ComponentChildren }> = [
  { id: 'notes', label: 'Notes', icon: <IconNotes size={21} /> },
  { id: 'tasks', label: 'Tasks', icon: <IconCheck size={21} /> },
  { id: 'calendar', label: 'Calendar', icon: <IconCalendar size={21} /> },
  { id: 'browse', label: 'Browse', icon: <IconFolder size={21} /> },
]

/**
 * What the + in the middle of the pill adds, given where you are.
 *
 * The tab is the context, so the sheet opens on the thing that tab is about
 * and the toggle inside it is one tap away for the times it guessed wrong.
 * Calendar hands over the day being looked at as well: adding from a day is
 * about that day, both for the note it is filed in and for the date it carries.
 */
function captureForTab(tab: MobileTab) {
  if (tab === 'notes') return { mode: 'note' as const }
  if (tab === 'calendar') {
    const day = selectedDay.value
    return { mode: 'task' as const, day, due: day }
  }
  return { mode: 'task' as const }
}

export function MobileNav() {
  const openTasks = tasks.value.filter((t) => !t.done).length

  /*
   * `aria-current` rather than the tab/tablist pattern this used to carry: a
   * tablist may only contain tabs, and the + in the middle of the pill is not
   * one. These were never really tabs anyway — there are no tabpanels for them
   * to control — they are the app's four destinations, which is exactly what
   * aria-current="page" says.
   */
  const tab = (t: (typeof TABS)[number]) => (
    <button
      key={t.id}
      class="tabbar-item"
      aria-current={mobileTab.value === t.id ? 'page' : undefined}
      onClick={() => {
        // Tapping the current tab scrolls its list back to the top, or goes
        // back to the first screen of the one tab that has more than one.
        if (mobileTab.value === t.id && !(t.id === 'browse' && browseStack.value.length)) {
          document
            .querySelector('.mobile-stack :is(.list-scroll, .phone-scroll)')
            ?.scrollTo({ top: 0, behavior: 'smooth' })
        }
        showTab(t.id)
      }}
    >
      <span class="tabbar-icon">
        {t.icon}
        {t.id === 'tasks' && openTasks > 0 && <span class="tabbar-badge">{openTasks > 99 ? '99+' : openTasks}</span>}
        {t.id === 'browse' && inviteCount.value > 0 && <span class="tabbar-badge">{inviteCount.value}</span>}
      </span>
      <span class="tabbar-label">{t.label}</span>
    </button>
  )

  return (
    <nav class="tabbar" aria-label="Sections">
      {TABS.slice(0, 2).map(tab)}
      <CaptureButton />
      {TABS.slice(2).map(tab)}
    </nav>
  )
}

/** The other two things capture can be, for a long press or a right-click. */
function captureMenu() {
  return [
    { label: 'New task', onSelect: () => openQuickAdd({ mode: 'task' }) },
    { label: 'New note', onSelect: () => openQuickAdd({ mode: 'note' }) },
    {
      label: 'Today’s note',
      separated: true,
      onSelect: () => void openDailyNote(startOfDay(Date.now())),
    },
  ]
}

/**
 * Capture, in the middle of the pill.
 *
 * The centre because it is the easiest thing on the screen to reach with a
 * thumb, and inside the pill rather than floating above it because a button
 * hovering over the list is a button covering the list — and the whole point
 * of a phone is that there isn't much list to spare.
 */
function CaptureButton() {
  const longPress = useLongPress(captureMenu, () => 'Add')
  return (
    <button
      class="tabbar-add"
      aria-label="Quick add"
      onClick={() => openQuickAdd(captureForTab(mobileTab.value))}
      /*
       * The half of long-press that isn't the timer. Android fires
       * `contextmenu` at around the same moment `useLongPress` does, and
       * without this Chrome's own long-press handling runs on top of the
       * menu — which is why every other long-press in the app pairs the two.
       * It is also what gives a right-click the same menu on a desktop.
       */
      onContextMenu={(e) => {
        e.preventDefault()
        openMenu(e, captureMenu(), 'Add')
      }}
      {...longPress}
    >
      <span class="tabbar-add-dot">
        <IconPlus size={21} />
      </span>
    </button>
  )
}

/* ------------------------------------------------------------ tasks screen */

/** The title of a tab, in the same place on all four. */
export function TabHead({ title, children }: { title: preact.ComponentChildren; children?: preact.ComponentChildren }) {
  return (
    <div class="mobile-head">
      <h1>{title}</h1>
      <span class="spacer" />
      {children}
    </div>
  )
}

/**
 * The phone's task groups. By date unless the list is arranged by note: the
 * whole screen is this one list, and a flat run of every task there is says
 * nothing about which of them is late.
 */
function phoneGroups(open: TaskItem[]): TaskGroup[] {
  if (settings.value.taskGroupBy === 'note') return groupTasks(open, 'note')
  const out: TaskGroup[] = []
  for (const g of groupTasks(open, 'due')) {
    if (g.key !== 'week' && g.key !== 'later') out.push(g)
    else if (out.at(-1)?.key === 'upcoming') out.at(-1)!.items.push(...g.items)
    else out.push({ key: 'upcoming', label: 'Upcoming', items: [...g.items] })
  }
  return out
}

function arrangeMenu(e: MouseEvent) {
  const byNote = settings.value.taskGroupBy === 'note'
  openMenu(
    e,
    [
      { label: 'By due date', checked: !byNote, onSelect: () => update({ taskGroupBy: 'due' }) },
      { label: 'By note', checked: byNote, onSelect: () => update({ taskGroupBy: 'note' }) },
    ],
    'Arrange tasks',
  )
}

/**
 * Tasks as cards, one to a group, with the finished ones folded into a row of
 * their own at the end. The Tasks tab, and the body of a Tag Folder that
 * gathers tasks, which hands over `items` its rule has already chosen.
 */
export function TaskCards({ items, query, none }: { items?: TaskItem[]; query?: string; none: string }) {
  const [doneOpen, setDoneOpen] = useState(settings.value.showDoneTasks)
  const searching = !!query?.trim()
  const terms = searching ? searchTerms(parseSearch(query!).text) : []
  const all = searching ? matchingTasks(items ?? tasks.value) : (items ?? tasks.value)
  const open = all.filter((t) => !t.done)
  const done = all.filter((t) => t.done)
  const byNote = settings.value.taskGroupBy === 'note'
  const rows = (list: TaskItem[], showNote: boolean) => (
    <>
      {list.slice(0, TASK_CAP).map((t) => (
        <TaskRow key={t.id} task={t} showNote={showNote} terms={terms} />
      ))}
      {list.length > TASK_CAP && <div class="task-more">and {list.length - TASK_CAP} more</div>}
    </>
  )
  return (
    <div class="task-cards">
      {open.length > 0
        ? phoneGroups(open).map((g) => (
            <section class="phone-section" key={g.key}>
              <div class="phone-section-head">
                <h2>{g.label}</h2>
              </div>
              <div class="card">{rows(g.items, !byNote)}</div>
            </section>
          ))
        : !(searching && done.length) && (
            <div class="empty">
              {searching ? <>No tasks match “{query}”.</> : done.length ? 'All done. Nothing left to do.' : none}
            </div>
          )}
      {/* A rule decides what is in a Tag Folder, and a task added here would not be. */}
      {!items && <AddTaskRow />}
      {done.length > 0 && (
        <div class="card card-alone">
          <button class="card-row" aria-expanded={doneOpen} onClick={() => setDoneOpen(!doneOpen)}>
            <span class="card-icon">
              <IconCheck size={21} />
            </span>
            <span class="card-label">
              <span>Done</span>
            </span>
            <span class="card-count">{done.length}</span>
            {doneOpen ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
          </button>
          {doneOpen && rows(done, true)}
        </div>
      )}
    </div>
  )
}

export function MobileTasks() {
  const done = tasks.value.filter((t) => t.done).length
  const open = tasks.value.length - done
  return (
    <div class="mobile-view">
      <TabHead title="Tasks">
        <button class="icon-btn" aria-label="Arrange tasks" aria-haspopup="menu" onClick={arrangeMenu}>
          <IconDots size={22} />
        </button>
      </TabHead>
      <div class="phone-scroll">
        {tasks.value.length > 0 && (
          <p class="tab-sub">
            {open} open{done ? `, ${done} done` : ''}
          </p>
        )}
        <TaskCards none="No tasks yet. Add one here, or type - [ ] in any note." />
      </div>
    </div>
  )
}

/* --------------------------------------------------------- calendar screen */

export function MobileCalendar() {
  const month = new Date(calendarMonth.value)
  const day = new Date(railDay())
  return (
    <div class="mobile-view">
      <TabHead
        title={
          <>
            {month.toLocaleDateString(undefined, { month: 'long' })} <em>{month.getFullYear()}</em>
          </>
        }
      />
      <div class="phone-scroll">
        <div class="cal-bar">
          <span>
            {day.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}
          </span>
          <button class="cal-bar-today" onClick={goToToday}>
            Today
          </button>
          <button class="icon-btn" onClick={() => shiftMonth(-1)} aria-label="Previous month">
            <IconChevronLeft size={22} />
          </button>
          <button class="icon-btn" onClick={() => shiftMonth(1)} aria-label="Next month">
            <IconChevronRight size={22} />
          </button>
        </div>
        <CalendarPanel big />
        {/* No Due list under these: this tab is one screen about one day. */}
        <AgendaPanel big />
        <DayTasksPanel />
        <DayNotesPanel big />
      </div>
    </div>
  )
}

export function isEditorFullScreen(): boolean {
  return mobileEditorOpen.value && !!activePath.value
}
