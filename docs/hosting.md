# Hosting Slate in a container: plan

A plan for a `slate` Docker image: Slate's built app, a WebDAV endpoint for each
user's vault, and an admin page for managing users, all served from one origin
by Apache httpd. It speaks plain HTTP and sits behind the reverse proxy that
already handles HTTPS. It is the "bulletproof shortcut" from the README's WebDAV
section, packaged so it can be run with one `docker compose up` or installed as
an Umbrel app.

**Status:** drafted, not started. Nothing here changes how Slate itself is
built or developed.

**Decided:**

- Apache httpd with `mod_dav`, not Caddy (see *Why Apache*).
- Plain HTTP only. HTTPS is the reverse proxy's job.
- Per-user vaults in the first version, one URL per user.
- An admin page in the first version: users are added, reset and removed there,
  not in a file.
- The image is published from this repository.
- The first host is Umbrel, as an app with Umbrel's own sign-in turned off,
  behind Nginx Proxy Manager, which holds the certificate.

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
  Dockerfile       builds slate-admin, then httpd:2.4-alpine + the tracked
                   dist/ + config + the slate-admin binary
  slate.conf       modules, routes, auth (included from httpd.conf)
  entrypoint.sh    checks the volumes, hashes the admin password, then runs
                   httpd as PUID/PGID
  admin/           Go source of slate-admin: the admin page and a CLI
  compose.yaml     example: slate alone, and slate + slate-bridge
.github/workflows/docker.yml   tests slate-admin, builds and publishes the image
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
MPM. Inside the container it listens on port 8080 over plain HTTP. That port
never conflicts with anything on the host: the host port is chosen where the
container runs (`ports:` in compose, or the app's port on Umbrel).

| Path | Serves | Auth |
| --- | --- | --- |
| `/` | `dist/`, static, as on any host | None: the app holds no data until it connects |
| `/dav/` | Nothing. 403 for everyone, so no listing shows user names | None |
| `/dav/<name>/` | `/vault/<name>` over WebDAV | Basic auth as `<name>` |
| `/admin/` | The admin page (`slate-admin`, over CGI) | Basic auth as the admin |

**Serving the app.** Files only. Slate keeps its state in the query string, so
no path has to be rewritten to `index.html`. `index.html`, `sw.js` and
`manifest.webmanifest` are sent with `Cache-Control: no-cache` so an update
reaches installed copies. `assets/` is long-lived (`immutable`), since those
names are hashed. `.webmanifest` and `.wasm` get their MIME types set
explicitly, not left to the image's `mime.types`.

**WebDAV.** One rule covers every user, so adding a user needs no change to
Apache's config and no reload:

- `<LocationMatch "^/dav/(?<user>[a-z0-9][a-z0-9_-]{0,31})/">` turns on `Dav`
  and requires the signed-in user to be the name in the URL
  (`Require expr "%{REMOTE_USER} == %{env:MATCH_USER}"`).
- `AliasMatch` maps `/dav/<name>/…` to `/vault/<name>/…`. Apache normalizes the
  URL before matching (`..` resolved, encoded slashes refused), so a path can
  only name a folder that the same rule then requires you to sign in as.
- When `/vault/<name>` does not exist, the whole URL answers 403, never 404.
  Slate's listing reads a 404 on a folder as "this folder is empty", so a 404 at
  the top of a vault would look to an already-connected device like every note
  deleted elsewhere. A 403 reads as a refused sign-in, and sync stops with
  nothing changed. This covers a removed user whose sign-in is still cached.
- Passwords are in `/config/users.htpasswd`, bcrypt-hashed. Apache reads it
  for every sign-in it has not cached, so a new user works at once.
- `mod_authn_socache` caches a successful sign-in for 60 seconds. A sync makes
  many requests (a listing per folder, a check after each write), and checking
  bcrypt on every one would be slow on a small machine. The cost: after a
  password reset or a removal, the old sign-in keeps working for up to that
  minute.
- `FileETag INode MTime Size` ensures a file replaced by rename, as the bridge
  does, always gets a new ETag. `DavDepthInfinity` stays off: Slate lists one
  level at a time. `DavLockDB` lives in the container (`/run`), and a restart
  drops any locks.
- The access log records `/dav/` requests without their paths. A WebDAV path
  is a note's title, and titles do not belong in a server log.

**Users.** Names match `[a-z0-9][a-z0-9_-]{0,31}`. A name is a folder name and
part of a URL, so nothing like `..` or `/` can appear in one, and a folder whose
name starts with `.` can never be reached over WebDAV.

### The admin page

`/admin/` is `slate-admin`, a small static Go program that Apache runs over CGI
(`mod_cgid`). There is no second long-running process and no supervisor:
it runs only while the page is in use, as `PUID`/`PGID`, so it can write the
password file and create correctly owned folders without root.

- **Sign-in.** Basic auth as `admin`, with the password from
  `ADMIN_PASSWORD_FILE` (a Docker secret) or `ADMIN_PASSWORD`. `entrypoint.sh`
  hashes it at start into a file in the container, separate from the users'
  file. The page cannot be used without it: with no admin password set,
  `/admin/` answers 503 and says why.
- **The user list:** each user's name, file count, total size and the time of
  the last change in their vault. The last change is a rough "last synced". The
  figures come from walking each folder when the page loads. The page never
  shows file names or contents.
- **Add a user:** a name and a generated password, shown once. It creates
  `/vault/<name>/` and adds the hash to the password file. The admin may type a
  password instead, of at least 12 characters.
- **Reset a password:** a new generated one, shown once.
- **Remove a user:** moves their folder to `/vault/.deleted/<name>-<date>/` at
  once, so their URL answers 403, and removes their sign-in, which lapses
  within the sign-in cache's minute. Nothing is erased, and an archived folder
  can be restored by moving it back and adding the user again. The page shows
  archived folders and their sizes, so the space they hold stays visible.
- **Every change is a POST** with a token from the page it came from, and the
  `Origin` header must match. A browser sends Basic auth credentials
  automatically, so this is what stops another site from making changes as a
  signed-in admin.
- **Writes are safe to interrupt.** The password file is rewritten to a
  temporary file and renamed into place, under a lock, so two changes cannot
  interleave and Apache never reads half a file.
- **The same binary is a CLI** for scripts and recovery:
  `docker exec slate slate-admin user add <name>`, `user reset`, `user remove`,
  `user list`. Both the page and the CLI use the same code.

Not in version one: renaming a user (it changes their URL, so every device has
to reconnect), users changing their own password, and quotas.

### Running it

**Behind a reverse proxy.** The proxy terminates HTTPS, which the service worker
and the PWA install need, and forwards everything to the container. Four things
it must get right:

- **`SLATE_URL`.** Set it to the public address, e.g. `https://notes.example.com`.
  It becomes Apache's `ServerName`. Apache refuses a MOVE or COPY whose
  `Destination` scheme differs from its own (`dav_lookup_uri`), and behind the
  proxy it would otherwise see `http`. Slate never moves or copies, but Finder
  and Explorer do.
- **Pass the original `Host` header.**
- **Allow large request bodies.** nginx's default `client_max_body_size` is
  1 MB, which refuses most attachments. Slate reports a 413 as the server's
  upload limit.
- **Don't cache anything.** Pass the WebDAV methods (PROPFIND, MKCOL and the
  rest) through unchanged.

