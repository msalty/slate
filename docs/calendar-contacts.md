# Calendar & Contacts

A specification for putting calendar events and contacts into Slate without
putting a calendar app and an address book into Slate.

---

## The problem

A lot of notes are about a person or about a meeting, and a lot of notes want to
*point at* one. Linking notes to people and events would be valuable. Storing
people and events in Slate would not: dedicated calendar and contacts apps
already exist, they are wired into phones, watches, assistants and mail clients
in ways a notes app never will be, and maintaining a hand-written duplicate of
that data is work with no payoff. Building the equivalent inside Slate would be
bloat measured in features nobody asked this app for.

So the external system keeps owning the data, and Slate gets a **projection** of
it: ordinary markdown files, written by a helper program that lives entirely
outside this repository, which Slate reads the same way it reads everything
else. One-way, always. Slate never writes back.

What that buys, concretely: `[[Jane Doe]]` resolves, and Jane's note shows every
meeting she was in and every note you wrote that mentioned her — without a line
of CalDAV in this codebase.

---

## 1. Principles

1. **The external system owns the record.** Slate holds a read-only projection.
   There is no write-back, ever.
2. **The projection is ordinary markdown in ordinary folders.** Not
   `.backstage/` — see §1.1.
3. **Origin is a property of the file, not of its location.** A hand-written
   event and an imported one are the same kind of thing to the agenda. The only
   difference between them is a `source:` key.
4. **Slate ships no integration code.** No CalDAV, no CardDAV, no OAuth, no
   iCalendar parser, no recurrence engine. Slate reads frontmatter. Everything
   else is the helper's problem.
5. **The format is the contract, and it lives in this repository**, because
   Slate is the reader and the reader is what must not break.

### 1.1 Contacts in the vault, meetings in `.backstage/`

*Revised after the first weeks of real use.* The argument below — that the
projection must not live in `.backstage/` — holds for **contacts**, which exist
to be linked to, searched for and found. It turned out not to hold for
**meetings**. What a meeting import is wanted for is the agenda: a quick way
in to writing notes about it. In search, folder listings, ⌘K and autocomplete
it was noise, and as a source of mentions it was worse — a contact's mentions
were every meeting of a recurring series they sat in, none of them written
about. That list of surfaces to switch off is, almost exactly, the list
`.backstage/` already switches off by one rule. Hiding meetings one surface at a
time would have been a growing set of exceptions to reproduce what the
backstage prefix already means.

So the helper writes meetings to `.backstage/calendar/` (§2.1), and Slate makes
two deliberate inclusions and no other exceptions: the **agenda** reads
imported events from backstage (never from its trash), and a link to one is
written **by path**, since a backstage note has no name the name index knows.
Contacts stay in the vault proper, as argued below.

What follows is the original argument, which still decides where contacts go.

`.backstage/` is not "a hidden folder" — it is the one path prefix meaning *this
is the app's own bookkeeping, not your material*. `isHidden()`
(`src/core/vault.ts:322`) is applied in exactly one place, the `notes` signal
(`src/core/vault.ts:520`), which every user-facing surface derives from. The
README states the contract: backstage "never appears in the note list, search,
calendar, tags or link autocomplete."

For contacts under `.backstage/`, that means:

- `titleIndex` is built from `notes` (`src/core/vault.ts:570`), so `[[Jane Doe]]`
  **does not resolve**. It lands in `unresolvedLinks`, and the app offers to
  *create* a note called Jane Doe — a duplicate of the thing being linked to.
- `pathSet` is built from raw `files` (`src/core/vault.ts:580`), so only the
  full-path form `[[.backstage/integrations/contacts/Jane Doe]]` resolves, via
  `resolveTarget`'s exact-path branch (`src/core/markdown.ts:951`).
- Search, backlinks and wikilink autocomplete are all off by design.

Browsing, searching and linking are precisely the surfaces `.backstage/` exists
to switch off. Putting the projection there and re-enabling them one at a time
would mean unpicking the single predicate the rest of the app depends on.

**The precedent to follow is `Templates/`.** Templates are real notes in a real
visible folder — searched, linked, autocompleted, synced — but excluded from
every *roll-up* by a second derived signal, `contentNotes`
(`src/core/vault.ts:548`), keyed on a path predicate. The reasoning in the
README's template section is almost word for word the argument for imported
contacts: real files that must be findable and linkable, but not *your
material*, and so not allowed to inflate anything that counts.

---

## 2. Data model

### 2.1 Event notes

```markdown
---
title: Design review          # what it was called when it was made
start: 2026-09-21T09:30
end: 2026-09-21T10:00
tz: America/New_York          # optional; start/end are written in this zone
location: Room 4B             # optional
url: https://meet.example/abc # optional, the join link
attendees:                    # optional
  - "[[Jane Doe]]"
  - "Sam Ortiz"               # plain text when no contact matched
source: fastmail              # absent on notes you wrote yourself
uid: 3f2a...@fastmail.com     # absent on notes you wrote yourself
---

# Design review

- **When:** Monday 21 September 2026, 9:30 – 10:00 AM
- **Where:** Room 4B
- **Link:** <https://meet.example/abc>

## Attendees

- [[Jane Doe]]
- Sam Ortiz

## Description

Short description, if any.
```

| Key | Type | Notes |
| --- | --- | --- |
| `title` | string | Written by Slate when it makes an event: the title as typed, before the filename sanitised it, cut it to length and put a date on the end. Read only to tell which part of the filename was typed — see *Filenames* below. Not a second name: editing it renames nothing. |
| `start` | date or datetime | **Required.** Its presence is what makes a note an event. A bare date means all-day. |
| `end` | date or datetime | Optional. **Inclusive** for all-day. Defaults to `start` + 1h (timed) or `start` (all-day). |
| `tz` | IANA zone name | Optional. When present, `start` and `end` are written in it. |
| `location` | string | Optional. |
| `url` | string | Optional. The join link, lifted out of the description. Kept apart from `location` because on a video meeting the "where" is a link: you click one and read the other. |
| `attendees` | list | Wikilinks where a contact matched, plain strings otherwise. |
| `calendar` | string | Optional. Which source calendar it came from — Work, Personal, Family. Nothing reads it yet; reserved because colouring the agenda by it is the obvious next thing, and EventKit gives the importer every calendar's title free. |
| `source` | string | Provider slug. **With `uid`, its presence means the file is externally owned** — see §2.3. |
| `uid` | string | The source system's identity key. Helper-owned; Slate reads only whether it is there. |

