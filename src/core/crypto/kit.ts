/**
 * The recovery kit: what Slate writes into `.backstage/encryption/` beside the
 * keyring, so that the notes can be read without Slate. See
 * docs/encryption.md §11.
 *
 * About 90KB of text, so it is imported only when a kit is written.
 */

import readme from './kit/README.md?raw'
import decryptPy from './kit/decrypt.py?raw'
import decryptHtml from './kit/decrypt.html?raw'
import argon2 from 'hash-wasm/dist/argon2.umd.min.js?raw'
import vectors from '../../../docs/encryption-vectors.json?raw'

/**
 * Bumped whenever any file of the kit changes. A device writes the kit only
 * over an older one, so two devices running different Slate versions never
 * take turns rewriting it.
 */
export const KIT_VERSION = 2

/** The version a README was written for: 0 for one without the marker. */
export function kitVersionOf(readmeText: string | undefined): number {
  const m = /^<!-- slate-recovery-kit (\d+) -->/.exec(readmeText ?? '')
  return m ? Number(m[1]) : 0
}

/** The kit's files, by their name under `.backstage/encryption/`. README.md last: it marks the kit complete. */
export function kitFiles(): Array<[string, string]> {
  // A function, not a string, so that no `$` in the WASM build is read as a replacement pattern.
  const html = decryptHtml.replace('<!--ARGON2-->', () => `<script>\n${argon2}\n</script>`)
  return [
    ['decrypt.html', html],
    ['decrypt.py', decryptPy],
    ['test-vectors.json', vectors],
    ['README.md', readme],
  ]
}
