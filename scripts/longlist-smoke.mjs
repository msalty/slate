/**
 * The note list over a vault too long to draw (ui/RowBlocks.tsx).
 *
 * What it checks only exists in a browser: which rows are on the page, how tall
 * the list believes it is, and that nothing in use is taken away by scrolling.
 *
 * Run with:  node scripts/longlist-smoke.mjs
 */

import { chromium } from 'playwright'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'

const DIST = process.env.SMOKE_DIST || resolve('dist')
const PORT = Number(process.env.SMOKE_PORT) || 4186
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }
const NOTES = 3000

const server = createServer(async (req, res) => {
  const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname).slice(1) || 'index.html'
  try {
    const body = await readFile(join(DIST, rel))
    res.writeHead(200, { 'Content-Type': MIME[extname(rel)] ?? 'application/octet-stream' }).end(body)
  } catch {
    res.writeHead(404).end()
  }
})
await new Promise((r) => server.listen(PORT, r))

let failed = 0
function check(name, ok, detail = '') {
  if (!ok) failed++
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${detail === '' ? '' : ` — ${detail}`}`)
}

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  args: ['--no-sandbox'],
})

async function open(options, init) {
  const ctx = await browser.newContext({ serviceWorkers: 'block', ...options })
  const page = await ctx.newPage()
  page.setDefaultTimeout(8000)
  page.on('pageerror', (e) => check('no uncaught error', false, e.message))
  if (init) await page.addInitScript(init)
  await page.goto(`http://localhost:${PORT}/`)
  await page.waitForSelector('.note-row, .empty, .shell')
  await page.evaluate(async (n) => {
    const db = await new Promise((r) => {
      const q = indexedDB.open('slate')
      q.onsuccess = () => r(q.result)
    })
    const c = Object.assign(document.createElement('canvas'), { width: 60, height: 60 })
    const blob = await new Promise((r) => c.toBlob(r))
    const tx = db.transaction('files', 'readwrite')
    const now = Date.now()
    const put = (f) => tx.objectStore('files').put({ ctime: f.mtime, dirty: true, dirtyFlag: 1, sync: {}, ...f })
    put({ path: 'pic.png', kind: 'attachment', blob, mime: 'image/png', size: blob.size, hash: 'pic', mtime: now })
    for (let i = 0; i < n; i++) {
      // Every seventh row has a picture, and so is taller than the rest.
      const text = `# Row ${i}\n\nbody ${i}\n${i % 7 === 0 ? '![[pic.png]]\n' : ''}`
      put({ path: `Row ${i}.md`, kind: 'note', text, mime: 'text/markdown', size: text.length, hash: `h${i}`, mtime: now - i * 1000 - 40 * 86_400_000 })
    }
    await new Promise((r) => (tx.oncomplete = r))
    db.close()
  }, NOTES)
  await page.reload()
  await page.waitForSelector('.note-row')
  await page.waitForTimeout(500)
  return { ctx, page }
}

const row = (page, n) => page.locator(`.note-row:has(.note-row-title:text-is("Row ${n}"))`)
const drawn = (page) => page.locator('.list-scroll .note-row').count()
/** The rows on screen, top to bottom, and whether any of the pane is blank. */
const onScreen = (page) =>
  page.evaluate(() => {
    const box = document.querySelector('.list-scroll').getBoundingClientRect()
    const rows = [...document.querySelectorAll('.list-scroll .note-row')]
      .map((el) => [el.getBoundingClientRect(), el.querySelector('.note-row-title').textContent])
      .filter(([r]) => r.bottom > box.top + 1 && r.top < box.bottom - 1)
      .sort((a, b) => a[0].top - b[0].top)
    return { titles: rows.map(([, t]) => Number(t.split(' ')[1])), blank: box.bottom - (rows.at(-1)?.[0].bottom ?? 0) }
  })
const scrollTo = async (page, y) => {
  await page.evaluate((y) => (document.querySelector('.list-scroll').scrollTop = y), y)
  await page.waitForTimeout(250)
}
const inOrder = (t) => t.length > 5 && t.every((n, i) => !i || n === t[i - 1] + 1)
const height = (page) => page.evaluate(() => document.querySelector('.list-scroll').scrollHeight)

/** Up 400px at a time: the furthest any row landed from where that should put it. */
async function worstJump(page) {
  let worst = 0
  for (let i = 0; i < 40; i++) {
    const off = await page.evaluate(async () => {
      const list = document.querySelector('.list-scroll')
      const at = list.getBoundingClientRect().top
      const row = [...list.querySelectorAll('.note-row')].find((el) => el.getBoundingClientRect().top > at)
      const was = row.getBoundingClientRect().top
      list.scrollTop -= 400
      await new Promise((r) => setTimeout(r, 90))
      return Math.abs(row.getBoundingClientRect().top - was - 400)
    })
    worst = Math.max(worst, off)
  }
  return Math.round(worst)
}