**Only the first four are read by code.** `start` (with `end` and `tz`) is the
whole of what Slate parses for *when*, `title` is read for what a row is called,
and `source` and `uid` — read together, see §2.3 — join them from §2.3
onward. Everything
else in the table is a *blessed name* — frontmatter is open, so any key already
works and shows in the properties form; naming these buys nothing but the
guarantee that a hand-written event and an imported one use the same words.
The list of keys code depends on should stay closed and small.

**Rejected on purpose.** `duration:` (a second spelling of `end`, which is
ambiguity bought for nothing), `allday:` (the absence of a time already says
it), `organizer:` (one of the attendees), `status:` (cancelled events are
deleted, and `TENTATIVE` is not worth a key nothing reads), and reminders or
alarms of any kind — Slate has no notification story, and a field nothing acts
on is a promise the file cannot keep.

**A new event pre-fills `title`, `start` and `end` and nothing else.** Every
pre-filled empty key is a row of chrome in the properties panel and a line of
noise in the file, and for most events it would be wrong. `title` is not empty
and not optional in the same sense: it is the one record of what was typed, and
the filename cannot be one. A folder template on `Calendar/` is
the mechanism for "I always want these four fields", and the `Meeting` starter
is one — it opens with `start:`, so a meeting note lands on the agenda for the
day it happened.

**Filenames.** `Calendar/2026/09/Design review - 2026-09-21.md`. Year/month subfolders keep
any one directory browsable, and a template assigned to `Calendar/` reaches them
— the walk goes up within the calendar tree, because `Calendar/2026/09` is not a
folder anybody chose.

**The day goes on the end of the name, and nothing goes on the front.**
`Calendar/2026/09/Lunch with Joe - 2026-09-22.md`. Not the time — that moves too
often to be worth writing down twice — and never a prefix, which is what this
was first built as and what had to be taken out again: a prefix pushes the name
out of every list that shows one, and the agenda rail is a single line ending in
an ellipsis, so it showed the date and then ran out of room before reaching the
thing you named.

The objection to writing *when* into a filename is real and still stands: a
filename does not follow the frontmatter, so the date stops being true the
moment the event moves. It is left stale rather than chased, because a rename
breaks every `[[link]]` pointing at the note, and nothing reads it — the agenda
takes both the clock and the day off `start:`, and `eventTitle` strips the
suffix before a row is drawn.

What makes it worth paying is the alternative. Collisions resolve per
*directory* and the directory is a month, so a weekly lunch was `Lunch with
Joe`, `Lunch with Joe 2`, `Lunch with Joe 3` through September — and then began
again at `Lunch with Joe` in October, a different folder with a fresh counter.
The same series, numbered differently every month, with nothing in any of the
names saying which occurrence it was. A date is a disambiguator that means
something, sorts the way the folder already sorts, and leaves the name you typed
at the front where prefix search and every alphabetical list expect it.

The suffix is part of building the name, not something added to a name already
built. `safeSegment` caps a path segment at 120 characters, and whatever comes
last is what a cap removes — first the date went, and then, once the date had
room, the counter a second same-named event gets pushed the name to 122. Both
are reserved out of the budget before the title is cut.

**The agenda reads the name against `title:`, not by its shape.** Three rounds of
fixing the shape-reading each found a case one further out, because they were
one problem: any shape Slate writes is also a shape a person can type, so a
filename cannot say which of its parts were typed. `2026-09-21 0930 Postmortem -
2026-09-22` is an old note stamped on the front with a date in its title, *or* a
new note whose title began with a timestamp, and nothing in the string decides
it. So a new event records its title, and `eventTitle(name, title)` believes the
record while the filename is still exactly what `eventNoteName` would have made
from it — date, counter, length cut and all — and gives the record back
character for character, including the colon a filename cannot hold.

When the filename is anything else, the filename wins, because a note's name is
its filename everywhere else in the app. That is what makes a rename from the
editor header work: the new name no longer matches, and the agenda follows the
file. It is also why editing `title:` by hand renames nothing — it would
otherwise be a second name disagreeing with the first on every surface but one.

Notes without a record — made before there was one, or by hand — are read by
shape, front first, because a date-and-time on the front was only ever a stamp
while a date on the end is typed as readily as written. No such note has left
the branch this was built on.

It still costs the bare name. `titleIndex` is first-writer-wins on collision
(`src/core/vault.ts:574`), and now no occurrence holds `Lunch with Joe.md` at
all, so `[[Lunch with Joe]]` resolves to nothing and a link names a date or goes
through `aliases:`. That is a better trade than eleven notes reachable only by a
number that starts over in October.

**The importer's files go in backstage**:
`.backstage/calendar/<Account>/<year>/<month>/`, with `<Account>` the name the
account already has — `.backstage/calendar/Fastmail/2026/09/Standup (a41b).md`.
Why backstage rather than a visible folder is §1.1: a meeting import is for the
agenda, and everywhere else it was noise. (An earlier layout used a visible
`Calendar/Subscribed/`; the helper moves anything it finds there on its first
run with this one.)

