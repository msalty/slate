# Hosting Slate in a container: plan

A plan for a `slate` Docker image: Slate's built app and a WebDAV endpoint for
each user's vault, served from one origin by Apache httpd. It speaks plain HTTP
and sits behind the reverse proxy that already handles HTTPS. It is the
"bulletproof shortcut" from the README's WebDAV section, packaged so it can be
run with one `docker compose up`.

**Status:** drafted, not started. Nothing here changes how Slate itself is
built or developed.

**Decided:**

- Apache httpd with `mod_dav`, not Caddy (see *Why Apache*).
- Plain HTTP only. HTTPS is the reverse proxy's job.
- Per-user vaults in the first version, one URL per user.
- The image is published from this repository.

## Why

- **No CORS.** The app at `/` and WebDAV at `/dav/` share an origin, so none of
  the CORS setup in the README's WebDAV section applies.
- **Conditional writes that hold.** Every write and delete Slate makes is
  conditional, and this server enforces those conditions (see *Why Apache*).
- **A home for helper output.** Slate Bridge's Linux container
  (`slate-bridge-server`, planned in msalty/slate-bridge-mac
  `docs/SERVER-PLAN.md`) writes calendars and contacts into a user's vault
  folder, which this image serves. The two run side by side in one
  `compose.yaml`, but this image knows nothing about the bridge and is useful
  without it.

## Why Apache

An earlier draft used Caddy with `github.com/mholt/caddy-webdav`. That module
hands every request to `golang.org/x/net/webdav`, whose PUT and DELETE
handlers ignore `If-Match` and `If-None-Match` (`handlePut` carries a TODO to
support them). Slate depends on both (`src/adapters/webdav.ts`):

- `If-Match` on PUT: a stale write gets a 412, which sends it to the merge.
  Without it, one device's write replaces another device's edit unseen.
- `If-None-Match: *` on PUT: creating a file that another device has just
  created gets a 412 instead of replacing it.
- `If-Match` on DELETE: passing on one device's delete cannot destroy an edit
  that another device made after the listing.

That module also writes a PUT body straight into the existing file, so a reader
can see half a file and a failed upload leaves a cut-off note.

Apache's `mod_dav` checks all three on PUT and DELETE (`dav_validate_request`,
including the `*` forms). `mod_dav_fs` writes each PUT to a `.davfs.tmp…` file
and renames it into place, and leaves those temporary files out of listings.
Writing our own conditional layer in front of the Go module was the other
option. It was rejected because sync's correctness rests on these checks, and
they are better taken from a server that has enforced them for decades.

Size is not a cost. Compressed, `httpd:2.4-alpine` is about 21 MB and
`caddy:2-alpine` about 24 MB. The official image already includes `mod_dav`,
`mod_dav_fs`, `mod_auth_basic` and `htpasswd`.

**One quirk, harmless.** When a file changed less than a second ago, Apache
gives it a weak ETag (`W/"…"`), and a weak ETag never satisfies `If-Match`. Two
writes to one note within the same second can therefore get a 412 that isn't a
real conflict. Slate treats it as a conflict: it reads the file back and merges.
Both sides are identical, so the merge is clean and nothing is lost.

## Scope and rules

Everything lives in its own folder:

```
docker/
  Dockerfile       httpd:2.4-alpine + the tracked dist/ + config
  slate.conf       modules, routes, auth (included from httpd.conf)
  entrypoint.sh    reads the users file, writes per-user config, then runs
                   httpd as PUID/PGID
  compose.yaml     example: slate alone, and slate + slate-bridge
.github/workflows/docker.yml   builds and publishes the image on release tags
```

1. `docker/` never requires a change in `src/`. If Slate ever needs something
   new from its server, the change goes in `slate.conf`, with a note here.
2. The image ships `dist/` as tracked in the repo, the same build every other
   host gets. It does not run its own `npm run build`.
3. Slate keeps working on every other host (any WebDAV server, Google Drive, a
   folder). The container is one way to host it, never a requirement.
4. Splitting it out later means moving `docker/` and its workflow to a new
   repository (`git filter-repo --path docker/ --path .github/workflows/docker.yml`
   keeps the history) and having it fetch `dist/` from a tagged release.

