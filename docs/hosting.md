# Hosting Slate in a container: plan

A plan for a `slate` Docker image: Slate's built app and a WebDAV endpoint for
the vault, served from one HTTPS origin by Caddy. It is the "bulletproof
shortcut" from the README's WebDAV section, packaged so it can be run with one
`docker compose up`.

**Status:** drafted, not started. Nothing here changes how Slate itself is
built or developed.

## Why

- **No CORS.** The app at `/` and WebDAV at `/dav/` share an origin, so none of
  the CORS setup in the README's WebDAV section applies.
- **One certificate.** Caddy gets HTTPS automatically, which the service
  worker and PWA install need.
- **A home for helper output.** Slate Bridge's Linux container
  (`slate-bridge-server`, planned in msalty/slate-bridge-mac
  `docs/SERVER-PLAN.md`) writes calendars and contacts into the same vault
  volume that this image serves. The two run side by side in one
  `compose.yaml`, but this image knows nothing about the bridge and is useful
  without it.

## Scope and rules

Everything lives in its own folder:

```
docker/
  Dockerfile       custom Caddy build (xcaddy + the WebDAV module) + the app
  Caddyfile        routes, auth, TLS
  entrypoint.sh    PUID/PGID, hashes the WebDAV password(s) from their secret
  compose.yaml     example: slate alone, and slate + slate-bridge
.github/workflows/docker.yml   builds and publishes the image on release tags
```

1. `docker/` never requires a change in `src/`. If Slate ever needs something
   new from its server, the change goes in the `Caddyfile`, with a note here.
2. The image ships `dist/` as tracked in the repo, the same build every other
   host gets. It does not run its own `npm run build`.
3. Slate keeps working on every other host (any WebDAV server, Google Drive, a
   folder). The container is one way to host it, never a requirement.
4. Splitting it out later means moving `docker/` and its workflow to a new
   repository (`git filter-repo --path docker/` keeps the history) and having
   it fetch `dist/` from a tagged release.

## Design

**Caddy** built with xcaddy and `github.com/mholt/caddy-webdav`. Routes:

| Path | Serves | Auth |
| --- | --- | --- |
| `/` | `dist/`, static, as on any host | None: the app holds no data until it connects |
| `/dav/` | `/vault` over WebDAV, `prefix /dav` (or `/vault/<name>` per user, below) | Basic auth, the only credential in this container |

Basic auth needs a bcrypt hash, so `entrypoint.sh` reads the password from its
Docker secret and hashes it with `caddy hash-password` at start. The plain
password never sits in the Caddyfile or the image.

**Per-user vaults (optional).** By default the container has one user and one
vault, as above. Given a users file instead, it serves one vault per user from
the same `/dav/` URL: each person signs in with their own name and password
and sees only their own folder.

- `WEBDAV_USERS_FILE` names a Docker secret with one `name:password` per line.
  When it is set, `WEBDAV_USER` and `WEBDAV_PASSWORD_FILE` are ignored.
- `entrypoint.sh` hashes every password into the `basic_auth` block and creates
  `/vault/<name>/` for any user who has none, owned by `PUID`/`PGID`.
- `entrypoint.sh` also writes one `webdav` handler per user, matched on the
  signed-in name (`expression {http.auth.user.id} == "<name>"`) with the fixed
  root `/vault/<name>`. Paths are resolved inside that root, so another user's
  folder has no URL at all. A request that matches no handler gets 403.
- Why not a single handler with `root /vault/{http.auth.user.id}`? The module
  does expand placeholders in `root` per request, but it keeps one in-memory
  lock table per handler, keyed by path: Alice's `LOCK` on `/Notes/a.md` would
  block Bob's `/Notes/a.md`. Slate never locks, but Finder and Explorer do. One
  handler per user gives each their own lock table, and a root that is a
  literal path rather than one built from a request.
- User names must match `[a-z0-9][a-z0-9_-]*`, checked at start: a name is a
  folder name, so nothing like `..` or `/` may reach the root. A bad name stops
  the container rather than being skipped.
- Users are separated by Caddy, not by the filesystem: every vault is owned by
  the same `PUID`/`PGID`. That is enough for a household or a small team that
  trusts whoever runs the server, which is who this is for. It is not a
  hosting service: no sign-up, quotas or password changes without a restart.
- Slate needs nothing new. Everyone enters the same
  `https://<SLATE_DOMAIN>/dav/` with their own name and password, and their
  vault is an ordinary one-person vault, synced across their own devices as
  today.
- Slate Bridge writes one person's calendars and contacts. With per-user vaults
  it must be pointed at that person's folder (`/vault/<name>`) rather than at
  the volume; one bridge per person who wants it. That is the bridge's plan to
  carry; this image stays unaware of it.
- A shared vault for several people is not what this is. Two people can sign
  in as one user and Slate's merge keeps both sets of edits, but there is no
  per-person authorship or permission, and the README treats a shared vault's
  content as untrusted.

**TLS.** A public `SLATE_DOMAIN` gets a certificate automatically. A LAN-only
install uses `tls internal`, and the README explains trusting Caddy's local CA
on each device, since the PWA needs HTTPS.

**Volumes.** `/vault` (the vault, shared with the bridge when it runs; with
per-user vaults, one folder per user) and `/data` (Caddy's certificates and
state).

**Environment.**

| Variable | Meaning |
| --- | --- |
| `SLATE_DOMAIN` | The host name to serve and get a certificate for |
| `WEBDAV_USER` | The WebDAV user name |
| `WEBDAV_PASSWORD_FILE` | Path of the Docker secret holding the password |
| `WEBDAV_USERS_FILE` | Optional. Path of a Docker secret of `name:password` lines; turns on per-user vaults and replaces the two above |
| `PUID`, `PGID` | Who files are written as; must match the bridge's when both run |
| `SLATE_TLS` | `auto` (default) or `internal` for LAN-only installs |

In Slate's Settings → Sync: WebDAV, URL `https://<SLATE_DOMAIN>/dav/`, and the
user and password above.

## Checks

- [ ] Slate loads from `/`, installs as a PWA, and works offline.
- [ ] "Connect and test" succeeds against `/dav/` with no CORS configuration.
- [ ] Writes use `If-Match`, and a stale write is refused (412).
- [ ] A file replaced on disk (as the bridge does, by atomic rename) gets a new
      ETag, and Slate picks it up on its next sync.
- [ ] Files written over WebDAV are owned by `PUID`/`PGID`.
- [ ] The service worker never answers a `/dav/` request from its cache.
- [ ] `/dav/` without credentials gets 401; `/` needs none.
- [ ] Per-user vaults: each user's listing of `/dav/` shows only their own
      folder's contents, and no path (`..`, encoded `%2e%2e`, absolute) reaches
      another user's files or `/vault` itself.
- [ ] Per-user vaults: a user added to the users file gets an empty, correctly
      owned folder on restart; an invalid name stops the container with a
      message naming it.
- [ ] Per-user vaults: a `LOCK` taken by one user does not block another
      user's file of the same path.
- [ ] The image runs as non-root and is multi-arch (amd64, arm64).
- [ ] No personal data, host paths or secrets in the image or its layers.

## Releases

A release tag builds and publishes `ghcr.io/<owner>/slate:<version>` and
`:latest` from the same commit, so the image always matches the tagged app.

## Open questions for the owner

1. Publish the image from this repository? (Recommended; Slate Bridge's server
   plan, decision 3.)
2. Per-user vaults: build them in the first version, or ship single-user first
   and add the users file once the rest is proven? Nothing in the single-user
   design has to change to add them later.