**The folder is a dot-folder, and a helper has to look in it on purpose.** It
was `backstage/` until Slate renamed it, so that no folder made by hand can land
in it and other apps opening the vault (Obsidian, Finder) leave it out. Most
directory walkers skip names starting with a dot by default (Foundation's
`.skipsHiddenFiles`, `fast-glob`, a shell's `*`); a helper must not, for
`.backstage/` at the root and nowhere else, or it finds none of its own files.
Any other dot-name stays someone else's, as it is for Slate (`core/ignore.ts`).

Slate moves a vault from before across by itself, after the first sync on each
device: everything it and the helper wrote directly into `backstage/` (the
settings files, `devices/`, `encryption/`, `trash/`, `calendar/`) goes to the
same place under `.backstage/`, as an ordinary move, so path links follow. A
helper that follows its files by `uid:` (§6.2) needs nothing else: until the
move it finds them at the old address and updates them there, and after it, at
the new one. What it writes new goes to `.backstage/calendar/` either way. It
should treat `backstage/trash/` as trash as well as `.backstage/trash/` until
every device has moved, since a meeting deleted on a device that has not moved
yet is put there.

Everything under `.backstage/calendar/` is the importer's, so emptying it clears
the imports and nothing of yours — which is why your notes on a meeting and a
meeting you detach are both filed in `Calendar/<year>/<month>/` (§5.5), never in
there.

The account level is there from the first account on, not added with the
second: added later, it would move every file already written, which breaks
links and the manifest's paths (§6.2) alike. The year and month levels are the
same browsability argument as for hand-made events.

**Slate reads none of the names below `.backstage/`**, and must not start to.
The only folder it knows is `.backstage/` itself, which predates this design (as
`backstage/`) and means what it always has. What a note *is* comes from its frontmatter — the
agenda takes any imported event anywhere in backstage outside its trash —
and where Slate files something (your notes, a detached meeting) is worked out
from its `start:`. So the folders under `.backstage/calendar/` are the helper's
setting to change.

**A file's name is stable for the life of its record.** When a meeting is
renamed upstream the helper updates `title:` and leaves the filename alone —
renaming would break every path link to it, your notes' `meeting:` among them.
Slate reads an import in the importer's shape by its `title:` whatever the front
of its name says, so the agenda shows the new name.

**The importer disambiguates differently**, and deliberately. It uses a short
stable suffix derived from the `uid` — `Standup (a41b).md` — because it writes
hundreds and *stability* is its requirement: a recurring series it re-syncs must
land on the same filenames every run, and a date would force a rename every time
a meeting moved, breaking every link pointing at it. A hand-made event is
written once and never rewritten by anything, so it can afford a date that goes
stale; an imported one cannot. Same problem, two answers, and the difference is
who rewrites the file. The importer writes `title:` too.

**The importer's name, exactly** (`importedNoteName` in `src/core/eventname.ts`
is the reference): the title made safe for a filename and cut to fit the same
way a hand-made one is (`safeSegment`, then 120 characters in all), a space,
and in brackets a tag: the first four **lowercase hex** digits of the SHA-256 of
the record's `uid` (UTF-8), lengthened a digit at a time, up to eight, only when
another file in the same folder already has it. Worked examples, as files, are
in `docs/examples/`.
The agenda, Linked Mentions and *Write notes* read a name against its `title:`
as they do a hand-made one — `Standup (a41b)` with `title: Standup` reads as
`Standup`, colon and all when the title has one — and a name in any other shape
is read as its filename. One ambiguity is accepted: a file renamed by hand to
exactly `<its title> (<hex>)` reads as its title.

**Body.** The importer lays the frontmatter out again for reading, as it does
a contact's (§2.2), so an imported meeting reads as one in any Markdown app. A
level-one heading with the title. Then a list of the details, each only when
there is one:

- `**When:**`: `Monday 21 September 2026, 9:30 – 10:00 AM`, or `…, all day`,
  with a span of days naming a shared month and year once
  (`Monday 21 – Tuesday 22 September 2026, all day`);
- `**Where:**`;
- `**Join:**` for a link to a known meeting service, `**Link:**` for any other;
- `**Calendar:**`.

Then `## Attendees`, the same items as `attendees:` (above the cap, where there
is no list, how many there are: `20 attendees`, §6.4), and `## Description`.
One blank line between blocks, one newline at the end. English and fixed, never
the machine's locale, and a 12-hour clock as the agenda shows one. A meeting
held in a zone other than the owner's home zone adds the zone's city:
`2:30 – 3:30 PM Budapest time`. The home zone is a helper setting, never the
machine's zone of the moment, so travelling rewrites nothing (§6.5). Slate
reads none of the body: the frontmatter stays the data.

**Bodies stay short.** The description is truncated to roughly 500 characters,
conference boilerplate is stripped, and the join link goes in `url` rather than
being left in prose. See §7 for why this matters more than it looks.

### 2.2 Contact notes

A contact is written twice over, on purpose: the **frontmatter** holds the data,
one key per kind of detail and label, for Slate and anything else that reads
properties; the **body** is the same data laid out the way a contacts app shows
it, for a person to read. The helper writes both from one record on every run,
so they cannot drift — and the body is plain Markdown, so it reads the same in
source mode and in any other Markdown app, with tappable `tel:` and `mailto:`
links. (`$(name)` substitution was considered for the body and rejected: a
missing field shows as a literal `$(phone_work)`, it renders only in Slate's
rich modes, and it cannot make a link.)

```markdown
---
name: Jane Doe
nickname: Janey
org: Example Corp
department: Design
job_title: Head of Design
phone_mobile: "+1 555 0143"
phone_work: "+1 555 0100"
email_home: [jane@example.com, jd@me.com]
email_work: j.doe@work.example
address_home: "12 Rua Augusta, 1100-053 Lisboa, Portugal"
url_homepage: https://jane.example
birthday: 1984-03-02
date_anniversary: 2010-06-14
related_spouse: Sam Doe
aliases: [Jane Smith, JD]
source: fastmail
uid: jane-doe@fastmail.com
---

# Jane Doe

Head of Design · Design · Example Corp

## Phone

- mobile · [+1 555 0143](tel:+15550143)
- work · [+1 555 0100](tel:+15550100)

## Email

…
```

The complete file is `docs/examples/vault/Contacts/Address Book/Fastmail/Jane
Doe.md`, and it is the reference for every detail below.

**Keys.** Flat, because Slate's frontmatter is: a value is text, a list, a
number or true/false, and there are no nested objects. So the label goes into
the key — `<kind>_<label>` — and a list is used only when the same label
repeats, in the order the contact has them.

