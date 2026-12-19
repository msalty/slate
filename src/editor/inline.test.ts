// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { renderInline } from './inline'

/** A table cell, rendered the way the table widget renders one. */
function cell(text: string): HTMLElement {
  const el = document.createElement('div')
  el.appendChild(renderInline(text, 'note.md'))
  return el
}

it('leaves a number alone and keeps a tag a tag', () => {
  const el = cell('#1 and invoice #21234234 for #q3')
  const tags = [...el.querySelectorAll('.cm-tag')].map((e) => (e as HTMLElement).dataset.tag)
  expect(tags).toEqual(['q3'])
  expect(el.textContent).toBe('#1 and invoice #21234234 for #q3')
})

it('sends a link to a heading to the heading, not the browser', () => {
  const el = cell('[the steps](#install-and-run)')
  expect(el.querySelector('a')).toBeNull()
  const link = el.querySelector('[data-wikilink]') as HTMLElement
  expect(link.textContent).toBe('the steps')
  expect(link.dataset.wikilink).toBe('')
  expect(link.dataset.anchor).toBe('install-and-run')
})
