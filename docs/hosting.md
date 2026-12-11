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
  entrypoint.sh    PUID/PGID, hashes the WebDAV password from its secret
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
| `/dav/` | `/vault` over WebDAV, `prefix /dav` | Basic auth, the only credential in this container |

Basic auth needs a bcrypt hash, so `entrypoint.sh` reads the password from its
Docker secret and hashes it with `caddy hash-password` at start. The plain
password never sits in the Caddyfile or the image.

**TLS.** A public `SLATE_DOMAIN` gets a certificate automatically. A LAN-only
install uses `tls internal`, and the README explains trusting Caddy's local CA
on each device, since the PWA needs HTTPS.

**Volumes.** `/vault` (the vault, shared with the bridge when it runs) and
`/data` (Caddy's certificates and state).

**Environment.**

| Variable | Meaning |
| --- | --- |
| `SLATE_DOMAIN` | The host name to serve and get a certificate for |
| `WEBDAV_USER` | The WebDAV user name |
| `WEBDAV_PASSWORD_FILE` | Path of the Docker secret holding the password |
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
- [ ] The image runs as non-root and is multi-arch (amd64, arm64).
- [ ] No personal data, host paths or secrets in the image or its layers.

## Releases

A release tag builds and publishes `ghcr.io/<owner>/slate:<version>` and
`:latest` from the same commit, so the image always matches the tagged app.

## Open questions for the owner

1. Publish the image from this repository? (Recommended; Slate Bridge's server
   plan, decision 3.)
2. Which branch this belongs on. It is drafted on `docs/hosting-plan`, cut
   from `claude/fervent-cannon-09hiz7`, because that is where the calendar
   spec still lives; it could wait for that branch to merge to `main`.
