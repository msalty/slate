# Slate's container image

One container that serves Slate itself and a WebDAV vault for each user, from
one origin, so Slate syncs with no CORS setup. Users are added on an admin page.
It speaks plain HTTP on port 8080 and belongs behind a reverse proxy that
handles HTTPS.

Slate does not need it. Any WebDAV server, Google Drive or a folder still
works. The design and the reasons for it are in
[`docs/hosting.md`](../docs/hosting.md).

## Running it

[`compose.yaml`](compose.yaml) is a complete example. Put the admin password
(at least 12 characters) in `admin-password.txt` beside it, and:

```bash
docker compose -f docker/compose.yaml up -d
```

Then open `https://<your address>/account/`, sign in as `admin`, and add a user.
The page shows their password once. They sign in at the same page, which shows
them how to put Slate on a phone or a computer. In Slate, opened from this
server, Settings → Sync asks for their name and password and nothing else.
Another WebDAV app needs the address too: `https://<your address>/dav/<name>/`.

To let people make their own accounts, choose that on the admin page under
**Server → New accounts**. It is off at first. Anyone who can open the sign-in
page can then make one and use space on your disk, so think twice on a server
that the internet can reach.

| Variable | Meaning |
| --- | --- |
| `SLATE_URL` | Recommended. The public HTTPS address, e.g. `https://notes.example.com`. Slate and the admin and account pages, opened at any other address, are sent there, so nobody installs Slate from an address it can't sync from. Devices already syncing through another address go on doing so. The proxy must pass the original `Host` header |
| `SLATE_URL_ENFORCE` | `off` shows `SLATE_URL` on the pages but sends nobody there |
| `ADMIN_PASSWORD_FILE` | A file, usually a Docker secret, holding the admin password |
| `ADMIN_PASSWORD` | The admin password itself, for hosts without secrets. With neither, the admin page is off |
| `SLATE_ACCOUNT_USER_LIST` | `off` keeps the other users' names off `/account/`, so inviting somebody means typing their name |
| `PUID`, `PGID` | Who the files belong to, default `1000`. Must match Slate Bridge's when it runs too |
| `SLATE_LOG_LEVEL` | Apache's `LogLevel`. Leave unset; `info` shows more while diagnosing, such as why a file answers 403, including paths |

| Volume | Holds |
| --- | --- |
| `/vault` | One folder per user, `.spaces/` for the files in shared folders, and `.deleted/` for what was removed |
| `/config` | `users.htpasswd`, the users' password hashes, the lists of vault folders and shared folders, the users' photos and details, and the AI profiles with their keys. Back it up with the vaults |

The container starts as root only long enough to hand those two folders to
`PUID`/`PGID`, then runs Apache as that user. It can also be started as that
user directly (`user: "1000:1000"` in compose) if the folders already belong to
it.

## Users

The admin pages open on a dashboard: what needs attention, the free space, the
largest vaults and the ones that changed last. Its sidebar leads to the rest.
Nothing there ever shows file names.

**Users** lists everyone, with a search (by name or vault folder), filters and
sorting. **New user** at its top adds one, with a generated password or one you
choose. Each user has a page with their storage, setup codes, vault folders and
shared folders, where you can also reset their password (again generated, or
typed) and remove them. It also holds their first name, last name and email
address, all optional, which they can fill in themselves at `/account/`. Slate
sends no email; the address is there for you. Removing a user
moves their vault to the archive.

**Archive** holds every user, vault folder and shared folder that was removed,
with its size. *Restore* puts one back as it was: a user gets a new password (their
photo and details are gone), and a shared folder goes to the members you tick. *Delete* erases one for good, once
you type its name; only a backup brings it back after that. The archive is
`/vault/.deleted/`, and nothing leaves it by itself.

