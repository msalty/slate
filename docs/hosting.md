# Hosting Slate in a container

A `slate` Docker image: Slate's built app, a WebDAV endpoint for each user's
vault, and an admin page for managing users, all served from one origin by
Apache httpd. It speaks plain HTTP and sits behind the reverse proxy that
already handles HTTPS. It is the "bulletproof shortcut" from the README's WebDAV
section, packaged so it can be run with one `docker compose up` or installed as
an Umbrel app. How to run it is in [`docker/README.md`](../docker/README.md).

**Status:** built in `docker/`, tested by `docker/test/integration.sh`, not yet
released. Nothing here changes how Slate itself is built or developed.

**Decided:**

- Apache httpd with `mod_dav`, not Caddy (see *Why Apache*), on the official
  Debian-based image, not Alpine (see *Why Debian*).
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

**One quirk, harmless.** When a file changed less than a second ago, Apache
gives it a weak ETag (`W/"…"`), and a weak ETag never satisfies `If-Match`. Two
writes to one note within the same second can therefore get a 412 that isn't a
real conflict. Slate treats it as a conflict: it reads the file back and merges.
Both sides are identical, so the merge is clean and nothing is lost.

## Why Debian

The plan started on `httpd:2.4-alpine` (about 21 MB compressed). In testing,
Alpine's build of Apache 2.4.72 crashed on every WebDAV COPY onto an existing
file, after it had already deleted that file: data loss on an ordinary Finder
operation. A larger thread stack did not help. The Debian-based `httpd:2.4`,
the same Apache version, passed the same test every time. The image is larger
(about 230 MB uncompressed), and correct.

## Scope and rules

Everything lives in its own folder:

```
docker/
  Dockerfile         builds slate-admin, then httpd:2.4 + the tracked dist/
                     + slate.conf + slate-admin
  slate.conf         Apache's whole config
  admin/             Go source of slate-admin: the container's entrypoint,
                     the admin page, a CLI and the healthcheck
  test/integration.sh  starts real containers and runs the checks below,
                     with test/shared.sh for shared folders, test/ai.sh
                     for the AI relay and test/portal.sh for signing in
  compose.yaml       example
  README.md          running it
.github/workflows/docker.yml   tests on pull requests, publishes on release tags
```

1. `docker/` never requires a change in `src/`. If Slate ever needs something
   new from its server, the change goes in `slate.conf`, with a note here. What
   Slate knows about shared folders, or about this server at all
   (`src/app/server.ts`), does nothing on a host without them.
2. The image ships `dist/` as tracked in the repo, the same build every other
   host gets. It does not run its own `npm run build`.
3. Slate keeps working on every other host (any WebDAV server, Google Drive, a
   folder). The container is one way to host it, never a requirement.
4. Splitting it out later means moving `docker/` and its workflow to a new
   repository (`git filter-repo --path docker/ --path .github/workflows/docker.yml`
   keeps the history) and having it fetch `dist/` from a tagged release.

## Design

**Apache httpd 2.4** with the event MPM. Inside the container it listens on port
8080 over plain HTTP. That port never conflicts with anything on the host: the
host port is chosen where the container runs (`ports:` in compose, or the app's
port on Umbrel).

| Path | Serves | Auth |
| --- | --- | --- |
| `/` | `dist/`, static, as on any host | None: the app holds no data until it connects |
| `/dav/` | Nothing. 403 for everyone, so no listing shows user names | None |
| `/dav/<name>/` | `/vault/<name>` over WebDAV | Basic auth as `<name>` |
| `/dav/<name>/<path>/` | `/vault/.spaces/<id>`, where that user has a shared folder | Basic auth as `<name>`, a member |
| `/account/` | The sign-in page, and each user's own page: devices, shared folders, password (`slate-admin`) | A session, from the sign-in page |
| `/account/api/`, `/account/ai/` | What Slate itself calls | Basic auth as that user |
| `/account/server` | What Slate asks before it is signed in: that this is its container, whether people can make accounts, and `SLATE_URL` | None |
| `/admin/` | The admin page (`slate-admin`, over CGI) | A session, from the sign-in page, as `admin` |

**Starting.** `slate-admin start` is the entrypoint. As root, it hands the top
folders of `/vault` and `/config` to `PUID`/`PGID` (never the files inside
them), hashes the admin password, writes Apache's per-user config, gives up
root, and runs Apache as `PUID`/`PGID`. Started as a non-root user instead, it
does the same without the ownership changes. Everything Apache writes at run
time is in `/tmp/slate`, rebuilt at each start.

**Serving the app.** Files only. Slate keeps its state in the query string, so
no path has to be rewritten to `index.html`. Everything is sent with
`Cache-Control: no-cache` so an update reaches installed copies, except
`assets/`, which is long-lived (`immutable`) since those names are hashed.

**WebDAV.**

- **One `<Location>` block per user,** written by `slate-admin` into
  `/tmp/slate/users.conf`, requiring that user and that their folder exists.
  This is a security requirement, found in testing. The first version had one
  regex block for every user, and a MOVE or COPY from Alice into Bob's vault
  succeeded: Apache checks a MOVE's destination with a sub-request, and skips
  the check when the destination falls under the same config section as the
  request. With a block per user, every user's URL is a different section and
  the check runs. Adding or removing a user therefore reloads Apache
  gracefully (requests in flight finish); `slate-admin` tests the new config
  first and keeps the old one if the test fails.
