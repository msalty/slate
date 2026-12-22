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

Then open `https://<your address>/admin/`, sign in as `admin`, and add a user.
The page shows their password once, and the address to enter in Slate under
Settings → Sync → WebDAV: `https://<your address>/dav/<name>/`.

| Variable | Meaning |
| --- | --- |
| `SLATE_URL` | Optional. The public HTTPS address, e.g. `https://notes.example.com`, shown to new users on the admin page. Without it the page shows the address it was opened at |
| `ADMIN_PASSWORD_FILE` | A file, usually a Docker secret, holding the admin password |
| `ADMIN_PASSWORD` | The admin password itself, for hosts without secrets. With neither, the admin page is off |
| `PUID`, `PGID` | Who the files belong to, default `1000`. Must match Slate Bridge's when it runs too |
| `SLATE_LOG_LEVEL` | Apache's `LogLevel`. Leave unset; `info` shows more while diagnosing, such as why a file answers 403, including paths |

| Volume | Holds |
| --- | --- |
| `/vault` | One folder per user, and `.deleted/` for removed users' vaults |
| `/config` | `users.htpasswd`, the users' password hashes. Back it up with the vaults |

The container starts as root only long enough to hand those two folders to
`PUID`/`PGID`, then runs Apache as that user. It can also be started as that
user directly (`user: "1000:1000"` in compose) if the folders already belong to
it.

## Users

The admin page lists every user with their vault's file count, size and last
change. It never shows file names. It can add a user (with a generated
password, or one you choose), reset a password (again generated, or one you
type), and remove a user. Removing
moves their vault to `/vault/.deleted/<name>-<date>/`; nothing is erased. To
give a vault back, move its folder to `/vault/<name>` and add the user again.

Each user's card shows their server URL with a copy button. It can also hold
**vault folders**: named folders at the top of their vault, such as `Work` and
`Personal`, each synced by its own Slate vault. In Slate, enter the user's URL
as usual and the folder's name under "Vault folder on the server". A vault
synced with that field empty sees every vault folder as a folder inside it.
Removing a vault folder archives it to `/vault/.deleted/<user>.<folder>-<date>/`
and keeps its address refused until it is added again, so a device still
syncing it stops with an error instead of reading it as empty.

To set up a phone, open "Set up a phone or another device" on the user's card
and scan the code for the vault you want with the phone's camera. Slate opens
with the server, the user and the vault folder filled in; type the password and
press **Connect and test**. The password is never in the code. Each code has a
copy button for its link too, to send to a computer.

The page also shows the image's version and how much space is left on the vault
volume, and warns at the top when it is nearly full. "Open Slate" in the header
opens the app.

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

Add `--password-stdin` to `add` or `reset` to give a password rather than
generate one. Every change takes effect at once, with no restart.

## Behind a reverse proxy

The proxy must:

- **Serve HTTPS.** Slate's service worker (offline use, installing) and its
  encryption need it. Plain `http://` works only on `localhost`.
- **Pass the `Host` header through unchanged.** Caddy, Traefik and Nginx Proxy
  Manager do. Plain nginx needs `proxy_set_header Host $host;`.
- **Allow large uploads.** nginx refuses bodies over 1 MB by default:
  `client_max_body_size 0;` lifts that.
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
  off the internet.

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