Each user's page shows their server URL with a copy button. It can also hold
**vault folders**: named folders at the top of their vault, such as `Work` and
`Personal`, each synced by its own Slate vault. In Slate, enter the user's URL
as usual and the folder's name under "Vault folder on the server". A vault
synced with that field empty sees every vault folder as a folder inside it.
Removing a vault folder moves it to the archive
and keeps its address refused until it is added again, so a device still
syncing it stops with an error instead of reading it as empty.

To set up a phone, open "Set up a phone or another device" on the user's page
and scan the code for the vault you want with the phone's camera. Users have the
same codes for themselves at `/account/`, under *Set up a device*. Slate opens
with the server, the user and the vault folder filled in; type the password and
press **Connect and test**. The password is never in the code. Each code has a
copy button for its link too, to send to a computer.

The dashboard warns when the vault volume is nearly full, and **Server** shows
the image's version. "Open Slate" in the sidebar opens the app.

The same changes from a shell:

```bash
docker exec slate /opt/slate/slate-admin user list
```

```bash
docker exec slate /opt/slate/slate-admin user add alice
```

```bash
docker exec slate /opt/slate/slate-admin user reset alice
```

```bash
docker exec slate /opt/slate/slate-admin user remove alice
```

```bash
docker exec slate /opt/slate/slate-admin folder add alice Work
```

```bash
docker exec slate /opt/slate/slate-admin folder list
```

```bash
docker exec slate /opt/slate/slate-admin folder remove alice Work
```

```bash
docker exec slate /opt/slate/slate-admin version
```

```bash
docker exec slate /opt/slate/slate-admin shared list
```

```bash
docker exec slate /opt/slate/slate-admin shared add Family alice bob
```

```bash
docker exec slate /opt/slate/slate-admin shared member-add family carol
```

```bash
docker exec slate /opt/slate/slate-admin shared member-remove family carol
```

```bash
docker exec slate /opt/slate/slate-admin shared remove family
```

```bash
docker exec slate /opt/slate/slate-admin archive list
```

```bash
docker exec slate /opt/slate/slate-admin archive restore space.family-20260102-030405 alice bob
```

```bash
docker exec slate /opt/slate/slate-admin archive delete space.family-20260102-030405
```

The last one erases, and does not ask again.

Add `--password-stdin` to `add` or `reset` to give a password rather than
generate one. Every change takes effect at once, with no restart.

## Shared folders

A shared folder is one folder that appears inside several users' vaults, by
default at `Shared/<name>`. Everyone in it can read and write.

**In Slate,** under *Shared* in the sidebar (on a phone, *More → Shared*), each
user can make a shared folder, tick who to invite, accept or decline an
invitation, see who is in a folder and leave it. A folder starts empty: drag
notes in to share them. Slate puts it inside the vault it syncs, so there is no
path to type. This needs Slate opened from the container's own address.

**From the admin page,** under *Shared folders*: press **New share**, name it and
tick the members. It is in their vaults at the next sync. The first member owns it.
Each folder's page adds and removes members and changes the owner.

**From `/account/`,** each user signs in with the name and password of their
vault. There they can:

- see how much their vault and their shared folders take up;
- set up another device with a code to scan;
- make a shared folder, and invite others to it;
- accept an invitation, and choose where the folder goes in their vault;
- move it in their own vault, which changes nobody else's;
- leave it, or remove it for everyone if they own it;
- add a photo, which you and the people they share a folder with see beside their
  name. You can set or remove it on their page too;
- give their first name, last name and email address, all optional. The people
  they share a folder with see the name beside their user name, and only you and
  they see the address;
- change their own password, by giving the current one. Every device then needs
  the new one.

**With vault folders,** and when you don't use Slate's own *Shared*, a shared folder has to be inside the one your Slate syncs
(Settings → Sync, "Vault folder on the server"), or Slate doesn't see it. Choose
it at `/account/` when you create or accept. A folder shared from the admin page
starts outside them: open `/account/`, choose the vault and press **Move in my
vault**.