- `AliasMatch` maps `/dav/<name>/…` to `/vault/<name>/…`. `/dav/` itself and
  any name without a block answer 403. Apache normalizes the URL before
  matching (`..` resolved, encoded slashes refused).
- **A missing folder answers 403, never 404.** Slate's listing reads a 404 on
  a folder as "this folder is empty", so a 404 at the top of a vault would look
  to an already-connected device like every note deleted elsewhere. A 403 reads
  as a refused sign-in, and sync stops with nothing changed. This is what makes
  removing a user safe while their devices are still syncing.
- **Vault folders.** A user can keep several Slate vaults on the server: the
  admin names folders at the top of their vault (`Work`, `Personal`), and each
  Slate vault syncs one, as its "Vault folder on the server". Slate cannot make
  that folder itself (it refuses to connect to one that is missing), so the
  admin page makes it. The list is `/config/vault-folders`. Each vault folder
  gets its own `<Location>` after its user's, requiring the user and the
  folder, so a vault folder that goes missing answers 403 like a user's
  folder. One the admin removes is archived to `.deleted/<user>.<folder>-<date>/`
  and its block becomes `Require all denied`, so it stays 403, even if the
  user makes a folder of that name again, until the admin adds it back. A
  location block matches whole path segments, so `Work` does not cover
  `Workshop` (tested). Folder names allow letters, digits, spaces, `.`, `_`
  and `-`, since they go into Apache's config.
- **Passwords** are bcrypt hashes in `/config/users.htpasswd`, which Apache
  reads on every request, so a new password or a removal takes effect at once.
  Apache checks the hash on every request, and a sync makes many, so the cost
  is 7 (about 7 ms a check on a laptop; cost 12 measured 200 ms). A generated
  password's strength is in its length, about 99 bits, not in the cost.
  `mod_authn_socache` does not help here: tested, it caches the hash, not the
  result, and still runs bcrypt every time.
- **Locks** are kept by path on disk (`DavLockDBType sdbm`: the image's default
  DBM driver is missing, and sdbm is built into APR). Two users' files never
  share a path, so one user's `LOCK` cannot block another's.
- `FileETag INode MTime Size`, so a file replaced by rename, as the bridge
  does, always gets a new ETag, even with the same size and modified time.
- **Every `/dav/` response is sandboxed** (`Content-Security-Policy:
  default-src 'none'; sandbox`). A vault's files are served from the app's own
  origin, so without it an `.html` or `.svg` file someone put in a vault, opened
  from a link, could run script with the app's access to the browser's stored
  notes and passwords. Slate's own `fetch()` is unaffected.