Without a proxy, the container still works over plain HTTP on `localhost`,
which browsers treat as secure. That is enough to try it out.

**Volumes.**

- `/vault`: one folder per user, plus `.deleted/`. The bridge, when it runs,
  mounts the same volume and writes into one user's folder.
- `/config`: `users.htpasswd`. Back it up with the vaults; without it, every
  user needs a new password.

**Environment.**

| Variable | Meaning |
| --- | --- |
| `SLATE_URL` | The public HTTPS address the proxy serves; becomes `ServerName` |
| `ADMIN_PASSWORD_FILE` | Path of a Docker secret holding the admin password |
| `ADMIN_PASSWORD` | The admin password itself, for hosts without secrets; `ADMIN_PASSWORD_FILE` wins if both are set |
| `PUID`, `PGID` | Who files are written as; must match the bridge's when both run |

The image has a `HEALTHCHECK` that fetches `/` from inside the container.

In Slate's Settings → Sync: WebDAV, URL `https://<host>/dav/<name>/`, with that
user's name and password.

### Hosting on Umbrel

The target setup: Slate runs as an Umbrel app, and Nginx Proxy Manager (NPM)
gives it a domain and a certificate.

- **Packaging lives elsewhere.** An Umbrel app is a `docker-compose.yml` and an
  `umbrel-app.yml` in an app store repository, such as a community app store,
  pointing at the image published here. That is a follow-up once the image
  exists, and it is checked against Umbrel's documentation when written.
- **Umbrel's sign-in off.** Umbrel's app proxy can require an Umbrel sign-in
  in front of an app. Slate and Finder send Basic auth and cannot do that
  sign-in, so it is turned off for this app.
- **Port.** Umbrel assigns the app's outside port. The container keeps 8080
  inside.
- **Data.** `/vault` and `/config` map to folders in the app's data directory,
  so Umbrel's backups include them. `PUID`/`PGID` match the user Umbrel runs
  apps as.
- **Use the NPM address, always.** Umbrel serves apps over plain HTTP on the LAN
  (`http://umbrel.local:<port>`). Slate needs HTTPS there: without it the
  browser gives it no service worker, so no offline use or install, and no Web
  Crypto, so no encryption. Every device connects through the NPM domain,
  including on the LAN.