## Design

**Apache httpd 2.4** from the official `httpd:2.4-alpine` image, with the event
MPM. It listens on port 8080 over plain HTTP.

| Path | Serves | Auth |
| --- | --- | --- |
| `/` | `dist/`, static, as on any host | None: the app holds no data until it connects |
| `/dav/` | Nothing. 403 for everyone, so no listing shows user names | None |
| `/dav/<name>/` | `/vault/<name>` over WebDAV | Basic auth, `Require user <name>` |

**Serving the app.** Files only. Slate keeps its state in the query string, so
no path has to be rewritten to `index.html`. `index.html`, `sw.js` and
`manifest.webmanifest` are sent with `Cache-Control: no-cache` so an update
reaches installed copies. `assets/` is long-lived (`immutable`), since those
names are hashed. `.webmanifest` and `.wasm` get their MIME types set
explicitly, not left to the image's `mime.types`.

**WebDAV.** For each user, one `<Location /dav/<name>/>` block with `Dav On`,
an `Alias` to the literal path `/vault/<name>`, and `Require user <name>`. No
path is built from request data, so `..` or an encoded `%2e%2e` has nothing to
reach outside that folder. `FileETag INode MTime Size` ensures a file replaced
by rename, as the bridge does, always gets a new ETag. `DavDepthInfinity`
stays off: Slate lists one level at a time. `DavLockDB` lives in the container
(`/run`), and a restart drops any locks.

**Users.** `WEBDAV_USERS_FILE` names a Docker secret with one `name:password`
per line, split at the first `:`, so passwords may contain colons. One line is
a single-user install. There is no separate single-user mode. At start,
`entrypoint.sh`, running as root:

- checks each name against `[a-z0-9][a-z0-9_-]*` and stops the container,
  naming the line, on a bad or duplicate name or an empty password. A name is
  a folder name, so nothing like `..` or `/` may reach a path;
- hashes each password with `htpasswd -B -i`, reading it from stdin so it never
  appears in a process's arguments, into a password file readable only by the
  server;
- creates `/vault/<name>/`, owned by `PUID`/`PGID`, for any user who has none;
- writes the per-user `<Location>` blocks;
- then runs `httpd-foreground` as `PUID`/`PGID` through `su-exec`. The server
  process never runs as root, and port 8080 needs no privilege.

**Behind a reverse proxy.** The proxy terminates HTTPS, which the service worker
and the PWA install need, and forwards everything to port 8080. Four things it
must get right:

- **`SLATE_URL`.** Set it to the public address, e.g. `https://notes.example.com`.
  It becomes Apache's `ServerName`. Apache refuses a MOVE or COPY whose
  `Destination` scheme differs from its own (`dav_lookup_uri`), and behind the
  proxy it would otherwise see `http`. Slate never moves or copies, but Finder
  and Explorer do.
- **Pass the original `Host` header.** Caddy and Traefik do by default. nginx
  needs `proxy_set_header Host $host`.
- **Allow large request bodies.** nginx's default `client_max_body_size` is
  1 MB, which refuses most attachments. Slate reports a 413 as the server's
  upload limit.
- **Don't cache `/dav/`.** Pass the WebDAV methods (PROPFIND, MKCOL and the
  rest) through unchanged.

Without a proxy, the container still works over plain HTTP on `localhost`,
which browsers treat as secure. That is enough to try it out.

**Volumes.** `/vault` only: one folder per user. The bridge, when it runs,
mounts the same volume and writes into one user's folder.

**Environment.**

| Variable | Meaning |
| --- | --- |
| `SLATE_URL` | The public HTTPS address the proxy serves; becomes `ServerName` |
| `WEBDAV_USERS_FILE` | Path of the Docker secret of `name:password` lines |
| `PUID`, `PGID` | Who files are written as; must match the bridge's when both run |

In Slate's Settings → Sync: WebDAV, URL `https://<host>/dav/<name>/`, with that
user's name and password.

### Per-user vaults

- Each user signs in with their own name and password at their own URL, and
  that URL serves only their folder. A user's credentials at someone else's URL
  get 403.
