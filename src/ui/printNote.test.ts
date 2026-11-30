/** The title a printed note is given, when it has not given itself one. */

import { describe, expect, it } from 'vitest'
import { withTitle } from './printNote'

describe('withTitle', () => {
  it('heads a note that opens with a paragraph', () => {
    expect(withTitle('First thought.\n', 'Plan')).toBe('# Plan\n\nFirst thought.\n')
  })

  it('leaves a note that names itself alone', () => {
    expect(withTitle('# Pricing\n\nBody\n', 'Plan')).toBe('# Pricing\n\nBody\n')
    expect(withTitle('\n\n## Section\n', 'Plan')).toBe('\n\n## Section\n')
  })

  /* Properties have to stay first, or rich text stops hiding them. */
  it('puts the title after the properties, not before them', () => {
    expect(withTitle('---\nstatus: draft\n---\nBody\n', 'Plan')).toBe(
      '---\nstatus: draft\n---\n# Plan\n\nBody\n',
    )
    expect(withTitle('---\nstatus: draft\n---\n# Own\n', 'Plan')).toBe('---\nstatus: draft\n---\n# Own\n')
  })

  it('is not fooled by a hashtag', () => {
    expect(withTitle('#idea for later\n', 'Plan')).toBe('# Plan\n\n#idea for later\n')
  })

  it('titles an empty note', () => {
    expect(withTitle('', 'Plan')).toBe('# Plan\n\n')
  })
})
