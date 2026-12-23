# AI profiles on the container

AI set up once, on the server, for the people who sync with it. The container is
the only host that has this. Everywhere else, and for anyone who would rather,
AI is set up on each device in Settings → AI, as it always was.

Setting up a phone:

1. Scan the sync code, type the password and press **Connect and test**.
2. Slate says *This server offers AI* and names it. Press **Use it**.

There is no second code to scan. A key in a code would leak through screenshots
and browser history; a connected device can ask the server itself.

## Through the server, or directly

Each profile says how devices connect.

| | Through this server | Directly |
| --- | --- | --- |
| Who has the key | the server only | every device given the profile |
| Taking access away | choose *None* for the user | change the key at the provider |
| Changing the model or key | in force at once | on a device when it next asks the server |
| Server unreachable | no AI until it is back | AI still works |
| Who sees what is sent | the provider, and it passes through the server | the provider |
| Ollama or LM Studio on the LAN | works wherever Slate does | needs HTTPS, CORS set up, and a device that can reach it |

Through the server is the choice to start from. A direct profile can leave its key
out: people then enter their own, and the server supplies the rest.

Switching a profile from direct to relayed doesn't take back a key that devices
already had.

## What the admin does

**AI** in the sidebar of `/admin/` lists the profiles. Each has a name, a provider,
an address, a key, a text model, a vision model and a context budget.

- **The key** is never shown again, on any page. Leaving the field empty keeps it,
  unless the address is now a different server: a key is not sent to one it was
  not entered for.
- **Test** asks the provider for its models, from the server.
- **Default** offers a profile to everyone who has nothing else chosen. On a user's
  page it can be another profile, or *None*. With no default, that is none.
- **Removing** a profile leaves whoever had it by name with none, not the default.

For a relay the address is as seen from the container, where `localhost` is the
container itself, so the page refuses that.

## What a user sees

- **The offer**, after *Connect and test* and in Settings → AI, says where what they
  send will go. Nothing is used until they press **Use it**, and AI they set up
  themselves is never replaced without it.
- **This server** is then the provider in Settings → AI. It follows what the admin
  changes: Slate asks when it starts, when it connects and when that tab is opened.
  Offline, it keeps the last answer.
- **Choosing another provider**, or the admin taking the profile away, removes a
  direct profile's key from the device's settings.
- **Send decrypted content to AI** is switched off by *Use it*, and again whenever
  the profile starts sending somewhere else. With a relay, decrypted text passes
  through a server that otherwise holds only encrypted notes.

## How it works

**State** is `/config/ai-profiles.json`, mode 0600, changed under the same lock as
the other admin changes. The keys in it are plain text, because the server has to
use them, so they are in every backup of `/config`. Use a key made for this server
alone, with a spending limit at the provider. There are no limits per user.

**The offer** is an action like those for shared folders, `POST /account/api/ai`.
A relayed one has neither key nor address:

```json
{"ok":true,"ai":{"name":"Home Ollama","mode":"relay","provider":"ollama",
 "path":"/account/ai/openai","textModel":"llama3.1","visionModel":"llama3.2-vision",
 "contextTokens":16000}}
```

A direct one has `baseUrl` and `apiKey` in place of `path`. With nothing to offer,
`ai` is null.

**The relay** is `slate-admin`, at `/account/ai/openai/chat/completions` and
`/account/ai/gemini/models/<model>:generateContent` or `:streamGenerateContent`.
Apache signs the user in as for their vault and runs it over CGI, one process for
as long as a request takes, streaming what it writes.

It is not Apache's own proxy, which was the first design. This way the key is in no
config file, a change needs no reload, and the request itself can be looked at:

- **Only what Slate sends goes on**: those calls, those fields. Whatever else a key
  can do at its provider is out of reach.
- **The model is always the profile's**, picked by whether there is a picture in
  the request. The one the device names is ignored, so nobody can choose a dearer
  one, and a change is in force at once.
- **Nothing about the user goes on**: not their name, password, address or cookies.
- **The provider's certificate is checked** against the image's own list, and
  redirects are not followed.
- **A 401 or 403 from the provider becomes a 502.** To Slate a 401 means a wrong
  password for the vault, and a provider's message can quote part of the key.
- **The answer is never something a browser would run**, since it comes from
  Slate's own origin.
- **The header and origin checks** are those of the other actions, so another site
  cannot spend the key through somebody's browser.

A provider may take five minutes to start answering (`relayPatience`, and
`CGIDScriptTimeout` in `slate.conf`). A reverse proxy in front may give up sooner:
Nginx does after 60 seconds, unless `proxy_read_timeout` says otherwise.

**In Slate**, `src/app/serverai.ts` asks, and `resolveServerAi` in `src/core/llm.ts`
turns the answer into ordinary provider settings, so no AI feature knows the
difference. The vault's password is sent to a relay only when the vault's server is
the one Slate was opened from.

## Checks

Automated in `docker/test/ai.sh` (run by `integration.sh`), `ai_test.go` and
`src/app/serverai.test.ts`:

- [x] Without a sign-in the relay answers 401; without a profile, from another
      site or without the header, 403, and nothing reaches the provider.
- [x] An answer arrives piece by piece, and a 6 MB picture gets through.
- [x] The provider gets the server's key and the profile's model, and nothing about
      the user.
- [x] HTTPS works, and a certificate nobody vouches for is refused before anything
      is sent.
- [x] The key is in no log, no config file, no page, and no relayed offer.

By hand, in a browser against the real container, with a stand-in provider:

- [x] The offer, relayed text and pictures, a change to a direct profile, and *None*,
      after which the device's settings hold no key.
- [ ] A real OpenAI, Gemini and Ollama, relayed and direct.
- [ ] Behind Nginx Proxy Manager, streamed.