| Kind | Keys | Value |
| --- | --- | --- |
| Name | `name` | The display name as the contacts app shows it. |
| | `nickname`, `org`, `department`, `job_title` | Text. **`job_title`, never `title`**: on an event `title:` is its name (§2.1), and one key must not mean two things. |
| Phone | `phone_<label>` | As the contact has it written (`+1 555 0143`). |
| Email | `email_<label>` | The address. |
| Address | `address_<label>` | One line: the street lines, then locality, region and postcode as the country writes them, then the country, joined by `, `. |
| URL | `url_<label>` | The URL. |
| Birthday | `birthday` | `YYYY-MM-DD`, or `--MM-DD` when the year is not known. |
| Other dates | `date_<label>` | As `birthday`. **Never a bare `date:`** — in Slate that files a note on the calendar; an unlabelled date is `date_other`. |
| Related | `related_<label>` | The person's name, as plain text. |
| Social | `social_<service>` | The username, or the URL when there is no username. |
| Messaging | `im_<service>` | The username. |

Then `aliases`, `source` and `uid` (§2.3, §4.4). Keys are written in exactly
this order, kind by kind, and within a kind by first appearance on the card.
Kinds with nothing in them are left out entirely.

**Labels** become lowercase slugs. Apple's built-in labels map to their plain
names — `home`, `work`, `school`, `other`, `mobile`, `iphone`, `main`,
`home_fax`, `work_fax`, `other_fax`, `pager`, `homepage`, `anniversary`, and
the relation names (`spouse`, `partner`, `child`, `parent`, `mother`,
`father`, `sibling`, `friend`, `manager`, `assistant`, …). A custom label is
lowercased, every run of characters outside `a–z` and `0–9` becomes `_`, and
leading and trailing `_` go: "Lake house" → `address_lake_house`. A value with
no label, or a label that slugs to nothing, takes the bare kind — `phone`,
`email`, `address`, `url` — except dates, which take `date_other` (above).

**Not written:** photos (megabytes into a sync set that reaches your phone);
vCard categories as `#tags` (somebody else's taxonomy inflating your tag
counts); and the contact's note field, which Apple only lets an app read with
an entitlement granted case by case. What you know about a person goes in your
own note instead — *Write notes* (§5.5).

**Body.** A level-one heading with `name`; then, if there are any, one line of
`job_title`, `department` and `org` joined by ` · `; then, if there is one, a
line with the nickname in quotation marks (“Janey”). Then one section per kind
that has anything in it, **in the order Apple's Contacts shows them**:

1. `## Phone` — `- <label> · [<number>](tel:<digits>)`, the link keeping only
   digits and a leading `+`.
2. `## Email` — `- <label> · [<address>](mailto:<address>)`.
3. `## Address` — `- **<label>**`, then the address one line at a time,
   indented two spaces under the item; every line but the last, the label's
   included, ends in two spaces (a Markdown line break).
4. `## URL` — `- <label> · <<url>>`.
5. `## Birthday` — the date alone: `2 March 1984`, or `2 March` without a year.
6. `## Dates` — `- <label> · 14 June 2010`.
7. `## Related` — `- <label> · <name>`.
8. `## Social` — `- <service> · <value>`.
9. `## Messaging` — `- <service> · <value>`.

A label is shown as its slug with `_` read as a space (`home fax`); an
unlabelled value shows no label and no ` · `. Month names are English and
fixed, never the machine's locale, so the file comes out the same on every run
(§6.5). One blank line between blocks, one newline at the end.

**Filenames.** `Contacts/Address Book/<Account>/Jane Doe.md` — flat within the
account, because the filename *is* the link target and `[[Jane Doe]]` is the
entire point. A link resolves by filename wherever the file is, so the folders
above it cost nothing. "Address Book" because it says what the folder is.
Contacts you keep by hand, contacts you detach, and your notes on people
(`Notes on Jane Doe.md`, §5.5) live in `Contacts/` itself.

Collisions take a disambiguator from `org` or the email local-part:
`Jane Doe (Example Corp).md`. **The check is vault-wide, not per folder.** With
one folder per account the same person can arrive from two, and two
`Jane Doe.md` in different folders are a shared name — `[[Jane Doe]]` then
means whichever sorts first by path, which is to say whichever account happens
to be named earlier in the alphabet. So a name any other note in the vault
already has, imported or yours, is disambiguated.

### 2.3 The `source:` marker

One meaning: *a program owns this file and will overwrite it*. It drives the
read-only banner (§5.5), the roll-up exclusions (§4.3), and the helper's own
delete-safety check (§6.2).

**Slate reads it only beside `uid:`.** `source:` on its own was already taken
before this design reached the code: an Ask conversation keeps the rule it
searches over there (`source: all`, `source: "#work"`), an AI summary records
what it summarised, and notes clipped from the web conventionally name their
page with it. Read alone, every conversation became a locked page its own
composer could not write to, and every summary and clipping vanished from the
note list. The helper writes both keys on every file anyway, and nothing else
writes `uid:`, so the pair is unambiguous where the one key is not. Detach
removes both.

---

## 3. Time, precisely

iCalendar already solved this, so the format transliterates its model rather
than inventing one. iCal has three ways to write a start time; each maps to one
frontmatter shape.

**All-day** — `DTSTART;VALUE=DATE:20260921`

```yaml
start: 2026-09-21
```

A bare date and no time. That is the whole signal; no `allday: true` is needed,
because "has no time component" is unambiguous, and it keeps `calendarDateFor`
(`src/core/markdown.ts:920`) working on it untouched.

> **The trap.** iCal's `DTEND` for an all-day event is *exclusive*: a one-day
> event on the 21st is written `DTSTART:20260921 / DTEND:20260922`. Copied
> through literally, every one-day event renders as two days long. **Slate's
> `end` is inclusive**, and the helper subtracts a day.

**Floating local time** — `DTSTART:20260921T093000`

```yaml
start: 2026-09-21T09:30
end: 2026-09-21T10:00
```

No zone: half nine wherever you are. The right shape for the overwhelming
majority of events, and the one you would write by hand.

**Zoned** — `DTSTART;TZID=America/New_York:20260921T140000`

```yaml
start: 2026-09-21T14:00
end: 2026-09-21T15:00
tz: America/New_York
```

