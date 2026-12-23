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
