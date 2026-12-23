/**
 * Reads a file the way its kind is read, and asks the model what to call it.
 * What is asked, and what is made of the answer, is in `core/suggestname.ts`.
 *
 * Nothing is renamed here: the name goes to a dialog, where it can be edited.
 */

import { askAboutImage, streamText } from '../adapters/llm'
import { toWireImage } from '../core/images'
import { isConfigured, LlmError } from '../core/llm'
import { pdfAsset, pdfLibrary } from '../core/pdfjs'
import { settings } from '../core/settings'
import {
  cleanName,
  imageNamePrompt,
  nameExcerpt,
  nameSource,
  textNameSystem,
  textNameUser,
} from '../core/suggestname'
import { formatBytes } from '../core/util'
import { getRaw } from '../core/vault'

export interface NameSuggestion {
  /** Undefined when the model could not tell what the file is. */
  name?: string
  /** What was sent, for the line that says so. */
  sent: string
}

/** Whether to offer it: a kind of file that can be read, and a model that can. */
export function canSuggestName(path: string): boolean {
  const from = nameSource(path)
  return !!from && isConfigured(settings.value.ai, from === 'image' ? 'vision' : 'text')
}

/** A PDF with fewer characters than this on its first pages is a scan. */
const SCAN_BELOW = 20
const PDF_PAGES = 3

export async function suggestName(path: string, signal?: AbortSignal): Promise<NameSuggestion> {
  const f = getRaw(path)
  const from = nameSource(path)
  if (!from) throw new LlmError('This kind of file can’t be read, so there is nothing to name it after.')
  if (!f || (f.blob === undefined && f.text === undefined))
    throw new LlmError('That file has not been downloaded to this device yet. Sync, then try again.')
  const blob = f.blob ?? new Blob([f.text!])

  if (from === 'image') return fromImage(path, blob, 'one image')
  if (from === 'text') return fromText(path, f.text ?? (await blob.text()), signal)

  const { text, page } = await readPdf(blob)
  signal?.throwIfAborted()
  return page ? fromImage(path, page, 'a picture of its first page') : fromText(path, text, signal)
}

async function fromImage(path: string, blob: Blob, what: string): Promise<NameSuggestion> {
  const image = await toWireImage(blob)
  const raw = await askAboutImage(settings.value.ai, image, imageNamePrompt(path))
  return {
    name: cleanName(raw, path),
    sent: `${what}, ${image.width}×${image.height}, ${formatBytes(image.bytes)}, and the file’s name`,
  }
}

async function fromText(path: string, whole: string, signal?: AbortSignal): Promise<NameSuggestion> {
  const text = nameExcerpt(whole)
  if (!text) throw new LlmError('This file is empty, so there is nothing to name it after.')
  const raw = await streamText(settings.value.ai, textNameSystem(), textNameUser(path, text), { signal })
  return {
    name: cleanName(raw, path),
    sent: `the first ${text.length.toLocaleString()} characters of its text, and the file’s name`,
  }
}

/** The text of a PDF's first pages, or a picture of the first if it has none. */
async function readPdf(blob: Blob): Promise<{ text: string; page?: Blob }> {
  const lib = await pdfLibrary()
  const task = lib.getDocument({ data: new Uint8Array(await blob.arrayBuffer()), wasmUrl: pdfAsset() })
  try {
    const doc = await task.promise.catch(() => {
      throw new LlmError('This PDF could not be opened. It may be damaged, or need a password.')
    })
    let text = ''
    for (let n = 1; n <= Math.min(PDF_PAGES, doc.numPages); n++) {
      const { items } = await (await doc.getPage(n)).getTextContent()
      for (const i of items) if ('str' in i) text += i.str + (i.hasEOL ? '\n' : ' ')
      text += '\n'
    }
    if (text.replace(/\s/g, '').length >= SCAN_BELOW) return { text }

    if (!isConfigured(settings.value.ai, 'vision'))
      throw new LlmError(
        'This PDF has no text in it, so it is probably a scan. Reading one takes a vision model: set one in Settings → AI.',
      )
    const first = await doc.getPage(1)
    const unit = first.getViewport({ scale: 1 })
    const viewport = first.getViewport({ scale: 1568 / Math.max(unit.width, unit.height) })
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(viewport.width))
    canvas.height = Math.max(1, Math.round(viewport.height))
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new LlmError('This page could not be drawn.')
    await first.render({ canvas, canvasContext: ctx, viewport }).promise
    const page = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/png'))
    if (!page) throw new LlmError('This page could not be drawn.')
    return { text, page }
  } finally {
    void task.destroy()
  }
}