**The rule that makes this unambiguous: `start` and `end` are always written in
the zone named by `tz`, and when `tz` is absent they mean the device's local
zone.** So the file reads as the meeting's own local time — "14:00 in New York",
which is how the meeting was described to you — and the zone name is there for
Slate to convert with `Intl.DateTimeFormat`, which every browser ships. No
timezone library is needed.

In the rail a zoned event renders as `14:00 · New York` with your own time in
the primary position.

**Why not an offset** (`2026-09-21T09:30+01:00`). It is correct but worse here:
an offset says *when* without saying *where*, and "where" is what you want on
screen. `+01:00` gives nothing to render as a label, breaks across DST for
anything recurring, and a human editing the file by hand has to know it.
`tz: Europe/London` survives DST, renders as words, and is what the source
system actually stored.

In practice ~95% of event files carry `start` and `end` and nothing else. `tz`
exists so the remaining 5% are not lossy.

---

## 4. Slate core changes

### 4.1 Index additions

`NoteIndexEntry` (`src/core/types.ts:115`) gains three fields, computed in
`buildEntry` (`src/core/vault.ts:340`) from frontmatter that is already being
parsed there — no second pass over the text:

```ts
/** Set when this note has a `start:`. Undefined for ordinary notes. */
event?: { start: number; end: number; allDay: boolean; tz?: string }
/** The provider slug from `source:`, if any. Externally owned when set. */
source?: string
/** Other names this note answers to, from `aliases:`, as written. */
aliases: string[]
```

`event` is one optional object rather than four flat fields on purpose: this
struct is held per note for the whole session, and most notes have no event.

### 4.2 Derived signals

There are two today — `notes` (everything visible, `src/core/vault.ts:520`) and
`contentNotes` (`notes` minus templates, `src/core/vault.ts:548`). This adds a
third tier between them.

```
notes          = everything visible          → search, ⌘K, autocomplete,
                                               orphan scan, rename repointing
linkableNotes  = notes − templates           → backlink SOURCES, eventsByDay
contentNotes   = notes − templates − external → every roll-up

eventsByDay also reads backstageEvents: imported events in backstage, outside
its trash (§1.1).
```

`contentNotes` gains one more exclusion, and because the roll-ups already read
it, **the task list, tag counts, calendar dots, Tag Folder matches,
related-notes and the note list all exclude imported material for free.** That
is the whole value of following the Templates precedent rather than inventing a
mechanism.

**`linkableNotes` exists for one specific reason.** `backlinkMap`
(`src/core/vault.ts:634`) iterates `contentNotes` to find link *sources*. Drop
imported events from `contentNotes` and their `attendees: [[Jane Doe]]` links
are never indexed — so Jane's Linked Mentions panel comes back empty, which
would kill the highest-value thing in this whole design. Backlink sources
therefore read `linkableNotes`.

`unresolvedLinks` (`src/core/vault.ts:659`) stays on `contentNotes`: a broken
link inside a generated file is not yours to fix.

```ts
/** date (local midnight ms) -> events on that day, earliest first. */
export const eventsByDay = computed(() => { /* over linkableNotes */ })
```

It reads `linkableNotes` so that a folder template carrying a sample `start:`
never lands on the agenda — a real hazard given §5.4.

### 4.3 Which surfaces see what

| Surface | Reads | Imported event | Imported contact |
| --- | --- | --- | --- |
| Note list (middle column) | `contentNotes` | ✗ | ✗ |
| Calendar month dots | `contentNotes` | ✗ | ✗ |
| Tag counts / Tag Folders | `contentNotes` | ✗ | ✗ |
| Task roll-up | `contentNotes` | ✗ | ✗ |
| Related notes | `contentNotes` | ✗ | ✗ |
| Unlinked mentions | `contentNotes` | ✗ | ✗ |
| **Agenda** | `linkableNotes` + `backstageEvents` | **✓** | n/a |
| Backlinks (as source) | `linkableNotes` | ✗ *(backstage)* | ✓ |
| **Backlinks (as target)** | `titleIndex` / path | **✓** *by path only* | **✓** |
| Search | `notes` | ✗ *(backstage)* | **✓** |
| `[[` autocomplete, ⌘K | `notes` | ✗ *(backstage)* | **✓** |
| Folder listings, sidebar | `notes` | ✗ *(backstage)* | ✓ |
| Orphan scan | `notes` | ✗ *(backstage)* | ✓ *(correctness)* |
| Rename repointing, as a *target* | path | ✓ | ✓ |
| Rename repointing, as a *file to rewrite* | — | ✗ | ✗ |

Imported events are in backstage (§1.1), so every surface that reads `notes`
skips them by the rule it already had. The agenda is the way in; your notes on a
meeting link back to it by path; the meeting's Linked Mentions are those notes.

The orphan scan row is not a preference. The orphan scan must see every file that
references an attachment, or an image used only by an imported note is reported
unused and offered for deletion — the same reason templates are exempted from
the roll-ups but never from the orphan scan.

Repointing is split on purpose. A link *to* an imported note, written in one of
yours, follows it when it moves or is renamed, like any link. A link written
*in* an imported note is never rewritten by Slate: the helper rewrites those
itself from the current names on every run (§6.4), and a file that no longer
matches what it last wrote is one it treats as edited by hand and stops
updating (§6.2) — so renaming one contact froze every meeting she was in. Until
the helper's next run such a link may point at the old name; that is the cost,
and it lasts one run.

**A consequence designed away:** Jane Doe's Linked Mentions panel would have
held three notes you wrote and two hundred meetings. With meetings in backstage
their attendee links are no one's mentions; *Write notes* copies the attendees
into your notes instead (§5.5), so Jane's mentions are the meetings you wrote
about. `LinkedMentions.tsx` still groups by origin, your own notes first and
imports folded under a count, for what imported contacts link to.

### 4.4 Aliases

`aliases:` feeds `titleIndex` (`src/core/vault.ts:570`), which today maps
lowercased filename to path, first writer winning so that link targets stay
stable when titles collide.

