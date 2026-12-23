/** What a model's reply becomes before it is offered as a file's name. */

import { describe, expect, it } from 'vitest'
import { cleanName, NAME_MAX, NAME_TEXT_CHARS, nameExcerpt, nameSource } from './suggestname'

const png = (raw: string) => cleanName(raw, 'attachments/IMG_0421.PNG')

describe('a suggested name', () => {
  it('keeps the file’s own extension, as it was written', () => {
    expect(png('Acme invoice 4821')).toBe('Acme invoice 4821.PNG')
    expect(png('Acme invoice 4821.png')).toBe('Acme invoice 4821.PNG')
    expect(png('Acme invoice 4821.jpg')).toBe('Acme invoice 4821.PNG')
    expect(cleanName('Release notes v2.5', 'a.pdf')).toBe('Release notes v2.5.pdf')
    expect(cleanName('Licence', 'LICENSE')).toBe('Licence')
  })

  it('takes off what a model wraps it in', () => {
    for (const raw of ['"Lisbon tram"', '```\nLisbon tram\n```', '**Lisbon tram**', 'File name: Lisbon tram', '\n\nLisbon tram\n\nThis is because…'])
      expect(png(raw)).toBe('Lisbon tram.PNG')
  })

  it('is one safe segment, and safe inside a link', () => {
    expect(png('../../etc/passwd')).not.toContain('/')
    expect(png('.hidden')).toBe('hidden.PNG')
    expect(png('Notes [[draft]] #2 | final')).toBe('Notes draft 2 final.PNG')
  })

  it('is cut at a word when it runs on', () => {
    const out = png('word '.repeat(60))!
    expect(out.length).toBeLessThanOrEqual(NAME_MAX + 4)
    expect(out).toMatch(/word\.PNG$/)
  })

  it('is nothing when the model had nothing', () => {
    for (const raw of ['(no name)', 'No name.', '', '   ', '---', '""']) expect(png(raw)).toBeUndefined()
  })
})

describe('what is read', () => {
  it('knows which files can be', () => {
    expect(['a.webp', 'a.pdf', 'a.csv', 'a.svg', 'a.zip', 'a.docx', 'a.mp4'].map(nameSource)).toEqual([
      'image', 'pdf', 'text', 'text', undefined, undefined, undefined,
    ])
  })

  it('sends only the beginning of a long text', () => {
    expect(nameExcerpt('x'.repeat(99_999))).toHaveLength(NAME_TEXT_CHARS)
    expect(nameExcerpt('a\r\n\r\n\r\n\r\nb   c')).toBe('a\n\nb c')
  })
})
