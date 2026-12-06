/**
 * Browser check for encryption (docs/encryption.md).
 *
 * Drives the built app in headless Chromium through what only a real browser
 * shows: the setup dialog and its recovery key, a whole note and a selection
 * encrypted and read back, search and properties while locked, version
 * history, a rename that offers to unlock, a popped-out note sharing the
 * unlock, a key rotation, and removing encryption. Each check looks at what is
 * on screen and, where it matters, at what is stored in IndexedDB: an
 * encrypted body must never be stored readable.
 *
 * Separate from smoke.mjs, which is one long session that ends on a phone
 * layout. This one starts from an empty vault and takes about a minute.
 *
 * Run with:  node scripts/encryption-smoke.mjs   (after npm run build)
 */

import { chromium } from 'playwright'
import { createServer } from 'node:http'
import { readFile, mkdir } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'

const DIST = resolve('dist')
const SHOTS = resolve('screenshots')
const PORT = 4179
// Served from a subdirectory, as smoke.mjs is, so the build stays relocatable.
const BASE = '/slate/'
const URL_ = `http://localhost:${PORT}${BASE}`

const MIME = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.wasm': 'application/wasm',
  '.map': 'application/json',
}

const server = createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, URL_).pathname)
  if (!path.startsWith(BASE)) return res.writeHead(404).end()
  const rel = path.slice(BASE.length)
  const file = join(DIST, rel === '' ? 'index.html' : rel)
  try {
    const body = await readFile(file)
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream' })
    res.end(body)
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/html' }).end('<html>404</html>')
  }
})

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

const PW = 'a fine long password here'
const PW2 = 'another long password now'

await mkdir(SHOTS, { recursive: true })
await new Promise((r) => server.listen(PORT, r))
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  args: ['--no-sandbox'],
})
const ctx = await browser.newContext({ viewport: { width: 1280, height: 820 } })
const page = await ctx.newPage()

const consoleErrors = []
const watch = (p, label) => {
  p.on('console', (m) => m.type() === 'error' && consoleErrors.push(`${label}: ${m.text()}`))
  p.on('pageerror', (e) => consoleErrors.push(`${label} pageerror: ${e.message}`))
}
watch(page, 'main')

/* ---- helpers ---------------------------------------------------------- */

const wait = (ms) => page.waitForTimeout(ms)
const toast = async () => (await page.locator('.toast').allInnerTexts()).join(' | ')
const editorText = (p = page) => p.locator('.cm-content').first().innerText()

/** A file's record in IndexedDB, without its blob: exactly what syncs. */
const record = (path) =>
  page.evaluate(
    (path) =>
      new Promise((done) => {
        indexedDB.databases().then((list) => {
          const name = list.map((d) => d.name).find((n) => n && n.startsWith('slate'))
          const req = indexedDB.open(name)
          req.onsuccess = () => {
            const get = req.result.transaction('files').objectStore('files').get(path)
            get.onsuccess = () => done(get.result ? { ...get.result, blob: undefined } : undefined)
          }
        })
      }),
    path,
  )
/** A note's stored text. */
const stored = async (path) => (await record(path))?.text

const keyIds = (t) => [...(t ?? '').matchAll(/slate-enc:\d+:(?:note|inline):([0-9a-f]{8}):/g)].map((m) => m[1])

/** The values in the properties panel, keys and values in order. */
const properties = () =>
  page
    .locator('.properties')
    .first()
    .evaluate((p) => [...p.querySelectorAll('input, textarea')].map((e) => e.value).filter(Boolean))
    .catch(() => null)

const palette = async (q) => {
  await page.keyboard.press('Control+k')
  await page.waitForSelector('.palette input')
  await wait(200)
  await page.locator('.palette input').fill(q)
  await wait(450)
  return (await page.locator('.palette-row').allInnerTexts()).map((t) => t.replace(/\s+/g, ' '))
}
const closePalette = async () => {
  await page.keyboard.press('Escape')
  await wait(200)
}