**The build must be two passes: every filename first, then every alias.**
Otherwise an alias on one note can claim a name that is another note's actual
title, and first-writer-wins would let it. Filenames always beat aliases; among
aliases, first still wins.

This is a general Slate feature, useful with no integration in sight. It is also
what stops links rotting when somebody's display name changes upstream: Slate's
rename-repointing cannot fire for a rename that happened on disk, so without
aliases every `[[Jane Doe]]` breaks silently the day the helper renames her file.

---

## 5. Interface

### 5.1 The agenda panel

A new `AgendaPanel` in `RightRail.tsx`, following the existing `rail-section`
shape:

- Header: the selected day, matching `DayNotesPanel`'s current header.
- All-day events pinned at the top, unlabelled.
- Timed events in a list, `09:30` in a fixed-width gutter, title beside it.
  **Not** a time grid: a grid needs vertical space the rail has not got, and
  this is a surface for reading a day, not for scheduling one.
- A row reads as the event's *name*: the title recorded in `title:`, while the
  filename is still the one made from it — not the trailing ` - 2026-09-21` the
  filename carries for uniqueness, since the panel is under a heading naming the
  day and puts the clock in its own column already. A renamed note reads as its
  filename, and one with no record is read by shape (§2.1, *Filenames*).
- A zoned event whose clock differs from yours shows a small globe beside its
  name; the time where it is held (`02:30 PM Budapest`) is in the row's hover
  text. It was written out beside the name at first, and never shrinking, it
  left a long name room for three letters.
- Every row's hover text is the whole name, which the rail cuts short.
- A small provider mark on external events; nothing on your own.
- Empty state: "Nothing scheduled.", matching `rail-empty` elsewhere.
- A row opens its note.

### 5.2 Rail composition

```
CalendarPanel
AgendaPanel        ← new
DayNotesPanel      ← its notes list is now conditional
DueTasksPanel
```

`DayNotesPanel` renders its **notes list** only when the middle column is not
already showing the same thing — that is, when `scope.kind !== 'day'`, or when
the scoped day differs from the selected one. Its other three parts — the day
header, *Create daily note*, the day's due tasks and `AddTaskRow` — always
render, because nothing else in the app duplicates them.

Concretely: in the default `filter` mode a calendar click scopes the list to
that day (`src/ui/state.ts:635`) off the same `notesByDay` map the rail reads,
so the rail drops its copy. In `daily` mode a click opens or offers that day's
daily note and never touches the scope, so the rail keeps it. Browsing a folder
with today implicitly selected, it keeps it.

### 5.3 Phone

The rail panels already double as full-screen tabs — that is why they are
exported individually. `AgendaPanel` joins them under the month on the calendar
tab. `DayNotesPanel`'s `omitOwed` flag is the precedent for the small per-surface
differences.

### 5.4 Creating an event

- A `>New event` command in the palette: asks for a title, writes
  `Calendar/<year>/<month>/<title> - <date>.md` with `start` and `end`
  prefilled from the selected day, and opens it.
- A folder template on `Calendar/` for anyone wanting extra fields. This uses
  the existing folder-template mechanism; there is nothing new to build.
- Optionally a `+` in the agenda header, calling the same thing.

No event editor and no date-picker widget. The frontmatter form in
`Properties.tsx` already edits these keys.

### 5.5 Read-only, and Detach

Any note with `source:` set opens read-only, with a banner naming the provider
and two actions, for a meeting and a contact alike.

**Write notes** is the one a meeting is usually opened for. It makes a note of
your own in `Calendar/<year>/<month>/`, named as a hand-made event would be
(`Standup - 2026-09-21`), carrying `date:` — which files it on the meeting's
day, in that day's list and under its dot — and `meeting: "[[Standup (a41b)]]"`,
the link back, which puts it first in the meeting's Linked Mentions. No
`start:`, and no `Calendar/` folder template, which opens with one: either would
make your notes an event of their own and the meeting would be on the agenda
twice. Pressed again, it opens the notes you already have, found by that
`meeting:` link. The same action sits on the meeting's agenda row.

**Detach from `<source>`** strips `source:` and `uid:` and leaves an ordinary
note you own — and moves it out of the importer's folder, which is emptied
wholesale and would take it along. A meeting goes to `Calendar/<year>/<month>/`
under the name `>New event` would have given it; a contact goes to `Contacts/`
under the name it had, which is its link target. The move goes through the
same rename machinery as any other, so every link to it follows. A meeting
whose `start:` cannot be read is refused rather than filed — it is still a
meeting, not a person, and has no day to be filed under — with a note to fix
the time in the calendar it comes from. (One rule decides the kind, for Write
notes and Detach alike: no `start:` is a person, a readable one a meeting, an
unreadable one a broken meeting.)

Read-only means everything in Slate that would change the file's *contents*:
the body and the properties form, ticking or dating its tasks from a list,
Quick Add, transcripts and Insert, *Change this passage*, restoring a version,
pinning, and rewriting links in it (§4.3). Duplicate is off as well: a copy
beside an import lands in the importer's folder and keeps its `start:`, so the
meeting would be on the agenda twice — *Write notes* and *Detach* are what a
copy would have been for.

Where it lives is yours. Moving an imported note, renaming it, or renaming or
moving a folder of them all work as they do for any file, because the helper
finds its files by `uid:` wherever they are (§6.2). (For meetings this is
mostly moot: they are in backstage, and reached from the agenda.) Reading,
linking and asking about it all work too, and so does deleting — a deleted
meeting goes to `.backstage/trash/`, off the agenda, and the helper writes it
afresh on its next run while the calendar still has it (§6.2). To be rid of a
meeting, delete it in the calendar.

*Write notes* also copies the meeting's `attendees:` into your note — a copy of
who was there, not a live view — and links the meeting by its path.

A contact has *Write notes* too. It makes one note per person, not per
occasion — `Contacts/Notes on Jane Doe.md`, with `contact: "[[Jane Doe]]"`
linking back — and opens it again on every later press. Its own name, not the
contact's: a second `Jane Doe` would make every `[[Jane Doe]]` ambiguous. The
note is first in the contact's Linked Mentions.

