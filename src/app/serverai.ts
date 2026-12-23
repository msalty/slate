/**
 * AI that the Slate server offers, so that nobody has to type it in: see
 * docs/ai-profiles.md. Only Slate's own container has any of this. On another
 * host nothing is asked and nothing is offered.
 *
 * `activeAi` is what every AI feature uses in place of the settings themselves:
 * the same thing, unless the provider is "This server".
 */

import { computed, signal } from '@preact/signals'
import { basicAuth } from '../adapters/webdav'
import { readServerAi, resolveServerAi, type AiSettings, type ServerAi } from '../core/llm'
import { settings, updateAi } from '../core/settings'
import { sharing } from '../core/shared'
import { currentAdapter } from '../core/sync'

/**
 * The origin and sign-in of the server this vault syncs with, when Slate was
 * opened from that same server. The password goes nowhere else.
 */
function ownServer(): { origin: string; auth: string; container: boolean } | undefined {
  const { backend, webdav } = settings.value
  if (backend !== 'webdav' || !webdav.url) return undefined
  try {
    const at = new URL(webdav.url, location.href)
    if (at.origin !== location.origin) return undefined
    return {
      origin: at.origin,
      auth: basicAuth(webdav.username, webdav.password),
      container: /^\/dav\/[^/]+/.test(at.pathname),
    }
  } catch {
    return undefined
  }
}

export const activeAi = computed<AiSettings>(() => resolveServerAi(settings.value.ai, ownServer()))

/** What the server offers this user, as of the last time it was asked. */
export const serverOffer = signal<ServerAi | undefined>(undefined)

/** Whoever would read what is sent, which consent to send decrypted text was given for. */
const reader = (o: ServerAi | undefined) => o && JSON.stringify([o.mode, o.provider, o.path, o.baseUrl])

/**
 * Ask the server what it offers. With "This server" in use, what it says now is
 * what is used from now on, including nothing. A server that cannot be reached
 * has said nothing, so then everything stays as it was.
 */
export async function askServerAi(): Promise<void> {
  const server = ownServer()
  const adapter = currentAdapter()
  if (!server?.container || !adapter?.act || !navigator.onLine) {
    if (!server) serverOffer.value = undefined
    return
  }
  let offer: ServerAi | undefined
  try {
    const answer = await adapter.act(`${sharing.peek().actions || '/account/api/'}ai`, {})
    if (!('ai' in answer)) return
    offer = readServerAi(answer.ai)
  } catch {
    return
  }
  // Another vault or another user by now: this was not about them.
  if (ownServer()?.auth !== server.auth) return
  serverOffer.value = offer
  const { ai } = settings.peek()
  if (ai.provider !== 'server' || JSON.stringify(ai.server) === JSON.stringify(offer)) return
  const moved = reader(ai.server) !== reader(offer)
  updateAi({ server: offer, ...(moved ? { serverKey: '', sendDecrypted: false } : {}) })
}

/** Use what the server offers in place of whatever is set up here. */
export function useServerAi(offer: ServerAi): void {
  updateAi({ provider: 'server', server: offer, serverKey: '', sendDecrypted: false })
}