In Slate, *Leave shared folder…* in a shared folder's menu leaves it, and
*Rename…* renames it in your vault only.

When the last member leaves, or it is removed, its files move to the archive,
where the admin can restore them or delete them for good.

Tell your users:

- **Leave a shared folder in Slate or at `/account/`. Never delete it in Finder**
  or another WebDAV app: those delete the files inside one by one, for everyone.
- Deleting a note in it deletes it for everyone. Only the person who deleted it
  finds it in Deleted.
- Keep Slate up to date on every device. A version from before shared folders
  deletes them note by note too.
- Leaving doesn't put the notes in Deleted. Copy out what you want to keep.
- Someone who leaves or is removed keeps whatever their devices already hold.

The other limits are in [`docs/hosting.md`](../docs/hosting.md#limits).

## AI

Slate's optional AI features can be set up once, here, for everyone. **AI** on the
admin page holds the profiles: a provider (Ollama, LM Studio, OpenAI, Gemini or
anything OpenAI-compatible), its key and its models. Make one the default, or
choose one on a user's page. Slate then offers it on their devices, and uses it
once they accept.

- **Through this server** (the usual choice): the key stays here, and requests pass
  through the container. An Ollama on your network then works from any phone, with
  nothing to open up. Use its LAN address, such as `http://192.168.1.20:11434`;
  Ollama has to listen on more than localhost (`OLLAMA_HOST=0.0.0.0`).
- **Directly**: each device is given the address and key, and talks to the provider
  itself. Anyone given such a profile can read its key.

Keys are kept as plain text in `/config/ai-profiles.json`. Use one made for this,
with a spending limit at the provider. [docs/ai-profiles.md](../docs/ai-profiles.md)
has the rest.

## Behind a reverse proxy

The proxy must:

- **Serve HTTPS.** Slate's service worker (offline use, installing) and its
  encryption need it. Plain `http://` works only on `localhost`.
- **Pass the `Host` header through unchanged.** Caddy, Traefik and Nginx Proxy
  Manager do. Plain nginx needs `proxy_set_header Host $host;`.
- **Allow large uploads.** nginx refuses bodies over 1 MB by default:
  `client_max_body_size 0;` lifts that.
- **Wait for AI,** if requests go through this server: a local model can take
  minutes to start answering, and nginx gives up after one.
  `proxy_read_timeout 330s;` lifts that.
- **Cache nothing.** Pass every method (PROPFIND, MKCOL, MOVE and the rest)
  through.

### Nginx Proxy Manager

For the proxy host:

- **Details:** scheme `http`, the container's host and port (8390 in the
  example). Websockets support is not needed.
- **SSL:** a Let's Encrypt certificate, Force SSL on.
- **Advanced:** `client_max_body_size 0;`
- **Cache Assets:** off.
- **Custom location `/admin`:** the same forward host and port, and in its
  advanced settings (the gear icon) lines that allow only your LAN, adjusted
  to its addresses:

  ```nginx
  allow 192.168.0.0/16;
  deny all;
  ```

  The admin password still applies; this keeps the page that can add users
  off the internet. Leave `/account/` open: people reach it from wherever they
  sync.

## Umbrel

Run it as an app with Umbrel's own sign-in turned off: Slate and Finder send
WebDAV's Basic auth and cannot do Umbrel's sign-in. Put Nginx Proxy Manager in
front for HTTPS, as above, and connect every device through that address,
including on your LAN. Umbrel's own `http://umbrel.local:<port>` address has no
HTTPS, so Slate there gets no offline use and no encryption.

## Building and testing

From the repository root:

```bash
docker build -f docker/Dockerfile -t slate:test .
```

```bash
docker/test/integration.sh slate:test
```

The build runs `slate-admin`'s unit tests. The integration script starts real
containers and runs the checks from `docs/hosting.md`: access between users,
conditional writes, headers, the admin page and the logs. The image ships the
`dist/` that is committed; it never builds the app.
