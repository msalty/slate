import { serverOffer, useServerAi } from '../app/serverai'
import { PRESETS, type ServerAi } from '../core/llm'
import { settings } from '../core/settings'
import { notify } from './state'

/** Where what is sent goes, in a sentence. */
export function whereItGoes(o: ServerAi): string {
  const who = o.provider === 'custom' ? 'the AI service' : PRESETS[o.provider].label
  return o.mode === 'relay'
    ? `What you send to it passes through this server on its way to ${who}.`
    : `What you send to it goes straight from this device to ${who}.`
}

/** The server offers AI. Shown until it is used, or `onDismiss`. */
export function AiOffer({ onDismiss }: { onDismiss?: () => void }) {
  const offer = serverOffer.value
  const { provider } = settings.value.ai
  if (!offer || provider === 'server') return null
  return (
    <div class="callout" data-id="ai-offer">
      <strong>This server offers AI: {offer.name}.</strong> {whereItGoes(offer)} Nothing is sent until
      you ask for something.
      {provider !== 'none' && ' It replaces the AI set up on this device.'}
      <div class="enc-actions">
        <button
          class="btn btn-primary"
          onClick={() => {
            useServerAi(offer)
            notify(`Using ${offer.name}.`)
          }}
        >
          Use it
        </button>{' '}
        {onDismiss && (
          <button class="btn" onClick={onDismiss}>
            Not now
          </button>
        )}
      </div>
    </div>
  )
}