const newNote = async (title, body) => {
  await page.click('[title^="New note"]')
  await wait(400)
  await page.locator('.editor-title-input').fill(title)
  await page.locator('.editor-title-input').press('Enter')
  await wait(400)
  await page.locator('.cm-content').click()
  await page.keyboard.type(body, { delay: 3 })
  await wait(900)
}
/** Open a note by its title in the list, exactly: "Taxes" must not find a note that mentions it. */
const open = async (title) => {
  const exact = new RegExp(`^\\s*${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`)
  await page.locator('.note-row').filter({ has: page.locator('.note-row-title', { hasText: exact }) }).first().click()
  await wait(700)
}

const encryptThisNote = async () => {
  await palette('>encrypt this')
  await page.locator('.palette-row', { hasText: 'Encrypt this note' }).click()
  await page.waitForSelector('.enc-dialog h2:has-text("Encrypt note")')
  await page.locator('.enc-dialog button', { hasText: /^Encrypt$/ }).click()
  await page.waitForSelector('.enc-dialog', { state: 'detached' })
  await wait(700)
}

const isLocked = async (p = page) =>
  /^Locked/.test((await p.locator('.vault-lock').first().getAttribute('title')) ?? '')
const lock = async () => {
  if (!(await isLocked())) await page.locator('.sidebar .vault-lock').click()
  await wait(700)
}
/** Answer an unlock dialog that is open, or about to be. */
const answerUnlock = async (p, pw) => {
  await p.waitForSelector('.enc-dialog')
  await p.locator('.enc-dialog input[type=password]').fill(pw)
  await p.locator('.enc-dialog button', { hasText: 'Unlock' }).click()
  await p.waitForSelector('.enc-dialog', { state: 'detached' })
  await p.waitForTimeout(900)
}
const unlock = async (pw) => {
  await page.locator('.sidebar .vault-lock').click()
  await answerUnlock(page, pw)
}

/** The recovery key step: typed back, and the dialog closed. */
const saveRecoveryKey = async () => {
  await page.waitForSelector('.enc-key', { timeout: 20000 })
  const key = (await page.locator('.enc-key').innerText()).trim()
  await page.locator('.enc-recovery-input').fill(key.slice(-4))
  await page.locator('.enc-dialog button', { hasText: 'I’ve saved it' }).click()
  await page.waitForSelector('.enc-dialog', { state: 'detached' })
  return key
}

const openSettingsTab = async (tab) => {
  await page.locator('.sidebar [title^="Settings"]').first().click()
  await wait(400)
  await page.locator('[role=tab]', { hasText: tab }).first().click()
  await wait(300)
}
const closeSettings = async () => {
  await page.keyboard.press('Escape')
  await wait(300)
}

/* ---- the run ---------------------------------------------------------- */