- **NPM settings** for the proxy host:
  - `client_max_body_size 0;` (or a large limit) in the Advanced tab;
  - Cache Assets off, so `sw.js` is never served stale;
  - `/admin/` limited to the LAN with an Access List, through a custom location.
    The admin password still applies. This keeps the page that can add users
    off the internet.
- **Password guessing.** Apache has no rate limit on Basic auth. Generated
  passwords make guessing hopeless. If the domain is reachable from the
  internet, rate limiting in NPM or fail2ban on its logs adds a second line.

### Per-user vaults

- Each user signs in with their own name and password at their own URL, and
  that URL serves only their folder. A user's credentials at someone else's URL
  get 403.
- Locks are kept by path on disk. Two users' files never share a path, so one
  user's `LOCK` on `Notes/a.md` cannot block another's. Slate never locks, but
  Finder and Explorer do.
- Users are separated by Apache, not by the filesystem: every vault is owned by
  the same `PUID`/`PGID`. That is enough for a household or a small team that
  trusts whoever runs the server, which is who this is for. The admin can read
  every vault on disk; the admin page just doesn't show them. Notes that need
  to be private from the admin belong in Slate's encrypted notes.
- Slate needs nothing new. Each person's vault is an ordinary one-person vault,
  synced across their own devices as today.
- Slate Bridge writes one person's calendars and contacts, so it is pointed at
  that person's folder (`/vault/<name>`). One bridge per person who wants it.
  That is the bridge's plan to carry; this image stays unaware of it.

### Shared spaces (later, not in version one)

Apache grants access by path, so a shared space is one more path:

- A space gets its own URL and its own folder, both outside every user's vault,
  and a list of members. A read-only member is allowed only GET, HEAD, OPTIONS
  and PROPFIND. Spaces would be managed on the admin page, like users.
- In Slate a space is a separate vault pointed at that URL. Slate already keeps
  vaults apart, each with its own backend, so this needs nothing new in Slate.
- Limits: there is no authorship, since every file is written by the same
  `PUID`. The README treats a shared vault's content as untrusted input.
  Sharing one note or folder from inside a personal vault isn't something a
  server can express well: it would take symlinks, which WebDAV handles badly.
  That would be work in Slate. A public read-only link is easy to serve; the
  work there is in Slate too, deciding what to publish.

## Checks

The app and sync:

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
- [ ] Finder can move and rename files behind the HTTPS proxy when `SLATE_URL`
      is set.

Access:

- [ ] `/` needs no credentials. `/dav/<name>/` without credentials gets 401,
      and with another user's credentials gets 403. `/dav/` gets 403 for
      everyone and lists nothing.
- [ ] No path (`..`, encoded `%2e%2e` or `%2f`, a name in another case, a
      folder starting with `.`) reaches another user's files, `.deleted/` or
      `/vault` itself.
- [ ] A `LOCK` taken by one user does not block another user's file at the
      same path.
- [ ] The access log holds no WebDAV paths.

The admin page:

- [ ] `/admin/` needs the admin password; a user's password gets 401. With no
      admin password configured, it answers 503.
- [ ] Adding a user works at once, with no restart: their folder exists, owned
      by `PUID`/`PGID`, and they can connect. A bad or taken name is refused
      with a message.
- [ ] Resetting a password works at once, and the old password is refused
      within a minute.
- [ ] Removing a user moves their folder to `.deleted/` at once, with nothing
      erased. Their URL answers 403 from then on, even with a still-cached
      sign-in, and a device that was syncing stops with its notes untouched.
- [ ] The counts, sizes and last-change times match the folders on disk, and
      the page shows no file names.
- [ ] A change posted from another origin, or without the page's token, is
      refused.
- [ ] Two changes at the same moment, from the page and the CLI, both land and
      leave a valid password file.

The image:

- [ ] No password appears in a process's arguments, the image or its layers.
      The password files are readable only by the server.
- [ ] The server process runs as non-root, and the image is multi-arch (amd64,
      arm64).
- [ ] The healthcheck reports a stopped server.
- [ ] Behind Nginx Proxy Manager with the settings above, every check here
      passes. Any NPM option that has to be off is named in the README.
- [ ] No personal data or host paths in the image or its layers.

## Releases

A release tag (`v*`) builds and publishes `ghcr.io/<owner>/slate:<version>` and
`:latest` from the same commit, so the image always matches the tagged app.
The workflow runs `slate-admin`'s tests first.

- The repository has no tags yet, so the first image comes with the first tag.
- A fix to `docker/` alone ships as a new patch tag, even though the app has
  not changed.
- A weekly scheduled run rebuilds the latest tag on a fresh base image and
  republishes its tags, so Apache and Alpine security fixes reach the image
  without waiting for a Slate release.
- GitHub creates a new container package as private, so it has to be made
  public once, in the package's settings, after the first publish.
- The workflow publishes only from tags and the schedule, never from a pull
  request, so a pull request never gets the token that can publish.
