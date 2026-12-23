# AI profiles on the container

**Status: a design. Nothing here is built.** It covers setting AI up once, on the
server, for everyone who syncs with it.

## The goal

Today each device needs a provider, an address, a key and one or two model names
typed into Settings → AI. With this, setting up a phone is:

1. Scan the sync code and type the password, as now.
2. Slate says *This server offers AI* and names it. Press **Use it**.

There is no second code to scan. Once a device is connected it can ask the server
itself, over the sign-in it already has.

## The main choice: relay requests, don't hand out the key

The server could send each device the key, or keep it and pass requests on. This
design **relays**:

| | Hand out the key | Relay |
| --- | --- | --- |
| Who has the key | every device, readable by its user | the server only |
| Taking access away | change the key at the provider | untick the user |
| Changing the key or model | every device has to fetch it again | nothing to do on devices |
| Ollama or LM Studio on the LAN | blocked from an HTTPS page, and needs CORS set up | works: it is the same origin |
| Server unreachable | AI still works | no AI until it is back |
| Who sees what is sent | the provider | the provider, and it passes through the server |
| Load | none | one Apache worker for each request while it runs |

Apache can do it with modules the image already has. A trial against the current
image, with a stand-in for the provider, showed:

- no sign-in, and a user who is not on the list, are refused with 401;
- the provider receives the server's key, and never the user's name or password;
- a streamed reply arrives piece by piece, not all at the end.

The trial used plain HTTP to the provider. Checking the provider's certificate
over HTTPS has still to be tried.

## What the admin sees

A new **AI** entry in the sidebar.

- **The list** shows each profile's name, provider, models, and how many people
  use it. One can be marked **Default**.
- **A profile** has a name ("Home Ollama"), a provider from the same list as in
  the app, an address, a key, a text model, a vision model, and the context
  budget. **Test** asks the provider for its models.
- **The key** is written and never shown again: the page says only that one is
  set, with *Replace* and *Remove*.
- **Who has it** is on each user's page: *Default*, a named profile, or *None*.
  Everyone starts on *Default*, and while no profile is the default, that means
  none.

An address is as seen from the container. `localhost` there is the container
itself, so the page refuses it and suggests the machine's LAN address.

## What a user sees

- After **Connect and test** works, one card: *This server offers AI: Home
  Ollama. What you send to it passes through this server.* with **Use it** and
  **Not now**.
- On a device already set up, the same card is in Settings → AI, and nothing pops up.
- In Settings → AI, **This server** becomes one of the providers. It has no address
  or key to fill in, and shows the models it uses.
- AI settings somebody typed in themselves are never replaced without being asked.
- `/account/` names the profile the user has.

Nothing turns on by itself. A device with AI off sends nothing until **Use it** is
pressed, and each feature is still started by hand.

**Encrypted notes.** *Send decrypted content to AI* stays off, and per device. It
matters more here: with a relay, decrypted text passes through the server, which
otherwise only ever holds encrypted notes. So choosing **This server** turns the
switch off, and its text says that the server could read what is sent.

## How it works

**State** is `/config/ai-profiles.json`, mode 0600, changed under the same lock as
the other admin changes: the profiles, which is the default, and the users who
have something other than the default. The key is there as plain text, because the
server has to use it. It is therefore in any backup of `/config`, which the page
says. A key made for this server alone, with a spending limit at the provider, is
the advice beside the field.

**Apache.** `slate-admin` writes a block for each profile in use, tests the config
and reloads, as it does for users:

```apache
<LocationMatch "^/ai/home/(chat/completions|models)$">
    AuthType Basic
    AuthUserFile "/config/users.htpasswd"
    Require user alice bob
    ProxyPassMatch "http://192.168.1.20:11434/v1/$1" flushpackets=on timeout=300
    RequestHeader set Authorization "Bearer …"
    RequestHeader unset Cookie
    ProxyAddHeaders Off
</LocationMatch>
```

This is a sketch: the trial used `<Location>` and a prefix, not this pattern.

- **Only the calls Slate makes** are passed on. A key can often do more, such as
  read files or usage, and none of that is reachable. Gemini has its own paths and
  its key goes in `x-goog-api-key`.
- **Only the admin sets an address.** A user can't point the relay at something
  else on the network.
- **The provider's certificate is checked**, against the image's own list.
- **The generated config holds the key**, so it is mode 0600, and a config error is
  logged without the line it is in.
- **A 401 from the provider** means a bad key, not a wrong password. It is changed
  to a 502, so Slate doesn't tell somebody to retype theirs.
- **Values are checked** before they go into the config, as names are now: an
  address is parsed and written out again, and a key with a quote, a backslash, a
  space or a control character is refused.

**Slate** asks with a new action, `POST /account/api/ai`, beside the ones for
shared folders. The answer has no key and no provider address:

```json
{"ok":true,"ai":{"name":"Home Ollama","protocol":"openai","path":"/ai/home",
 "textModel":"llama3.1","visionModel":"llama3.2-vision","contextTokens":16000}}
```

It asks after connecting, when Settings → AI opens, and when the app starts with
**This server** chosen, so a change by the admin arrives by itself. The last answer
is kept on the device. Requests go to `path`, signed in as for sync, and only ever
to the address Slate was opened from. On any other host the action doesn't exist,
and nothing is offered.

## Order of work

1. **Server:** profiles, the admin pages, the relay, and checks in
   `docker/test/integration.sh` with a stand-in provider, HTTPS included.
2. **App:** the action, the *This server* provider, and the card.
3. **Afterwards, if wanted:** requests per user on the admin page, and a daily limit.
   Until then the limit is the one set at the provider.

`CLAUDE.md` says work in `docker/` never needs a change in `src/`. That holds: step
1 is harmless alone, and Slate without a container is unchanged by step 2.

## To decide

1. **Relay, or hand out the key?** Relay, for the reasons above. The cost is that AI
   needs the server to be reachable, as sync does.
2. **Does a default reach everyone at once?** Yes: marking a profile as default
   offers it to every user, who still has to press **Use it**. The alternative is
   ticking each person, which is safer with a paid key and many users.
3. **Are limits per user needed from the start?** No. A small server among people
   who know each other can rely on the provider's own limit.
