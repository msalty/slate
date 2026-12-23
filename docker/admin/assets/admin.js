// The portals work without this script: it adds copy buttons, a Show button on
// passwords, and searching as you type.
'use strict'

async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch (_) {
      // fall through: some browsers refuse without a recent gesture
    }
  }
  // Plain HTTP has no Clipboard API; the old way still works there.
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.opacity = '0'
  document.body.appendChild(area)
  area.select()
  let ok = false
  try {
    ok = document.execCommand('copy')
  } catch (_) {
    ok = false
  }
  area.remove()
  return ok
}

for (const button of document.querySelectorAll('button[data-copy]')) {
  const label = button.querySelector('span')
  const idle = label ? label.textContent : ''
  let timer = 0
  button.hidden = false
  button.addEventListener('click', async () => {
    const ok = await copyText(button.dataset.copy)
    clearTimeout(timer)
    button.classList.toggle('copied', ok)
    if (label) label.textContent = ok ? 'Copied' : 'Select and copy'
    timer = setTimeout(() => {
      button.classList.remove('copied')
      if (label) label.textContent = idle
    }, 1600)
  })
}

// Show or hide what is typed in a password field, so a password chosen for
// someone else can be checked before it is set.
for (const button of document.querySelectorAll('button[data-reveal]')) {
  const input = button.parentElement.querySelector('input')
  const label = button.querySelector('span')
  button.hidden = false
  button.setAttribute('aria-label', 'Show password')
  button.addEventListener('click', () => {
    const show = input.type === 'password'
    input.type = show ? 'text' : 'password'
    label.textContent = show ? 'Hide' : 'Show'
    button.setAttribute('aria-label', show ? 'Hide password' : 'Show password')
    input.focus()
  })
}

// Search a list as somebody types. The server puts every row on the page and
// hides those that don't match, so there is nothing to fetch.
for (const form of document.querySelectorAll('form[data-filter]')) {
  const box = form.querySelector('input[type=search]')
  const list = document.querySelector('[data-rows]')
  const none = document.querySelector('[data-none]')
  form.querySelector('[data-apply]').hidden = true
  const search = () => {
    const words = box.value.toLowerCase().split(/\s+/).filter(Boolean)
    let shown = 0
    for (const row of list.children) {
      const text = row.dataset.search.toLowerCase()
      row.hidden = !words.every((w) => text.includes(w))
      if (!row.hidden) shown++
    }
    list.hidden = shown === 0
    none.hidden = shown > 0
  }
  box.addEventListener('input', () => {
    search()
    // In the address too, so opening a row and coming back keeps the search.
    const url = new URL(location.href)
    if (box.value) url.searchParams.set('q', box.value)
    else url.searchParams.delete('q')
    history.replaceState(null, '', url)
  })
  for (const select of form.querySelectorAll('select')) select.addEventListener('change', () => form.submit())
}

// Pick a photo, crop its middle to a square and send it. Drawing it again also
// leaves out where it was taken. The server does all of this too, so a picture
// this browser cannot draw is sent as it is, for the server to judge.
for (const form of document.querySelectorAll('form[data-photo]')) {
  const file = form.querySelector('input[type=file]')
  const pick = form.querySelector('[data-pick]')
  file.hidden = true
  form.querySelector('button:not([type])').hidden = true
  pick.hidden = false
  pick.addEventListener('click', () => file.click())
  file.addEventListener('change', async () => {
    if (!file.files.length) return
    pick.disabled = true
    pick.textContent = 'Uploading…'
    try {
      const picture = await createImageBitmap(file.files[0])
      const crop = Math.min(picture.width, picture.height)
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = Math.min(crop, 512)
      const draw = canvas.getContext('2d')
      draw.fillStyle = '#fff'
      draw.fillRect(0, 0, canvas.width, canvas.height)
      draw.imageSmoothingQuality = 'high'
      draw.drawImage(picture, (picture.width - crop) / 2, (picture.height - crop) / 2, crop, crop, 0, 0, canvas.width, canvas.height)
      const blob = await new Promise((done) => canvas.toBlob(done, 'image/jpeg', 0.9))
      const list = new DataTransfer()
      list.items.add(new File([blob], 'photo.jpg', { type: 'image/jpeg' }))
      file.files = list.files
    } catch {
      // Not a picture, or not one this browser knows.
    }
    form.submit()
  })
}

// Choosing a provider fills in its address, unless one was typed.
for (const select of document.querySelectorAll('select[data-ai-provider]')) {
  const url = select.form.elements.url
  const known = [...select.options].map((o) => o.dataset.url).filter(Boolean)
  select.addEventListener('change', () => {
    if (!url.value || known.includes(url.value)) url.value = select.selectedOptions[0].dataset.url
  })
}

// An invitation's link has its place on the page after the #, which a form
// would lose on the way through the sign-in page.
for (const form of document.querySelectorAll('form[data-keep-hash]')) {
  if (/^#[\w-]+$/.test(location.hash)) form.action += location.hash
}

// The welcome page says so when a device has synced, rather than leaving
// somebody to wonder. It gives up after a while, and while nobody is looking.
for (const card of document.querySelectorAll('[data-devices]')) {
  const seen = new Map(card.dataset.devices.split(' ').filter(Boolean).map((d) => d.split(':')))
  const until = Date.now() + 30 * 60 * 1000
  const look = async () => {
    if (Date.now() > until) return
    if (!document.hidden) {
      try {
        const res = await fetch('/account/devices.json', { cache: 'no-store' })
        if (res.status === 401) return
        const { devices } = await res.json()
        const fresh = devices.find((d) => !seen.has(d.id) || Number(seen.get(d.id)) < d.seen)
        if (fresh) {
          card.classList.add('done')
          document.querySelector('[data-later]').textContent = 'Done'
          const link = document.createElement('a')
          link.href = '/account/device'
          link.textContent = 'see your devices'
          card.querySelector('[data-waiting]').replaceChildren(`${fresh.name} is syncing. You can add another below, or `, link, '.')
          for (const d of devices) seen.set(d.id, String(d.seen))
        }
      } catch {
        // Offline for a moment: the next look will tell.
      }
    }
    setTimeout(look, 4000)
  }
  setTimeout(look, 2000)
}
