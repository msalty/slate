/**
 * Embedded pages in a real browser: what jsdom cannot answer, because it does
 * not load frames, run a sandbox or scroll.
 *
 * The sites are stand-ins answered from here, so it needs no network. Run against a build:  node scripts/embeds-smoke.mjs
 */

import { chromium } from 'playwright'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'

const DIST = process.env.SMOKE_DIST || resolve('dist')
const SHOTS = process.env.EMBED_SHOTS
const PORT = 4181
const BASE = '/slate/'
const URL_ = `http://localhost:${PORT}${BASE}`
const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json',
  '.wasm': 'application/wasm',
}
const server = createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, URL_).pathname)
  if (!path.startsWith(BASE)) return res.writeHead(404).end()
  const file = join(DIST, path.slice(BASE.length) || 'index.html')
  try {
    const body = await readFile(file)
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream' }).end(body)
  } catch {
    res.writeHead(404).end()
  }
})
await new Promise((r) => server.listen(PORT, r))

let failed = 0
const check = (name, ok, detail = '') => {
  if (!ok) failed++
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${detail !== '' ? ` — ${detail}` : ''}`)
}

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  args: ['--no-sandbox'],
})
const ctx = await browser.newContext({ viewport: { width: 1280, height: 820 } })
await ctx.grantPermissions(['clipboard-read', 'clipboard-write'])
const page = await ctx.newPage()
const errors = []
page.on('pageerror', (e) => errors.push(e.message))

const loads = []
await ctx.route(/^https:/, (route) => {
  const url = route.request().url()
  loads.push({ url, referer: route.request().headers().referer })
  // The unknown site tries the one thing a frame must not manage.
  const body = url.includes('stranger.example')
    ? `<body>stranger<script>try { top.location = 'https://taken.example/' } catch {}</script>`
    : `<body style="background:#246;color:#fff;font:20px sans-serif">stand-in player</body>`
  return route.fulfill({ contentType: 'text/html', body })
})
const count = (s) => loads.filter((l) => l.url.includes(s)).length
const doc = () => page.locator('.cm-content')
const frames = page.locator('.editor-pane .cm-frame iframe')
const paste = async (text) => {
  await page.evaluate((t) => navigator.clipboard.writeText(t), text)
  await page.keyboard.press('Control+v')
  await page.waitForTimeout(500)
}

const VIDEO =
  '<iframe width="560" height="315" src="https://www.youtube.com/embed/G1toYWm_vOA?si=x" title="YouTube video player" frameborder="0" allow="autoplay" allowfullscreen></iframe>'

try {
  await page.goto(URL_, { waitUntil: 'load' })
  await page.waitForSelector('.shell')
  await page.keyboard.press('Control+n')
  await page.waitForSelector('.cm-content[contenteditable="true"]')
  await doc().click()

  await paste(VIDEO)
  check('a pasted video is drawn straight away', (await frames.count()) === 1)
  check('its site is asked for once', count('youtube') === 1, count('youtube'))
  check('and told only the origin it is on', loads[0]?.referer === `http://localhost:${PORT}/`, loads[0]?.referer)
  const box = await frames.first().boundingBox()
  check('at the size it asks for', Math.round(box.width) === 560 && Math.round(box.height) === 315)

  await page.keyboard.type('Notes under the video')
  check('typing under it is typing in the note', (await doc().innerText()).includes('Notes under the video'))
  await page.keyboard.press('Control+Home')
  await page.waitForTimeout(200)
  await page.keyboard.press('Control+End')
  await page.waitForTimeout(500)
  const settled = count('youtube')
  await page.keyboard.type(' and more')
  await page.keyboard.press('Enter')
  await page.keyboard.type('another line')
  await page.waitForTimeout(400)
  check('typing does not restart it', count('youtube') === settled)

  await page.locator('.cm-frame-edit').click()
  await page.waitForTimeout(200)
  check('Edit brings the source back', (await doc().innerText()).includes('<iframe width="560"'))
  await page.keyboard.press('Control+End')
  await page.waitForTimeout(300)
  check('and leaving it draws the video again', (await frames.count()) === 1)

  await page.keyboard.press('Enter')
  await paste('<iframe src="https://stranger.example/page" width="100%" height="120"></iframe>')
  check('an unknown site is not contacted', count('stranger') === 0)
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'embeds.png') })
  await page.getByRole('button', { name: 'Load', exact: true }).click()
  await page.waitForTimeout(800)
  check('until Load is pressed', count('stranger') === 1)
  check('and it cannot navigate the app away', page.url().startsWith(URL_) && count('taken') === 0, page.url())

  // How far a video can be scrolled away before the editor drops it.
  await doc().focus()
  await page.keyboard.press('Control+End')
  await paste(Array.from({ length: 200 }, (_, i) => `Paragraph ${i}.\n`).join('\n'))
  const scroller = page.locator('.cm-scroller').first()
  const tall = await scroller.evaluate((el) => el.scrollHeight)
  check('there is a long note to scroll', tall > 4000, tall)
  await scroller.evaluate((el) => (el.scrollTop = 0))
  await page.waitForTimeout(500)
  const top = count('youtube')
  await scroller.evaluate((el) => (el.scrollTop = 600))
  await page.waitForTimeout(500)
  await scroller.evaluate((el) => (el.scrollTop = 0))
  await page.waitForTimeout(500)
  check('scrolling it just out of view and back does not restart it', count('youtube') === top)

  // The narrow layout goes back to the list; open the note from there.
  await page.setViewportSize({ width: 390, height: 800 })
  await page.waitForTimeout(600)
  await page.getByText('Untitled').first().click()
  await page.waitForTimeout(800)
  const narrow = await frames.first().boundingBox().catch(() => null)
  check(
    'on a phone it fits, in the same shape',
    !!narrow && narrow.width <= 390 && Math.abs(narrow.width / narrow.height - 560 / 315) < 0.03,
    JSON.stringify(narrow),
  )
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'embeds-phone.png') })
  await page.setViewportSize({ width: 1280, height: 820 })
  await page.waitForTimeout(400)

  // Printing: no frame is copied onto the page, and the address is.
  await page.evaluate(() => {
    window.print = () => {
      const s = document.querySelector('.print-sheet')
      window.__sheet = { frames: s.querySelectorAll('iframe').length, text: s.textContent }
      dispatchEvent(new Event('afterprint'))
    }
  })
  const atPrint = loads.length
  await page.keyboard.press('Control+k')
  // The palette clears its box as it opens.
  await page.waitForTimeout(500)
  await page.locator('.palette input').fill('>Print')
  await page.waitForTimeout(500)
  await page.keyboard.press('Enter')
  const sheet = await page
    .waitForFunction(() => window.__sheet, null, { timeout: 15000 })
    .then((h) => h.jsonValue())
  check(
    'a printed note has the address and no frame',
    sheet.frames === 0 && sheet.text.includes('youtube.com/watch?v=G1toYWm_vOA') && loads.length === atPrint,
  )

  // Allowing a site for good, and taking it back in Settings.
  await page.keyboard.press('Control+n')
  await page.waitForTimeout(500)
  await doc().click()
  await paste('<iframe src="https://second.example/a"></iframe>')
  await page.getByRole('button', { name: 'Always load second.example' }).click()
  await page.waitForTimeout(500)
  check('Always load loads it', count('second') === 1)
  await page.click('.pane-head .icon-btn[title^="Settings"]')
  await page.getByRole('tab', { name: 'Editor' }).click()
  const again = page.getByRole('button', { name: 'Ask again for second.example' })
  await again.scrollIntoViewIfNeeded()
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'embeds-settings.png') })
  await again.click()
  await page.waitForTimeout(300)
  check(
    'and Settings takes it back',
    (await page.locator('.cm-frame-buttons').count()) === 1 && (await frames.count()) === 0,
  )
  check('no page errors', errors.length === 0, errors.join(' | '))
} catch (e) {
  check('the run finished', false, e.message)
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'embeds-failure.png') }).catch(() => {})
} finally {
  await browser.close()
  server.close()
}
process.exit(failed ? 1 : 0)