Restoring an old version of a note you have detached restores its text
without `source:` and `uid:` — a version from before the Detach still carries
them, and would otherwise hand the note straight back to the importer.

Without this the failure is concrete rather than theoretical. You fix a typo;
the helper rewrites the file on its next run; the folder adapter has no
conditional write (`src/adapters/folder.ts:21`); the engine's three-way merge
resolves it as a **conflict copy** — a second file in your vault named after a
meeting you do not own. Weekly, that is a vault accreting junk.

---

## 6. The helper

Outside this repository, in its own project. Specified here only because the
format is a contract with two sides.

### 6.1 Architecture

*Revised: the helper is `slate-bridge-mac`, a macOS menu-bar app in Swift
(https://github.com/msalty/slate-bridge-mac). An earlier plan — vdirsyncer for
transport and a Python projector — is superseded; a helper for another OS
would be a separate app writing the same format.*

*Planned: a second helper, `slate-bridge-server`, takes the same engine to a
Linux container for machines without macOS. It reads iCloud, Fastmail and other
CalDAV/CardDAV servers, Google and Microsoft 365 over the network, so unlike
the Mac helper it holds credentials, and it expands recurrence itself where the
server does not. It writes this format byte for byte as the Mac helper does,
and §6.2–§6.5 apply to it unchanged; one helper per vault still holds (§9). Its
plan is `docs/SERVER-PLAN.md` in the helper's repository.*

```
macOS Calendar accounts ──EventKit──┐
                                    ├──> records ──project──> <vault>/.backstage/calendar/<Account>/
macOS Contacts accounts ──Contacts──┘                          <vault>/Contacts/Address Book/<Account>/
```

EventKit and the Contacts framework already read every account the Mac has in
System Settings — iCloud, Google, CalDAV, Exchange and Microsoft 365 — so the
helper handles no credentials, speaks no protocol and needs no network code.
What is left is the part that is the design: **projection**, a pure function
from records to files (frontmatter, names, bodies, attendee links), kept apart
from the frameworks so it is tested against the example vault
(`docs/examples/`) without permissions; and the **writer**, which applies §6.2
to a real folder.

It runs as a menu-bar app started at login: at launch, every 15 minutes, on
*Sync Now*, and when the calendar or contacts store says it changed. The vault
folder is chosen once and kept as a security-scoped bookmark.

### 6.2 Ownership and deletion

State lives **outside the vault**, in the helper's own directory:

```json
{ "uid@provider": { "path": ".backstage/calendar/Fastmail/2026/09/….md", "hash": "sha256…", "gen": 41 } }
```

A file is overwritten or deleted only when **all three** hold:

1. it is in the manifest;
2. its `source:` still names this provider;
3. its hash matches what the helper last wrote.

Fail (3) and the file has been edited by hand — leave it, log it, never touch it
again. Fail (2) and it has been detached. This is what makes §5.5's Detach mean
something durable rather than cosmetic.

**A file is followed by its `uid:`, not held to its path.** When a manifest
entry's file is not at the recorded path, the helper looks through the vault for
a file whose `source:` names this provider and whose `uid:` is the entry's —
reading only frontmatter, and only on a miss, so it costs nothing on an ordinary
run. Found, the file was moved or renamed in Slate: the manifest takes the new
path and the file is kept up to date there, under whatever name it now has.
This is what lets a person move `Contacts/Address Book` wholesale, or file one
contact somewhere else, with no setting to change and nothing duplicated.

**Never follow a file into `.backstage/trash/`.** Deleting a note in Slate moves
it there, `source:` and `uid:` intact, and a search by `uid:` finds it. Followed,
the helper kept the trashed copy up to date and never wrote the meeting again —
a deleted meeting stayed deleted while the calendar still had it. The trash is
not a place a file was moved to; a file found only there is gone.

Two files claiming one `uid:` (a copy made outside Slate, say): the one whose
hash matches what the helper last wrote is the record, and the other is left
alone and logged. Neither is deleted.

**A manifest entry whose file is gone is written afresh**, as a new file, if the
record is still upstream. Gone means not found by `uid:` either: deleted in
Slate, or detached — Detach takes out `source:` and `uid:`, so the search above
finds nothing. Chosen over remembering detached records and skipping
them, so that a detached meeting does not take the live one with it: the copy
you detached stops changing, and the one the calendar keeps goes on following
it — moved, renamed, cancelled. The cost is that a detached meeting that is
still upcoming is on the agenda twice, once as yours and once as the
calendar's, which is the honest picture of two copies that can now disagree.
For notes about a meeting that should keep following it, *Write notes* is the
action, not Detach.

**Deletion has two distinct paths, and conflating them is a bug:**

- *Cancelled upstream* — the UID is absent from a **complete and successful**
  fetch. Delete.
- *Slid out of the window* — the occurrence now falls outside the window.
  Delete, but by generation rather than by absence.

A partial or failed read triggers neither. The helper must never infer
deletion from an empty or short result — no permission, a calendar or account
temporarily missing, a store that returned nothing where it had events: skip
deletion for that source, and say so.

### 6.3 Window and recurrence

The window is **now − 1 month → now + 3 months**, recomputed each run.

Recurrence is expanded **before Slate sees it**: one markdown file per
occurrence, in-window only, with exceptions and moved occurrences already
resolved. EventKit's date-range query returns occurrences, not series, so the
helper has no recurrence engine either. Each occurrence needs a `uid:` that is
the same on every run — the item's external identifier plus the occurrence's
original start does it, and is what keeps a moved occurrence the same file.
Slate never sees a recurrence rule and contains no code that understands one.

The alternatives were considered and rejected. One file per *series* with Slate
expanding the rule puts an iCalendar engine inside Slate, which is the bloat
this whole design exists to avoid. One file per *day* holding a list is smaller
still but kills per-event linking and collides with daily notes.

Per-occurrence costs roughly 300–600 files for a meeting-heavy calendar, which
§7 shows is comfortable.

### 6.4 Attendee linking

For each attendee on an event:

1. Match by **email** against the contact projection — every `email_*` value
   of every contact (§2.2). Exact match only — no name fuzzing.
2. Matched: write `"[[Jane Doe]]"`, using the contact's current filename —
   the name it has *now*, found by its `uid:` (§6.2), since it may have been
   renamed or moved in Slate. Slate leaves these links alone when a contact is
   renamed (§4.3) and relies on this step to bring them up to date. Where two
   notes share that name, write the contact's path instead, as Slate does.
3. Unmatched: write the display name as **plain text**, never a wikilink. This
   is what keeps unresolved-link noise at exactly zero.
4. Skip yourself.
5. **Skip the list entirely above ~12 attendees.** A 200-person all-hands must
   not write 200 wikilinks into the vault.

Contacts are therefore projected *before* events on every run.

### 6.5 Idempotence

Non-negotiable, because everything the helper writes lands in a sync set that
reaches every device.

- Deterministic serialization: fixed key order, fixed list formatting, fixed
  date formatting.
- **No generated timestamps.** No `synced_at:`, no `generated:`. One such key
  turns every run into a full-vault rewrite.
- Compare bytes before writing and skip identical files entirely — do not even
  touch the mtime. The folder adapter's `rev` is mtime plus size, so a no-op
  touch still costs a re-read and a reconcile pass for every file, every run.

---

## 7. Scale, and the search index

The thresholds, from `src/core/vault.ts:455`:

```
INDEX_FROM_NOTES = 1000
INDEX_FROM_BYTES = 4_000_000
```

`worthIndexing()` (`src/core/vault.ts:473`) checks `indexMap.size` against the
first and the sum of `entry.size` against the second; either gate trips it.
`indexMap` holds every indexed note, so imported events count toward it wherever
they live.

**Crossing it is not a cliff and not a correctness boundary.** The index is a
filter in front of the same linear scan, and it is allowed to be loose but never
wrong — it may hand the scan a note the scan then rejects, and may decline to
narrow at all, but a note that matches is never left out. Results are identical,
in identical order, either way. What it costs is a third of a second or so of
background CPU per cold start at three thousand notes, in 8ms idle slices, never
on the critical path, plus memory roughly the size of the vault's distinct
vocabulary.

**And the projection is unusually cheap by that measure.** The index is over
runs of non-whitespace, deduplicated across the whole vault. Six hundred event
files are enormously repetitive — "Standup", "Weekly", the same dozen attendee
names, the same three rooms — so they raise the note count and barely touch the
vocabulary.

What would genuinely hurt is **bodies**. A calendar invite's `DESCRIPTION` is
usually dial-in boilerplate and a legal footer; six hundred copies of that is
real megabytes, real vocabulary, and a search for "meeting" that returns a wall
of invites. Which is where §2.1's truncation rule comes from.

---

## 8. Non-goals

Two-way sync. RSVP or invitation handling. Free/busy. Editing recurrence in
Slate. Creating or editing contacts in Slate. Contact photos. VTODO import. A
bespoke contacts browser — a folder, `⌘K` and the backlinks panel *are* the
contacts browser.

---

## 9. Risks

| Risk | Mitigation |
| --- | --- |
| An upstream display-name change breaks `[[links]]` | `aliases:` (§4.4); the helper records every prior name |
| A meeting renamed upstream | Its file keeps its name for the life of the record; `title:` changes, and Slate reads an import by its record (§2.1) |
| Only macOS is covered | Accepted; another OS gets its own helper writing the same format |
| Two machines running the helper | Specified as one machine only; the manifest is machine-local |
| The phone shows a stale projection | Accepted — it is read-only there by nature, and the window is three months wide |
| Jane's backlinks drowned by 200 meetings | Meetings live in backstage and make no mentions; your notes carry the attendees (§1.1, §5.5) |
| The vault crosses the index threshold | Short bodies and a bounded window (§7) |

---

## 10. Delivery

Ten slices. Each merges on its own and leaves the app working. **v1 ships at the
end of slice 3, with no integration in existence.**

### Phase A — core, no integration

**0 · Aliases.** `aliases:` on the index, two-pass `titleIndex`, tests for the
filename-beats-alias rule. A standalone Slate feature that ships and is useful
with nothing else built.

**1 · Event model.** `event?` on `NoteIndexEntry`; frontmatter parsing including
the all-day rule, the inclusive `end`, and `tz`; `eventsByDay`; the
`linkableNotes` signal. **No UI at all.** Core and tests.

**2 · The agenda.** `AgendaPanel`, rail recomposition, the conditional
`DayNotesPanel` notes list, the phone tab. The visible payoff.

**3 · Authoring.** The `>New event` command, the `Calendar/` folder template,
the agenda `+`.

> **v1 ships here.** Hand-written events, a working agenda, aliases. Complete
> and coherent with zero external machinery — and it proves the format before
> anything depends on it.

### Phase B — making Slate ready to receive

**4 · Origin.** `source:` on the index, `isExternal`, the `contentNotes`
exclusion, grouped Linked Mentions. Must land before any real data arrives, or
six hundred events flood the note list.

**5 · Read-only.** The banner, the locked editor, the Detach action.

> **Slate is done here.** Everything after this is a separate repository.

### Phase C — the helper

In `slate-bridge-mac` (§6.1), in this order:

**6 · Core projection.** Records to files, against `docs/examples/` as golden
files: names, frontmatter, bodies, attendee linking. No frameworks, no
permissions.

**7 · Writer.** §6.2 against a real folder: the manifest, the three-condition
rule, following files by `uid:` and never into `.backstage/trash/`, re-creating
missing files, both deletion paths, idempotence (§6.5).

**8 · Contacts.** The Contacts framework source (§2.2), projected before events
because attendee linking reads them.

**9 · Events.** The EventKit source: occurrences in the window, stable
per-occurrence `uid:`, the inclusive all-day `end`, zones (§3), attendee
linking (§6.4).

**10 · The app.** Menu bar, settings, login item, scheduling.

The ordering has one deliberate property: **every slice up to 5 is worth having
even if the helper is never written**, and the helper's slices build its
correctness (projection, then ownership) before anything touches a real
calendar. Nothing in the middle is load-bearing on something that does not exist
yet.
