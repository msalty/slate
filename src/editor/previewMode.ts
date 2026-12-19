/**
 * Which of the two rendering modes the preview extensions are running in.
 *
 * Its own module so that the small helpers which need to know — where the page
 * starts under hidden frontmatter, say (see vars.ts) — can ask without
 * importing the whole live-preview renderer, which imports them back.
 */

import { Facet } from '@codemirror/state'

export type PreviewMode = 'live' | 'rich'

export const previewMode = Facet.define<PreviewMode, PreviewMode>({
  combine: (values) => values[0] ?? 'live',
})