try {
  await page.goto(URL_)
  await page.waitForSelector('.sidebar')
  await wait(800)

  /* ---- setup ---------------------------------------------------------- */
  await openSettingsTab('Encryption')
  await page.locator('button', { hasText: 'Set up encryption' }).click()
  await page.waitForSelector('.enc-dialog')
  const cont = page.locator('.enc-dialog button', { hasText: 'Continue' })
  const look = (b) => b.evaluate((el) => ({ disabled: el.disabled, opacity: getComputedStyle(el).opacity }))
  const idle = await look(cont)
  check('Continue is disabled, and looks it, until the passwords match', idle.disabled && Number(idle.opacity) < 1, JSON.stringify(idle))
  await page.locator('.enc-dialog input[type=password]').nth(0).fill(PW)
  await page.locator('.enc-dialog input[type=password]').nth(1).fill(PW)
  check('…and enabled once they do', !(await look(cont)).disabled)
  await cont.click()
  await page.waitForSelector('.enc-key', { timeout: 20000 })
  await wait(300)

  const ys = await page.locator('.enc-dialog').evaluate((d) =>
    ['.dialog-head', '.dialog-body', '.dialog-foot'].map((s) => d.querySelector(s).getBoundingClientRect().top),
  )
  check('the recovery key step draws head, body, then buttons', ys[0] < ys[1] && ys[1] < ys[2], ys.map(Math.round).join(' < '))

  const saved = page.locator('.enc-dialog button', { hasText: 'I’ve saved it' })
  await saved.click()
  await wait(700)
  check(
    '“I’ve saved it” pressed early says what it needs and focuses the field',
    /last four characters/i.test(await page.locator('.enc-dialog [role=alert]').innerText().catch(() => '')) &&
      (await page.evaluate(() => document.activeElement?.classList.contains('enc-recovery-input'))),
  )
  await page.keyboard.type('ZZZZ')
  await saved.click()
  await wait(300)
  check(
    'a wrong last group is refused, and says so',
    /isn’t the last group/.test(await page.locator('.enc-dialog [role=alert]').innerText().catch(() => '')),
  )
  const recoveryKey = await saveRecoveryKey()
  await wait(500)
  check('setup ends unlocked', /set up, and the vault is unlocked/.test(await toast()), await toast())
  check('the recovery key looks like 14 groups of 4', /^([0-9A-Z]{4}-){13}[0-9A-Z]{4}$/.test(recoveryKey))

  const keyring = await stored('backstage/encryption/keyring.json')
  check(
    'the keyring is written to backstage, with a password and a recovery wrap',
    !!keyring && /"type":\s*"password"/.test(keyring) && /"type":\s*"recovery"/.test(keyring),
  )
  // The README is a note; the page and the script are attachments.
  const kit = await Promise.all(['README.md', 'decrypt.html', 'decrypt.py'].map((f) => record(`backstage/encryption/${f}`)))
  check(
    'the recovery kit is written beside it',
    kit.every((r) => (r?.size ?? 0) > 200),
    kit.map((r, i) => `${['README.md', 'decrypt.html', 'decrypt.py'][i]} ${r?.size ?? 'missing'}`).join(', '),
  )
  check('the recovery key itself is stored nowhere in the keyring', !keyring.includes(recoveryKey))
  await closeSettings()

  /* ---- a whole note --------------------------------------------------- */
  await newNote('Groceries', '---\ntags: [food]\nstore: Market\n---\nApples and pears\n')
  await newNote('Taxes', '---\ntags: [finance]\nkeywords: [1099]\n---\nOwed 1200 this year.\n')
  await encryptThisNote()
  const taxes = await stored('Taxes.md')
  check(
    'an encrypted note is stored with its front matter plain and its body as one token',
    /^---\ntags: \[finance\]\nkeywords: \[1099\]\n---\n```slate-encrypted\nslate-enc:1:note:[0-9a-f]{8}:\S+\n```/.test(taxes),
    JSON.stringify(taxes?.slice(0, 90)),
  )
  check('…and its body is nowhere in what is stored', !/Owed|1200/.test(taxes))
  check('while unlocked it reads and edits as plain text', /Owed 1200 this year/.test(await editorText()))
  check('a padlock by the title says it is saved encrypted', (await page.locator('.note-enc').count()) === 1)

  await page.locator('.cm-content').click()
  await page.keyboard.press('Control+End')
  await page.keyboard.type('Paid half.', { delay: 3 })
  await wait(1500)
  const edited = await stored('Taxes.md')
  check('an edit is saved encrypted', !/Paid half/.test(edited) && keyIds(edited).length === 1 && edited !== taxes)

  await newNote('Index', 'See [[Taxes]] for the numbers.\n')
  await encryptThisNote()

  const unlockedHits = await palette('owed')
  await closePalette()
  check('unlocked, search finds words in an encrypted body', unlockedHits.some((t) => /Taxes/.test(t)), unlockedHits.join(' | '))

  /* ---- locked --------------------------------------------------------- */
  await open('Taxes')
  await lock()
  check('locking replaces the open note with its locked panel', (await page.locator('.sealed-card').count()) === 1)
  check('…and shows its properties', JSON.stringify(await properties()) === JSON.stringify(['tags', 'finance', 'keywords', '1099']), JSON.stringify(await properties()))

  const lockedBody = await palette('owed')
  await closePalette()
  const lockedFront = await palette('1099')
  await closePalette()
  check('locked, search no longer finds the body', !lockedBody.some((t) => /Taxes/.test(t)), lockedBody.join(' | ') || 'nothing')
  check('…but still finds the front matter', lockedFront.some((t) => /Taxes/.test(t)), lockedFront.join(' | '))

  // The properties panel once showed the note just left (fixed in cc84906).
  await open('Groceries')
  await open('Taxes')
  check(
    'locked, going back to an encrypted note shows its own properties, not the last note’s',
    JSON.stringify(await properties()) === JSON.stringify(['tags', 'finance', 'keywords', '1099']),
    JSON.stringify(await properties()),
  )

  await page.locator('[title="Version history"]').first().click()
  await wait(700)
  check(
    'locked, version history says the version is encrypted and offers to unlock',
    /This version is encrypted/.test(await page.locator('.dialog').last().innerText()),
  )
  check('…and Restore is off', await page.locator('button', { hasText: 'Restore this version' }).isDisabled())
  await page.keyboard.press('Escape')
  await wait(300)

  await page.locator('.sealed-card button', { hasText: 'Unlock' }).click()
  await answerUnlock(page, PW)
  check('unlocking from the locked panel opens the note again', /Owed 1200 this year\.\s*Paid half/.test(await editorText()))

  await page.locator('[title="Version history"]').first().click()
  await wait(700)
  const versions = (await page.locator('.version-row').allInnerTexts()).map((t) => t.replace(/\s+/g, ' '))
  check('unlocked, history marks encrypted versions', versions.some((t) => /Encrypted/.test(t)), versions.join(' | '))
  check('…and shows them decrypted', /Owed 1200/.test(await page.locator('.dialog pre').first().innerText().catch(() => '')))
  await page.keyboard.press('Escape')
  await wait(300)

  /* ---- a selection ---------------------------------------------------- */
  await newNote('Router', 'The wifi password is hunter2-orchid')
  for (let i = 0; i < 'hunter2-orchid'.length; i++) await page.keyboard.press('Shift+ArrowLeft')
  // The palette once kept the command list it built while typing, with nothing selected.
  const offered = await palette('>encrypt')
  check('with text selected, the palette offers Encrypt selection', offered.some((t) => /Encrypt selection/.test(t)), offered.join(' | '))
  await page.locator('.palette-row', { hasText: 'Encrypt selection' }).click()
  await page.waitForSelector('.cm-secret', { timeout: 10000 })
  await wait(1200)
  const router = await stored('Router.md')
  check(
    'an encrypted selection is stored as a token in a code span',
    /The wifi password is `slate-enc:1:inline:[0-9a-f]{8}:\S+`/.test(router) && !/hunter2/.test(router),
    JSON.stringify(router),
  )
  check('…and shown as a chip', (await page.locator('.cm-secret').count()) === 1)
  await page.locator('.cm-secret').click()
  await wait(300)
  await page.locator('.menu-item', { hasText: 'Reveal' }).first().click()
  await wait(300)
  check('Reveal shows what it says', /hunter2-orchid/.test(await editorText()))

  const secretHits = await palette('orchid')
  await closePalette()
  check(
    'unlocked, search finds a secret but never shows it in the snippet',
    secretHits.some((t) => /Router/.test(t)) && !secretHits.some((t) => /hunter2/.test(t)),
    secretHits.join(' | '),
  )

  await lock()
  await open('Router')
  const lockedChip = await page.locator('.cm-secret').first().innerText()
  const lockedSecretHits = await palette('orchid')
  await closePalette()
  check('locked, the secret is a chip saying “Encrypted”', /Encrypted/.test(lockedChip), lockedChip)
  check('…and search can’t find it', !lockedSecretHits.some((t) => /Router/.test(t)), lockedSecretHits.join(' | ') || 'nothing')

  /* ---- renaming while locked ------------------------------------------ */
  await open('Taxes')
  await page.locator('.editor-title-input').fill('Taxes 2026')
  await page.locator('.editor-title-input').press('Enter')
  await page.waitForSelector('.dialog h2:has-text("Unlock first?")', { timeout: 5000 })
  check('renaming while locked asks to unlock first', true)
  await page.locator('.dialog button', { hasText: 'Unlock and rename' }).click()
  await answerUnlock(page, PW)
  await wait(500)
  await open('Index')
  check(
    'Unlock and rename updates links inside encrypted notes',
    /See Taxes 2026 for the numbers/.test(await editorText()),
    JSON.stringify(await editorText()),
  )
  check('…and the stored note stays encrypted', !/Taxes 2026/.test(await stored('Index.md')))
  // The editor's last save under the old name used to bring it back, a second copy.
  check('the renamed note leaves nothing behind under its old name', (await record('Taxes.md'))?.deleted === true)

  /* ---- a popped-out note, and a key rotation -------------------------- */
  await open('Taxes 2026')
  const [pop] = await Promise.all([
    ctx.waitForEvent('page'),
    page.locator('[title^="Focus mode"]').click({ modifiers: ['Shift'] }),
  ])
  watch(pop, 'pop-out')
  await pop.waitForSelector('.cm-content', { timeout: 15000 })
  await pop.waitForTimeout(800)
  check('a popped-out encrypted note opens unlocked', /Owed 1200/.test(await editorText(pop)))

  const before = keyIds(await stored('Taxes 2026.md'))[0]
  await page.bringToFront()
  await openSettingsTab('Encryption')
  await page.locator('button', { hasText: 'Change vault key' }).click()
  await page.waitForSelector('.enc-dialog')
  await page.locator('.enc-dialog input[type=password]').nth(0).fill(PW)
  await page.locator('.enc-dialog input[type=password]').nth(1).fill(PW2)
  await page.locator('.enc-dialog input[type=password]').nth(2).fill(PW2)
  await page.locator('.enc-dialog button', { hasText: 'Continue' }).click()
  await saveRecoveryKey()
  await wait(2000)
  check('changing the vault key re-encrypts every note', /Re-encrypted 3 notes/.test(await toast()), await toast())
  const ids = (await Promise.all(['Taxes 2026.md', 'Index.md', 'Router.md'].map(stored))).flatMap(keyIds)
  check('…all under the new key', ids.length === 3 && ids.every((k) => k === ids[0] && k !== before), ids.join(', '))
  check('…and nothing is left under an older one', (await page.locator('.callout', { hasText: 'older key' }).count()) === 0)
  await closeSettings()
  check(
    'the pop-out takes the new key and stays open',
    /Owed 1200/.test(await editorText(pop)) && (await pop.locator('.sealed-card').count()) === 0,
  )

  await lock()
  await pop.waitForTimeout(500)
  check('locking one window locks the pop-out too', (await pop.locator('.sealed-card').count()) === 1)
  await pop.locator('.sealed-card button', { hasText: 'Unlock' }).click()
  await answerUnlock(pop, PW2)
  check('unlocking in the pop-out, with the new password, unlocks the main window', !(await isLocked()))
  await page.bringToFront()
  await page.locator('button', { hasText: 'Bring it back' }).click().catch(() => {})
  await pop.close().catch(() => {})
  await wait(800)

  /* ---- removing encryption -------------------------------------------- */
  await open('Taxes 2026')
  await page.locator('.note-enc').click()
  await wait(300)
  await page.locator('.menu-item', { hasText: 'Remove encryption' }).first().click()
  await page.locator('.dialog button', { hasText: 'Remove encryption' }).click()
  await wait(1200)
  const plain = await stored('Taxes 2026.md')
  check('Remove encryption stores the note as plain text again', /Owed 1200 this year\.\s*Paid half/.test(plain) && !/slate-enc/.test(plain))

  /* ---- console -------------------------------------------------------- */
  const realErrors = consoleErrors.filter((e) => !/favicon|manifest|Failed to load resource.*404/i.test(e))
  check('no uncaught console errors', realErrors.length === 0, realErrors.slice(0, 3).join(' | '))
} catch (e) {
  check('encryption run completed', false, e.message.split('\n')[0])
  await page.screenshot({ path: join(SHOTS, 'encryption-failure.png') }).catch(() => {})
} finally {
  await browser.close()
  server.close()
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
process.exit(failed.length ? 1 : 0)
