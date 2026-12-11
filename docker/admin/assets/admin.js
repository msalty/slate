// The admin page's copy buttons. Without this script the values are still on
// the page, selectable with one click; the buttons only appear when it runs.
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