- Locks are kept by path on disk. Two users' files never share a path, so one
  user's `LOCK` on `Notes/a.md` cannot block another's. Slate never locks, but
  Finder and Explorer do.
- Users are separated by Apache, not by the filesystem: every vault is owned by
  the same `PUID`/`PGID`. That is enough for a household or a small team that
  trusts whoever runs the server, which is who this is for. It is not a hosting
  service: no sign-up, quotas or password changes without a restart.
- Slate needs nothing new. Each person's vault is an ordinary one-person vault,
  synced across their own devices as today.
- Renaming a user changes their URL, so each of their devices has to reconnect.
  Slate records a vault's sync target by URL; plan a rename rather than doing
  it casually.
- Slate Bridge writes one person's calendars and contacts, so it is pointed at
  that person's folder (`/vault/<name>`). One bridge per person who wants it.
  That is the bridge's plan to carry; this image stays unaware of it.

### Shared spaces (later, not in version one)

Apache grants access by path, so a shared space is one more path:

- A space gets its own URL and its own folder, both outside every user's vault,
  and a list of members: `Require user alice bob`. A read-only member is allowed
  only GET, HEAD, OPTIONS and PROPFIND. Spaces would come from a second secret,
  read at start like the users file.
- In Slate a space is a separate vault pointed at that URL. Slate already keeps
  vaults apart, each with its own backend, so this needs nothing new in Slate.
- Limits: there is no authorship, since every file is written by the same
  `PUID`. The README treats a shared vault's content as untrusted input.
  Sharing one note or folder from inside a personal vault isn't something a
  server can express well: it would take symlinks, which WebDAV handles badly.
  That would be work in Slate. A public read-only link is easy to serve; the
  work there is in Slate too, deciding what to publish.

## Checks

- [ ] Slate loads from `/` behind an HTTPS proxy, installs as a PWA, and works
      offline.
- [ ] An app update reaches an installed copy: `sw.js` and `index.html` are
      never served stale.
- [ ] "Connect and test" succeeds against `/dav/<name>/` with no CORS
      configuration.
- [ ] A PUT with a stale `If-Match` gets 412 and leaves the file unchanged.
- [ ] A PUT with `If-None-Match: *` on an existing file gets 412.
- [ ] A DELETE with a stale `If-Match` gets 412 and the file survives.
- [ ] A reader never sees a half-written file while a large PUT is in progress.
- [ ] A file replaced on disk by rename, as the bridge does, gets a new ETag,
      and Slate picks it up on its next sync.
- [ ] Files and folders written over WebDAV are owned by `PUID`/`PGID`.
- [ ] The service worker never answers Slate's own `/dav/` requests from its
      cache. A browser tab opened directly at `/dav/` may show the app instead,
      from the service worker's fallback; that only affects the display.
- [ ] `/` needs no credentials. `/dav/<name>/` without credentials gets 401,
      and with another user's credentials gets 403. `/dav/` gets 403 for
      everyone and lists nothing.
- [ ] No path (`..`, encoded `%2e%2e` or `%2f`, absolute) reaches another
      user's files or `/vault` itself.
- [ ] A user added to the users file gets an empty, correctly owned folder on
      restart. A bad or duplicate name stops the container with a message
      naming it.
- [ ] A `LOCK` taken by one user does not block another user's file at the
      same path.
- [ ] Finder can move and rename files behind the HTTPS proxy when `SLATE_URL`
      is set.
- [ ] No password appears in a process's arguments, the image or its layers.
      The password file is readable only by the server.
- [ ] The server process runs as non-root, and the image is multi-arch (amd64,
      arm64).
- [ ] No personal data or host paths in the image or its layers.

## Releases

A release tag (`v*`) builds and publishes `ghcr.io/<owner>/slate:<version>` and
`:latest` from the same commit, so the image always matches the tagged app.

- The repository has no tags yet, so the first image comes with the first tag.
- A fix to `docker/` alone ships as a new patch tag, even though the app has
  not changed.
- GitHub creates a new container package as private, so it has to be made
  public once, in the package's settings, after the first publish.
- The workflow runs only on tags and only for this repository, so a pull
  request never gets the token that can publish.