try {
  {
    const { ctx, page } = await open({ viewport: { width: 1400, height: 900 } })
    check('only rows near the screen are drawn', (await drawn(page)) <= 200, await drawn(page))
    const tall = await height(page)
    check('the list is as tall as all of them', tall > NOTES * 45, tall)

    let ok = true
    for (const part of [0.13, 0.5, 0.77, 0.31]) {
      await scrollTo(page, tall * part)
      const s = await onScreen(page)
      if (!inOrder(s.titles) || s.blank > 1) ok = false
    }
    check('wherever it is scrolled to, the pane is full of rows in order', ok)
    check('and the ones left behind are gone', (await drawn(page)) <= 250, await drawn(page))

    const lines = await page.evaluate(() =>
      [...document.querySelectorAll('.note-block + .note-block > .note-row:first-child')].map(
        (el) => getComputedStyle(el, '::before').borderTopWidth,
      ),
    )
    check('the line between rows runs on across blocks', lines.length > 0 && lines.every((w) => w === '1px'), lines.length)

    await scrollTo(page, 1e9)
    const end = await onScreen(page)
    check('the last note is at the bottom', end.titles.at(-1) === NOTES - 1, end.titles.at(-1))

    // Over blocks nobody has measured.
    const jump = await worstJump(page)
    check('scrolling up does not jump', jump <= 2, `${jump}px`)

    const mid = (await onScreen(page)).titles[4]
    await row(page, mid).click()
    await page.waitForSelector('.cm-content')
    check('opening a note leaves the list where it was', (await onScreen(page)).titles.includes(mid))

    // The open note's row is there from anywhere; so is one with the focus.
    await scrollTo(page, 0)
    check('the open note keeps its row', (await page.locator('.note-row[aria-current="true"]').count()) === 1)
    await page.locator('.note-row').first().focus()
    await page.keyboard.press('Tab')
    await scrollTo(page, tall * 0.5)
    check(
      'a focused row stays when scrolled away from',
      await page.evaluate(() => document.activeElement?.classList.contains('note-row')),
    )
    await page.keyboard.press('Tab')
    await page.waitForTimeout(200)
    check('and Tab carries on from it', (await onScreen(page)).titles.includes(2), (await onScreen(page)).titles[0])

    // A jump to a note far down, from the palette.
    await page.keyboard.press('ControlOrMeta+k')
    await page.keyboard.type('Row 2222')
    await page.waitForTimeout(400)
    await page.keyboard.press('Enter')
    await page.waitForTimeout(600)
    check('a note opened from elsewhere is brought into view', (await onScreen(page)).titles.includes(2222), (await onScreen(page)).titles[0])

    // Editing it moves it to the top.
    await page.locator('.cm-content').click()
    await page.keyboard.type('edited ')
    await page.waitForTimeout(1200)
    await scrollTo(page, 0)
    check('an edited note goes to the top', (await onScreen(page)).titles[0] === 2222)

    await page.locator('input[type=search]').first().fill('body 2718')
    await page.waitForTimeout(400)
    check('search finds a row that was never drawn', (await onScreen(page)).titles.includes(2718))
    await ctx.close()
  }
  {
    const { ctx, page } = await open({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    check('phone: only rows near the screen are drawn', (await drawn(page)) <= 200, await drawn(page))
    const tall = await height(page)
    await scrollTo(page, tall * 0.4)
    const s = await onScreen(page)
    check('phone: the pane is full of rows in order', inOrder(s.titles) && s.blank <= 1, s.titles[0])

    const touch = await ctx.newCDPSession(page)
    const point = (type, x, y) =>
      touch.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] })
    await point('touchStart', 300, 400)
    for (let x = 290; x >= 120; x -= 10) await point('touchMove', x, 400)
    await point('touchEnd')
    await page.waitForTimeout(300)
    const opened = await page.locator('.swipe-row[data-open="1"] .note-row-title').allInnerTexts()
    check('phone: a row far down swipes open', opened.length === 1, opened[0])
    await scrollTo(page, 0)
    const kept = await page.locator('.swipe-row[data-open="1"] .note-row-title').allInnerTexts()
    check('phone: and is still open after scrolling away', kept[0] === opened[0])

    await scrollTo(page, tall * 0.4)
    const before = await page.evaluate(() => document.querySelector('.list-scroll').scrollTop)
    await row(page, s.titles[3]).tap()
    await page.waitForSelector('.editor-overlay')
    const after = await page.evaluate(() => document.querySelector('.list-scroll').scrollTop)
    check('phone: the list holds its place under an open note', Math.abs(after - before) < 200, `${before} → ${after}`)
    await ctx.close()
  }
  {
    // Safari, which does not hold the page still when something above it grows.
    const { ctx, page } = await open({ viewport: { width: 1400, height: 900 } }, () => {
      const supports = CSS.supports.bind(CSS)
      CSS.supports = (...a) => a[0] !== 'overflow-anchor' && supports(...a)
      addEventListener('DOMContentLoaded', () => {
        document.head.append(Object.assign(document.createElement('style'), { textContent: '*{overflow-anchor:none!important}' }))
      })
    })
    await scrollTo(page, 1e9)
    const jump = await worstJump(page)
    check('without scroll anchoring, scrolling up does not jump either', jump <= 2, `${jump}px`)
    await ctx.close()
  }
} catch (e) {
  check('run completed', false, e.message)
}
await browser.close()
server.close()
console.log(failed ? `\n${failed} failed` : '\nAll passed')
process.exit(failed ? 1 : 0)
