/**
 * Running a summary: the vault, the plan and the model, joined up.
 *
 * The pure half — what to send, in how many passes, and what the resulting note
 * looks like — is `core/summary.ts`. This is the part that reads files, makes
 * requests in order and reports progress, so it is the part that cannot be
 * tested by calling it.
 */

import { activeAi } from './serverai'
import { streamText } from '../adapters/llm'
import { LlmError, modelFor, providerLabel, unfence } from '../core/llm'
import {
  batchUser,
  combineSystem,
  combineUser,
  planSummary,
  sourceFor,
  summaryNote,
  summarySystem,
  type Plan,
  type SummarySource,
} from '../core/summary'
import { settings } from '../core/settings'
import { createNote, linkNameFor, noteId, notePath } from '../core/vault'
import { aiText, frontMatterText } from '../core/aitext'
import { sealText } from '../core/sealed'
import { settleCitations } from '../core/ask'
import type { NoteIndexEntry } from '../core/types'

export interface SummaryPlan extends Plan {
  /** Some of it is decrypted text, so the summary is saved encrypted. */
  decrypted: boolean
  /** Encrypted notes sent as their properties alone, and why (docs/encryption.md §7). */
  withheld: { locked: number; notAllowed: number }
}

/** Read the notes and work out what it would take, without sending anything. */
export function planFor(entries: NoteIndexEntry[]): SummaryPlan {
  const sources: SummarySource[] = []
  let decrypted = false
  const withheld = { locked: 0, notAllowed: 0 }
  for (const e of entries) {
    const read = aiText(e.path)
    if (read === undefined) continue
    if (read.kind === 'decrypted') decrypted = true
    let source = sourceFor(e, read.text, linkNameFor(e.path))
    if (read.kind === 'withheld') {
      if (read.why === 'locked') withheld.locked++
      else withheld.notAllowed++
      const body = frontMatterText(read.text)
      source = { ...source, body, tokens: body ? source.tokens + body.length / 4 : source.tokens }
    }
    sources.push({ ...source, id: noteId(e.path) })
  }
  return { ...planSummary(sources, activeAi.value.contextTokens), decrypted, withheld }
}

export interface RunOptions {
  /** Called as each pass starts, so the dialog can say where it is. */
  onProgress?: (done: number, total: number) => void
  /** Text as it streams, for the pass currently running. */
  onChunk?: (text: string) => void
  signal?: AbortSignal
}

/**
 * Summarise, in as many passes as the plan called for.
 *
 * Sequential rather than parallel. Three requests at once would be quicker
 * against a hosted provider and would put a local model into swap; more to the
 * point, a failure halfway through a parallel run leaves you unable to say
 * which parts were covered, and this is a feature whose whole claim is that it
 * covered everything.
 */
export async function runSummary(
  what: string,
  plan: Plan,
  opts: RunOptions = {},
): Promise<string> {
  const ai = activeAi.value
  const total = plan.batches.length + (plan.batches.length > 1 ? 1 : 0)
  const partials: string[] = []

  for (const [i, batch] of plan.batches.entries()) {
    opts.onProgress?.(i, total)
    const text = await streamText(ai, summarySystem(what), batchUser(batch), {
      // Only the last pass is worth watching arrive; the intermediate ones are
      // not what anybody is going to read.
      onChunk: total === 1 ? opts.onChunk : undefined,
      signal: opts.signal,
    })
    partials.push(unfence(text))
  }

  /*
   * Cited by the names they were sent under, which may since mean other notes —
   * see `settleCitations`.
   */
  const sent = new Map(plan.batches.flat().map((s) => [s.cite.toLowerCase(), s]))
  const nameFor = (s: SummarySource) => {
    const at = s.id === undefined ? undefined : notePath(s.id)
    return at && linkNameFor(at)
  }
  if (partials.length === 1) return settleCitations(partials[0], sent, nameFor)

  opts.onProgress?.(total - 1, total)
  const combined = await streamText(
    ai,
    combineSystem(what, partials.length),
    combineUser(partials),
    { onChunk: opts.onChunk, signal: opts.signal },
  )
  return settleCitations(unfence(combined), sent, nameFor)
}

/** Write the summary into a new note and answer with its path. */
export async function writeSummaryNote(
  what: string,
  body: string,
  noteCount: number,
  /** Made from decrypted text, so stored encrypted (docs/encryption.md §7). */
  encrypt = false,
): Promise<string> {
  const ai = activeAi.value
  if (!body.trim()) throw new LlmError('The model returned an empty summary, so no note was made.')
  const note = summaryNote({
    what,
    body,
    model: modelFor(ai, 'text'),
    provider: providerLabel(ai) ?? ai.provider,
    noteCount,
  })
  return createNote(settings.value.generatedFolder, note.title, encrypt ? await sealText(note.text) : note.text)
}