**Logs** go to stdout and stderr, for `docker logs`. The access log records
`/dav/` requests without their paths (a path is a note's title), however the
address is spelled (`/%64av/`, `//dav/`), and app requests without query
strings (Slate's share target puts the shared text in one). An address refused
as malformed or too long is never decoded, so its path is left out too. The
modules whose error messages name a path are quietened by default;
`SLATE_LOG_LEVEL=info` shows everything while diagnosing. That includes why a
file on disk answers 403 (unreadable by `PUID`, or a symlink), which Apache's
`core` module reports with its path. `core` is quietened for every URL, since
it logs a malformed address before any `<Location>` applies. `LogLevel` alone
is not enough: `mod_dav_fs` logs a COPY that cannot open its file without the
request, and Apache holds such a message only to the level given by `httpd -e`.
So at the default level `slate-admin` starts Apache with `-e crit`. The
healthcheck is left out of the access log.

**Users.** Names match `[a-z0-9][a-z0-9_-]{0,31}`. A name is a folder name, part
of a URL and part of Apache's config, so nothing else can appear in one, and a
folder whose name starts with `.` can never be reached over WebDAV.

### Signing in

The portals have a sign-in page (`session.go`), at `/account/sign-in` and
`/admin/sign-in`, which look the same. The app stays at `/`: installed copies
start there, and their service worker answers for every address except
`/account/` and `/admin/`, so a sign-in page anywhere else would not open for
somebody who already has Slate.

- **Where it leads.** `admin` goes to `/admin/`, and a user to `/account/`, or to
  the page they had asked for. A user with no device yet goes to
  `/account/welcome` first.
- **The admin password is only looked at under `/admin/`.** A name typed at the
  other portal's page is sent on with the form (a 307). So a proxy that allows
  `/admin` only from the LAN also keeps everybody else from trying admin
  passwords: they get the proxy's refusal, right or wrong.
- **The name `admin` is kept.** Nobody new can have it. A vault user called that
  from before still signs in with their own password.
- **A session** is 32 random bytes in a cookie (`HttpOnly`, `SameSite=Lax`,
  `Secure` when the proxy says HTTPS), sent only to its own portal. The record is
  a file in `/tmp/slate/sessions/`, named by the cookie's hash. It ends when they
  sign out, after 12 hours for the admin or 30 days for a user, when the password
  changes, and when the container restarts.
- **Who is asking.** Apache checks the password for `/dav/`, `/account/api/`,
  `/account/ai/` and `/account/dav-leave/`, and `slate-admin` takes the name from
  Apache there and nowhere else (`checkedByApache`). A cookie does nothing at
  those addresses, and a password sent to a page does nothing there.
- **Guessing.** Ten tries in five minutes for one name from one address, 50 from
  one address, and 200 in 15 minutes for one name from everywhere. The address is
  the last in `X-Forwarded-For`, the one the nearest proxy adds. WebDAV has no
  such limit: see *Password guessing* below.

**Making an account** is off until the admin allows it, on the Server page
(`/config/settings.json`). It never hands over a folder that is already in
`/vault`, as adding a user does: a name with a folder and no sign-in reads as
taken. Ten tries an hour from one address, 100 a day in all.

### One address

A browser keeps an app and its notes apart by address, so a Slate installed from
`http://umbrel.local:1124` is not the one at `https://notes.example.com`, and
can't sync with it without CORS. With `SLATE_URL` set, a page opened at any
other host is sent there (`address.go`): the app's own page, by a rewrite in
`/tmp/slate/address.conf`, and both portals. `SLATE_URL_ENFORCE=off` stops it.

- **By way of `/account/arrive`.** If the request that arrives there still has
  another host, the proxy is hiding the original `Host`, and the page says so. A
  plain redirect would go round in circles.
- **Not WebDAV, nor what Slate calls.** A device that syncs through another
  address today goes on doing so.
- **Not a service worker's own requests.** They are told apart by
  `Sec-Fetch-Mode`, or by the revision in the query. A copy installed from
  another address goes on getting updates, and says in a banner where Slate is
  used now, which it reads from `/account/server`.
- **Only the host is compared.** What `slate-admin` knows of the scheme is what
  the proxy says, and one that says it wrong would shut everybody out. Sending
  `http` to `https` is the proxy's job.

### Devices

After a sync, Slate posts its device's name, platform and version to
`/account/api/device`, at most every 15 minutes. `/config/devices.json` keeps the
last 50 for each user, and `/account/device` and the user's page in the admin
portal list them. A Slate from before this is listed from the record it leaves in
the vault (`.backstage/devices/`), which it only writes once it has changed a
note, so a phone that only reads is missing until it is updated.

The list is what devices say of themselves, not a lock. Taking one off it stops
nothing. A lost device is stopped by a new password, which stops the others too.
A password for each device would do better: see *Next steps*.

`/account/welcome` shows how to install and connect Slate, starting with the
device it is opened on, and says so when one has synced. On an iPhone, iPad or
Mac with Safari, installing comes first: the installed app has storage of its
own, so what is set up in Safari does not come along.

Slate's Settings → Sync links to `/account/`. The link is meant to open the
browser rather than the installed app, which no web standard provides for: on
iOS it uses Safari's address scheme, on Android an intent naming the browser, and
on a computer a new tab. A *Copy link* button is beside it.

### The admin page

`/admin/` is `slate-admin`, a small static Go program that Apache runs over CGI
(`mod_cgid`). There is no second long-running process and no supervisor: it
runs only while the page is in use, as `PUID`/`PGID`, so it can write the
password file, create correctly owned folders and reload Apache without root.

- **Sign-in.** As `admin`, on the sign-in page, with the password from
  `ADMIN_PASSWORD_FILE` (a Docker secret) or `ADMIN_PASSWORD`, at least 12
  characters. `ADMIN_PASSWORD` is removed from the environment before Apache
  starts. With no admin password set, `/admin/` answers 503 and says why.
- **Its pages,** in a sidebar like the app's:

  | Address | Holds |
  | --- | --- |
  | `/admin/` | Dashboard: what needs attention, totals, free space, the largest and the last changed vaults |
  | `/admin/users`, `/admin/users/new`, `/admin/user?name=` | The user list, a new user, and one user |
  | `/admin/shared`, `/admin/shared/new`, `/admin/share?id=` | The same for shared folders |
  | `/admin/ai`, `/admin/ai/new`, `/admin/ai/profile?id=` | AI set up once for the people who sync here: [ai-profiles.md](ai-profiles.md) |
  | `/admin/archive` | What has been removed and is still on the server |
  | `/admin/server` | Version, disk, address, and who can make an account |

  They work without JavaScript. The search above a list is a form the server
  answers; every row is on the page, the ones that don't match hidden, so the
  script only has to show and hide them to search while somebody types.
- **The user list:** each user's name, file count, total size and the time of
  the last change in their vault, worked out when the page loads. It never
  shows file names or contents. Folders without a sign-in are listed too, and
  their page has a button to give them one. A user's page shows their server
  URL, and their vault folders with their own counts, each with a copy button.
- **Vault folders:** added and removed per user. The page lists only the
  folders the admin made, never the folders a user made for their notes.
- **Setup codes.** Each user's page has a QR code for their whole vault and one
  per vault folder, under "Set up a phone or another device"; the pages shown
  after adding a user or a vault folder have one too. Each is a Slate setup
  link (`/?connect=/dav/<name>/&user=<name>&folder=<folder>`, on `SLATE_URL` or
  the address the page was opened at), drawn as a PNG by `GET /admin/qr`,
  which needs the admin sign-in like the rest of the page and answers 404 for a
  user or vault folder that does not exist. Scanning it opens Slate with
  the sign-in form in Settings → Sync filled in except for the password. The password is never in
  the code. This is a general Slate feature (`src/core/connectlink.ts`, in
  the README under WebDAV): the app takes only a path, on the address it was
  opened from, which is exactly what one origin for the app and WebDAV gives.
  The QR encoder is `rsc.io/qr` (BSD), vendored in `docker/admin/vendor/` so
  the build fetches nothing.
- **Add a user:** a name and a generated password, shown once, or one the admin
  types. A folder already there is kept as it is, so one put there by hand becomes
  their vault.
- **Reset a password:** a new generated one, shown once, or one the admin
  types. A typed one follows the same rules as when adding a user, and a Show
  button lets the admin check it before setting it.
- **Remove a user:** the folder moves to `/vault/.deleted/<name>-<date>/` first,
  so the URL answers 403 at once, then the sign-in goes. Removing asks for the name to be typed.
- **Archive:** what is in `.deleted/`, with sizes, so the space it holds stays
  visible. Removing something never erases it. *Restore* renames the folder back
  and makes the sign-in, the vault folder or the shared folder again, all under
  the lock, and puts it back in the archive if any of that fails. It never goes
  over something that is there now. `shared-folders.json` remembers who was in a
  removed shared folder and where, so they are offered again. *Delete* is the
  one thing here that erases: it asks for the name to be typed, takes only the
  name of a folder found in `.deleted/`, moves it to `.deleted/.erasing-*` in one
  step so that it is never listed half gone, and then erases it. What a
  container stopped halfway leaves there goes at the next start.
- **Photos:** a user's photo is `/config/photos/<name>.jpg`, set on `/account/`
  by the user or on their page by the admin. An upload (`POST …/photo`, up to 10
  MiB and 25 megapixels) is never kept: the server decodes it, crops its middle to
  a square of 256 pixels and writes a new JPEG, so the place and time it was taken
  do not get in. The page's script crops it first, which is also what turns a
  photo upright and reads formats such as HEIC where the browser can. It is
  served to the admin, the user, and the people in a shared folder with them;
  to anyone else it is a 404, as for a user who has none. Removing a user deletes
  their photo, and a restore does not bring it back.
- **Details:** a first name, a last name and an email address, all optional, in
  `/config/profiles.json` (mode 0600), set at `/account/profile` by the user or on
  their page by the admin. They are only for showing: the user name stays the one
  that signs in and the one in every address, and it is always shown beside a
  name, which anyone can choose. The name is seen by the same people as the photo,
  the email address only by the user and the admin, and nothing is sent to it.
  They go with the user, as the photo does. A file that cannot be read costs the
  pages the names, and refuses changes rather than being written over.
- **Server:** the image's version and the free space on the volume that holds
  the vaults, with a bar. Below 2 GiB or 5% free, the dashboard says so under
  "Needs attention", with vaults and shared folders missing on the disk and
  vaults with no sign-in. Raw logs are not shown: they stay with `docker logs`, and the access
  log holds no WebDAV paths anyway.
- **Open Slate:** a link in the sidebar opens the app, at `/`, in a new tab.
- **Every change is a POST** with a token from the page, and the `Origin` header
  must match. With the cookie's `SameSite`, this is what
  stops another site from making changes as a signed-in admin. The page sends a
  strict Content-Security-Policy and cannot be framed: its stylesheet and
  script are served by `slate-admin` itself, and nothing inline is allowed.
- **The look is Slate's:** its colours, type and light and dark themes. The
  copy buttons need the script; without it the values are still on the page,
  selectable with one click.
- **Changes cannot interleave.** Every change holds a lock, and the password
  file is replaced in one rename, so Apache never reads half of it.
- **The same binary is a CLI:** `docker exec slate /opt/slate/slate-admin user
  add|reset|remove|list`, `folder add|remove|list`, `shared
  add|remove|list|member-add|member-remove` and `version`. Run as root
  by `docker exec`, it changes to `PUID`/`PGID` first.
- **The version** is set at build time: CI passes the release's version as the
  `SLATE_VERSION` build argument, and a local build says `dev`.

Not in version one: renaming a user (it changes their URL, so every device has
to reconnect) and quotas.

### Running it

**Behind a reverse proxy.** The proxy terminates HTTPS, which the service worker
and the PWA install need, and forwards everything to the container. Four things
it must get right:

- **Pass the original `Host` header.**
- **Allow large request bodies.** nginx's default `client_max_body_size` is
  1 MB, which refuses most attachments. Slate reports a 413 as the server's
  upload limit.
- **Don't cache anything.** Pass the WebDAV methods (PROPFIND, MKCOL and the
  rest) through unchanged.

Without a proxy, the container still works over plain HTTP on `localhost`,
which browsers treat as secure. That is enough to try it out.

**Moves and copies need nothing set.** A MOVE or COPY names its destination as
a full URL, and Apache refuses one whose scheme differs from its own
(`dav_lookup_uri`: 502). It compares only the scheme, never the host or port.
Behind an HTTPS proxy Apache sees `http` while Finder and Explorer write
`https`, so `slate.conf` rewrites the `Destination` header's `https://` to
`http://` before mod_dav reads it. The path, and so the access check on it, is
unchanged. Slate itself never moves or copies.

**Volumes.**

- `/vault`: one folder per user, plus `.spaces/` (shared folders' files) and
  `.deleted/`. The bridge, when it runs,
  mounts the same volume and writes into one user's folder.
- `/config`: `users.htpasswd`, `vault-folders` and `shared-folders.json` (who is
  in which shared folder, and where), `photos/`, `profiles.json`, `devices.json`, `settings.json` and `ai-profiles.json`. Back it up with the vaults; without it, every
  user needs a new password.

**Environment.**

| Variable | Meaning |
| --- | --- |
| `SLATE_URL` | The public HTTPS address. It is shown to users, and pages opened at any other are sent there (see *One address*). Without it the pages use the address they were opened at, with the proxy's `X-Forwarded-Proto` |
| `SLATE_URL_ENFORCE` | `off`: show `SLATE_URL`, but send nobody there |
| `ADMIN_PASSWORD_FILE` | Path of a Docker secret holding the admin password |
| `ADMIN_PASSWORD` | The admin password itself, for hosts without secrets; `ADMIN_PASSWORD_FILE` wins if both are set |
| `SLATE_ACCOUNT_USER_LIST` | `off` keeps the other users' names off `/account/` |
| `PUID`, `PGID` | Who files are written as, default 1000; must match the bridge's when both run |
| `SLATE_LOG_LEVEL` | Apache's `LogLevel`, for diagnosing |

The image has a `HEALTHCHECK` (`slate-admin health` fetches `/`).

In Slate's Settings → Sync: WebDAV, URL `https://<host>/dav/<name>/`, with that
user's name and password.

### Hosting on Umbrel

The target setup: Slate runs as an Umbrel app, and Nginx Proxy Manager (NPM)
gives it a domain and a certificate.

- **Packaging lives elsewhere.** An Umbrel app is a `docker-compose.yml` and an
  `umbrel-app.yml` in an app store repository, such as a community app store,
  pointing at a released image from here. Nothing in this repository depends
  on it. It sets the admin password to Umbrel's per-install `APP_PASSWORD`, so
  Umbrel shows it, and offers `SLATE_URL` as an app setting.
- **Umbrel's sign-in off.** Umbrel's app proxy can require an Umbrel sign-in
  in front of an app. Slate and Finder send Basic auth and cannot do that
  sign-in, so the package turns it off (`PROXY_AUTH_ADD: "false"`), as
  Nextcloud's does. Every path has its own auth, except the app itself, which
  is public anyway.
- **Port.** Umbrel assigns the app's outside port. The container keeps 8080
  inside.
- **Data.** `/vault` and `/config` map to folders in the app's data directory,
  so Umbrel's backups include them. `PUID`/`PGID` match the user Umbrel runs
  apps as.
- **Use the NPM address, always.** Umbrel serves apps over plain HTTP on the LAN
  (`http://umbrel.local:<port>`); umbrelOS 2.0 adds HTTPS on the same port,
  with a certificate other devices may not trust. Slate needs HTTPS: without it the
  browser gives it no service worker, so no offline use or install, and no Web
  Crypto, so no encryption. Every device connects through the NPM domain,
  including on the LAN.
- **NPM settings** for the proxy host:
  - `client_max_body_size 0;` (or a large limit) in the Advanced tab;
  - Cache Assets off, so `sw.js` is never served stale;
  - a custom location for `/admin` whose advanced settings allow only the LAN
    (`allow 192.168.0.0/16; deny all;`). The admin password still applies. This
    keeps the page that can add users off the internet, and the admin password
    from being tried from there. `/account/` needs no location of its own. From
    outside, signing in as `admin` then ends at NPM's own refusal.
- **Password guessing.** The sign-in page is limited, but Apache has no rate limit on Basic auth, which `/dav/` uses. Generated
  passwords make guessing hopeless. If the domain is reachable from the
  internet, rate limiting in NPM or fail2ban on its logs adds a second line.

### Per-user vaults

- Each user signs in with their own name and password at their own URL, and
  that URL serves only their folder. A user's credentials at someone else's URL
  get 403.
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

### Shared folders

One folder that appears inside several people's vaults, at a path of each
person's own: `Shared/Family` for one, `Home/Family` for another. A shared
folder is part of each member's ordinary vault, so it syncs with the rest, works
offline, and needs no second Slate vault.

**Stored once.** The files are in `/vault/.spaces/<id>/`, which has no address
of its own. For each member `slate-admin` writes into `users.conf`:

- an `Alias` from the member's path onto those files, before the general
  `AliasMatch` (the first that matches wins);
- a `<Location>` block for that path, requiring that member and that the files
  exist. Each member's address of the folder is a section of its own, so a MOVE
  or COPY from outside is checked, as between users;
- a block that refuses to move, delete or overwrite the folder itself or any
  folder above it. Apache would otherwise work on the real folder underneath.

Both addresses give a file the same ETag, so conditional writes hold between
members as they do between one person's devices. So do locks.

**Why not a symlink.** One in each vault looks simpler, and Apache refuses to
follow it: `/vault` has `Options None` (tested: 403). Allowing it would make
every link on the volume, whoever or whatever put it there, a way out of a
vault, on the one part of the server where separation rests on paths. It would
not work well either: a DELETE of the folder above one got a 207 with an error in
it rather than a clean answer (tested; the shared files survived). An `Alias` is
config, which only `slate-admin` writes, and the files on disk stay ordinary.

**The placeholder.** A listing of `Shared/` is made from what is on disk there,
so an empty folder stands at each member's path. Without it the shared folder
would be missing from the listing, and Slate would read that as every note in it
deleted elsewhere. So a member's whole vault answers 403 while one of its
placeholders is missing, and sync stops with nothing changed. `slate-admin` puts
it back at the next start, at any change to shared folders, and whenever the
admin page is opened.

**A place somebody left** answers 403, never 404, until they put something there
themselves. So does `Shared/<name>` for a user who is not in a folder of that
name; the cost is that somebody signed in can tell that such a folder exists.

**State** is `/config/shared-folders.json`. Every change holds the same lock as
the other admin changes, tests the new config before using it, and is undone if
any step fails. It answers only once Apache is running the new config, so a sync
right after it sees the result.

**Members.** The first member owns the folder. The owner invites, removes,
renames it (its name on the pages, not where anybody keeps it) and can remove it
for everyone. Anybody can leave. When the owner leaves, the member who joined
first owns it. When the last leaves, or it is removed, the files move to
`.deleted/space.<id>-<date>/`, the archive. Removing a user takes them out
of their shared folders first.

**Where it can go.** Path segments allow letters, digits, spaces, `.`, `_` and
`-`, up to 8 deep. A folder that has something in it is never covered up, and
one shared folder cannot be inside another. A vault folder with a shared folder
in it can only be removed once that has been moved out.

#### The account page

`/account/` is `slate-admin` too, for each user, who signs in with the name and
password of their vault. It opens on what their vault and shared folders take
up, and any invitations. There they make shared folders, invite people, accept,
move, leave, see their devices, set up another with a code (`GET /account/qr`, only ever for
whoever is signed in), and change their own password. That takes the current one,
which `htpasswd -v` checks, so a browser left signed in cannot lock its owner
out. A new password stops every device until it is entered there. The page has the admin page's protections: a token
bound to the user, a matching `Origin`, a strict Content-Security-Policy.

If the user has vault folders, the forms ask which one a shared folder goes in. A
Slate that syncs `Personal` sees nothing outside it, so a folder at the top of
the user's vault would never show up there. The page also warns about one that
is in none of them, as one shared from the admin page is at first.

Inviting needs the names of the other users, so the page lists them to anyone
signed in. `SLATE_ACCOUNT_USER_LIST=off` turns that into a field to type in. A
wrong name is still refused as unknown, so somebody signed in can guess at names
one at a time.

Unlike `/admin/` it is meant to be reached from wherever people sync. It needs
no rule of its own in a proxy, as long as the rule that limits `/admin` does not
cover it.

An installed Slate's service worker answers page loads on its origin with the
app. It leaves `/admin/` and `/account/` alone (`vite.config.ts`).

#### What Slate does

The server writes `.backstage/shared-folders.json` into every user's vault, and
into any folder Slate may be syncing as a vault of its own: each vault folder,
any top-level folder with a `.backstage/`, and whatever holds a shared folder.

```json
{"version":1,"user":"alice","root":"","actions":"/account/api/","folders":[
  {"id":"family","name":"Family","path":"Shared/Family","owner":"alice",
   "members":["alice","bob"],"invited":["carol"],
   "leave":"/account/api/leave","rename":"/account/api/move"}],
 "invites":[{"id":"trips","name":"Trips","owner":"bob"}]}
```

`actions` is how Slate knows, offline too, that this server can share, and so
whether to show *Shared* at all. That is why a vault with nothing shared has a
record. `invited` is only in the owner's. Records are brought up to date at
start, with every change to users, vault folders or sharing, and when the admin
page is opened; one that already says the right thing is not written again. A
folder Slate starts to sync that is not a vault folder has no record until the
next of those.

Paths are relative to the folder the record is in, and `root` says which that
is. Slate only reads it (`src/core/shared.ts`). The sync engine takes it from
the server and never sends, merges or deletes it, so a vault moved to another
server does not take it along.

**Leaving needs Slate's help** because Slate, like most apps, deletes a folder
one file at a time. The server cannot tell that from somebody clearing out
notes, and every file would go for everyone. So Slate asks instead: a POST of
`{"id","root"}` to `leave`, or `{"id","root","path"}` to `rename`, on the
WebDAV server's own origin, with the vault's Basic auth, the header
`X-Slate-Action: 1` and a matching `Origin`. The answer is `{"ok":true}`, or
`{"error","message"}` with 400, 403, 404, 409 or 500. No CORS preflight is
answered, so no other site can send one.

Slate syncs first, holds off every other sync and every delete in that folder
while it asks, changes nothing until the server says yes, and syncs again
(`src/core/sharedactions.ts`). That sync finds the files gone and treats them as
any deleted elsewhere. After a rename it re-files its own copies, so history and
the user's own links follow without a request per note.

**One DELETE leaves too.** A DELETE of the shared folder's own address takes that
user out and touches no file, for a client that deletes a folder with one
request (`curl -X DELETE`, rclone's purge).

**Finder is not such a client.** It was expected to be, and Apple's published
WebDAV client says otherwise: `network_rmdir` (webdavfs 403, in
`mount.tproj/webdav_network.c`) sends a folder's DELETE only once the folder is
empty, so everything inside is deleted first, one request each, for every
member. This is from reading the source, not from trying it on a Mac. Nobody
should delete a shared folder in Finder: leave it in Slate or at `/account/`.

**The other actions** are POSTs under `actions`, with the same header, sign-in
and answers. Each acts as whoever is signed in:

| Action | Body | Who |
| --- | --- | --- |
| `people` | | anyone: the names to invite, or `"listed":false` with `SLATE_ACCOUNT_USER_LIST=off` |
| `create` | `name`, `root`, `users` to invite, `avoid` | anyone |
| `accept` | `id`, `root`, `avoid` | who was invited |
| `decline` | `id` | who was invited |
| `invite` | `id`, `users` | the owner |
| `uninvite`, `member-remove` | `id`, `user` | the owner |

For `create` and `accept` the server picks the place: `Shared/<name>` inside
`root`, or `Shared/<name> 2` and so on if there is something there. `avoid`
names what Slate has under `Shared/` that may not have synced: put there, a
shared folder would take in notes that were never meant to be shared.

**Pictures and files** used by a note have to be in the shared folder, or the
others would not have them. Slate stores what is pasted into a shared note in
the folder's own `attachments/`, and when a note is moved in or out it copies
the files the note uses to that side (`src/core/sharedfiles.ts`). The note names
them by their path *in the shared folder*, since each member has the folder at a
path of their own, and Slate looks there first (`candidatesFor` in
`src/core/shared.ts`).

#### Limits

- **Notes shared with 0.0.12 or earlier may lack their pictures** for the other
  members: those stayed in the vault of whoever added them. Moving such a note
  out and in again on that person's Slate copies them.
- **Deleting one note deletes it for everyone,** and it lands only in the
  Deleted of whoever deleted it. Slate asks first.
- **Anything that deletes file by file empties the folder for everyone:** an
  older Slate, Finder, another WebDAV app, or a folder on a computer connected
  to Slate when the shared folder is deleted there. Members should keep Slate
  up to date.
- **Leaving puts nothing in Deleted.** A note that goes because the server no
  longer has it never went there. Anyone who wants to keep some copies them out
  first.
- **An edit that had not synced from another of your devices when you left** is
  kept: that device sends the note back to the same path, now a folder of your
  own.
- **Encrypted notes can't be shared.** Other members have no key, so Slate
  refuses to encrypt in a shared folder and warns before moving an encrypted
  note into one.
- **Other members' edits are credited to no device** in version history: each
  vault's device list is its own.
- **A `[[link]]` to a note outside the folder is broken for the others.** So is
  one that spells out a path, for anyone who keeps the folder elsewhere. Links
  by name work.
- **Leaving or removing someone can't take back** what their devices already
  hold.
- There is no authorship on the server: every file is written by the same
  `PUID`. Treat what others put in a shared folder as input you did not write.

#### Next steps

- **A password for each device,** so that a lost phone can be cut off alone and a
  new password stops nothing. Apache's password file can hold several names for
  one vault (`alice+phone`), each with a `Require user` in the vault's block. A
  setup code could then carry one that works once, with nothing to type.
- **Read-only members.** Easy to refuse on the server, but Slate would send
  each refused edit again on every sync, forever. It has to learn that a folder
  is read-only first.
- **A public read-only link** is easy to serve. The work is in Slate: deciding
  what to publish.

## Checks

Ticked checks are automated in `docker/test/integration.sh`, which CI runs on
every pull request that touches the image and before every publish. The rest
need a browser, a real proxy or a Mac.

The app and sync:

- [ ] Slate loads from `/` behind an HTTPS proxy, installs as a PWA, and works
      offline.
- [x] An app update reaches an installed copy: `sw.js` and `index.html` are
      revalidated, hashed assets are immutable.
- [ ] "Connect and test" succeeds against `/dav/<name>/` with no CORS
      configuration.
- [x] A PUT with a stale `If-Match` gets 412 and leaves the file unchanged.
- [x] A PUT with `If-None-Match: *` on an existing file gets 412.
- [x] A DELETE with a stale `If-Match` gets 412 and the file survives.
- [x] A reader never sees a half-written file while a large PUT is in progress.
- [x] A file replaced on disk by rename, as the bridge does, gets a new ETag.
- [ ] Slate picks up a file the bridge replaced on its next sync.
- [x] Files and folders written over WebDAV are owned by `PUID`/`PGID`.
- [x] A dot-folder is as ordinary as any other over WebDAV: `.backstage/`, where
      Slate keeps its own files, can be made, written, read and listed.
- [ ] The service worker never answers Slate's own `/dav/` requests from its
      cache. A browser tab opened directly at `/dav/` may show the app instead,
      from the service worker's fallback; that only affects the display.
- [x] A MOVE with an `https` destination succeeds behind the proxy, and one
      with an `http` destination without it, with nothing set. A COPY over an
      existing file succeeds. Cross-user moves stay refused either way.
- [ ] Finder can move, rename and copy files through Nginx Proxy Manager.

Access:

- [x] `/` needs no credentials. `/dav/<name>/` without credentials gets 401,
      and with another user's credentials gets 403. `/dav/` gets 403 for
      everyone and lists nothing. A user named `al` cannot reach `alice`.
- [x] No path (`..`, encoded `%2e%2e` or `%2f`, a name in another case,
      `.deleted`) reaches another user's files.
- [x] No MOVE or COPY destination (another user's URL, `..`, an encoded name,
      `/dav/` itself) lets one user write into another's vault.
- [x] A `LOCK` taken by one user does not block another user's file at the
      same path.
- [x] WebDAV responses are sandboxed.
- [x] The logs hold no WebDAV paths, also after a COPY into a folder that does
      not exist, and requests for an unreadable file or folder, a symlink, a
      name that is too long and a malformed address, or when `/dav/` itself is
      spelled another way. `SLATE_LOG_LEVEL=info` shows the paths of the
      failures.

The admin page:

- [x] `/admin/` needs the admin's session; a user's password or session does not
      open it. With no admin password configured, it answers 503.
- [x] Adding a user works at once, with no restart: their folder exists, owned
      by `PUID`/`PGID`, and they can connect. A bad or taken name is refused
      with a message.
- [x] Resetting a password works at once, and the old password is refused at
      once. So does a password the admin types; a short one is refused.
- [x] Removing a user moves their folder to `.deleted/` with nothing erased,
      and their URL answers 403 at once.
- [x] A photo is made square and small, without what the camera wrote in it, and
      only the admin and people in a folder together see it.
- [x] The archive gives back a user, a vault folder and a shared folder, with
      their files. Deleting one asks for its name, takes no path, and leaves
      nothing behind.
- [x] The counts match the folders on disk, and the page shows no file names.
- [x] A change posted from another origin, or without the page's token, is
      refused.
- [x] Concurrent changes all land and leave a valid password file (unit test).
- [x] The CLI makes the same changes as `PUID`/`PGID`.
- [x] A vault folder works for its user at once and is refused to anyone
      else, by MOVE and COPY too. A name with spaces works.
- [x] A removed vault folder is archived, and its URL answers 403, never 404,
      also after a restart, until it is added again. So does one deleted on
      the server. A folder whose name starts the same is not affected.
- [x] The page links to the app, shows the image's version (the same as
      `slate-admin version`) and the free space on the vault volume. A nearly
      full volume shows a warning (unit test).
- [x] The page lists only the admin's vault folders, never a user's own.
- [x] The page's own stylesheet and script are served and allowed; nothing
      inline is.
- [x] A vault's setup code is a PNG for the admin, refused without the admin
      password, and 404 for a user or vault folder that does not exist or was
      removed (unit test). It encodes a link the app reads as same-origin.

Signing in, accounts, devices and `SLATE_URL` (`docker/test/portal.sh`, unless it
says otherwise):

- [x] No page asks with the browser's own dialog. The admin and a user each reach
      their own page from either form, and the admin's password is never checked
      at `/account/`.
- [x] A session opens the pages and nothing Apache guards, however the address is
      written, and Apache's name opens no page. It ends on the server at sign-out,
      with the password, with the user and after its time (unit tests).
- [x] Guessing is stopped after ten tries, and signing in uses none up (unit test).
- [x] An account can be made only while the admin allows it, and never with a name
      that is taken, kept, or has a folder.
- [x] A device that checks in is on its owner's list and the admin's, and on
      nobody else's. Records in a vault are read only if they are small ordinary
      files (unit test).
- [x] With `SLATE_URL` set, the app and the portals opened at another host are sent
      there. WebDAV, Slate's own calls and an installed copy's updates are not. A
      proxy that hides `Host` gets an explanation, not a loop.
- [x] In a browser against the real container, by hand: from making an account to
      a device on the welcome page.
- [ ] The link in Settings opens the browser from an installed Slate on iOS,
      Android, Windows and macOS.
- [ ] The steps on `/account/welcome` are right on a real iPhone and Android phone.

Shared folders (`docker/test/shared.sh`, run by `integration.sh`, unless it says
otherwise):

- [x] One file, stored once, is listed, read and written by each member at their
      own address, and is owned by `PUID`/`PGID`.
- [x] Conditional writes and locks hold between members.
- [x] Moves and copies work into, out of and within one. No MOVE or COPY gets in
      from another vault, or out into one, and a non-member gets 403.
- [x] The folder itself, and any folder above it, cannot be moved, deleted or
      overwritten, with or without a trailing slash.
- [x] A missing placeholder makes that vault answer 403, not a short listing;
      opening the admin page or restarting puts it back.
- [x] One DELETE of the folder leaves it, and only its own user can. The others
      keep every file. The next member becomes the owner, and the last one
      leaving archives it.
- [x] A left place answers 403, and its user can make a folder there.
- [x] Members come and go on the admin page and the CLI with no restart. The
      user's record follows. A folder with something in it is never covered.
- [x] On `/account/` a user creates, invites, accepts, moves and leaves, and
      changes their password; a non-owner cannot invite, and a stranger cannot
      accept.
- [x] With vault folders, `/account/` puts a shared folder in the one chosen,
      warns about one outside them all, and offers nobody another user's (unit
      test).
- [x] Every vault has a record. From Slate, a folder is made and joined beside
      what is there and never over it, and only the owner invites or removes.
- [x] The actions Slate calls are refused without their header or from another
      origin, and a preflight gets no permission.
- [x] Concurrent changes all land, and one Apache refuses leaves no trace (unit
      tests).
- [x] No shared folder's paths appear in the access log.
- [x] In Slate (`src/core/shared.test.ts`): leaving and renaming are one request
      and send no DELETE or move of a note, on either of two devices; offline
      or refused, nothing changes; the record is never sent.
- [x] In a browser against the real container, by hand: Slate marks the folder,
      renames and leaves it with a note open, does nothing offline, and the
      other member keeps every file.
- [ ] Deleting a shared folder in Finder does what *What Slate does* says.

The image:

- [x] No password appears in the logs or in Apache's environment. The password
      files are readable only by their owner.
- [x] Apache runs as `PUID` only. Starting the container as a non-root user
      works.
- [x] The healthcheck reports healthy.
- [x] A bad line in the password file stops the container with a message
      naming it.
- [ ] The image builds and runs on arm64 (built in CI with QEMU; not yet run
      on arm64 hardware).
- [ ] Behind Nginx Proxy Manager with the settings above, the unticked checks
      here pass. Any NPM option that has to be off is named in
      `docker/README.md`.
- [x] No personal data or host paths in the image or its layers: it holds the
      tracked `dist/`, `slate.conf` and `slate-admin`.

## Releases

A release tag (`v*`) builds, tests and publishes
`ghcr.io/<owner>/slate:<version>` and `:latest` from the same commit, for amd64
and arm64, so the image always matches the tagged app.

- The repository has no tags yet, so the first image comes with the first tag.
- A fix to `docker/` alone ships as a new patch tag, even though the app has
  not changed.
- Every Monday the latest tag is rebuilt on a fresh base image, tested and
  republished under the same tags, so Apache and Debian security fixes reach
  the image without waiting for a Slate release. Running the workflow by hand
  does the same.
- A pull request that touches `docker/` or `dist/` is built and tested, never
  published.
- GitHub creates a new container package as private, so it has to be made
  public once, in the package's settings, after the first publish.
