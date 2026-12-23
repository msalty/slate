#!/usr/bin/env bash
# Runs the checks in docs/hosting.md against a real container.
#
#   docker build -f docker/Dockerfile -t slate:test .
#   docker/test/integration.sh slate:test
#
# Needs docker, curl, openssl and python3. Uses ports 18390-18392 and 18395-18400, and temporary folders,
# and removes its containers when it ends.
set -uo pipefail
. "$(dirname "$0")/signin.sh"

IMAGE=${1:-slate:test}
WORK=$(mktemp -d)
NAMES=()
FAILED=0
PASSED=0

cleanup() {
  [ -n "${SHARED:-}" ] && kill "$SHARED" 2>/dev/null
  [ -n "${AI:-}" ] && kill "$AI" 2>/dev/null
  [ -n "${PORTAL:-}" ] && kill "$PORTAL" 2>/dev/null
  for n in "${NAMES[@]}"; do docker rm -f "$n" >/dev/null 2>&1; done
  # The container wrote these as uid 1000; remove them from inside one.
  docker run --rm --entrypoint sh -v "$WORK:/w" "$IMAGE" -c 'rm -rf /w/*' >/dev/null 2>&1
  rm -rf "$WORK"
}
trap cleanup EXIT

ok() { PASSED=$((PASSED + 1)); printf '  ok    %s\n' "$1"; }
bad() { FAILED=$((FAILED + 1)); printf '  FAIL  %s: %s\n' "$1" "$2"; }
expect() { # name want got
  if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "want $2, got $3"; fi
}
code() { curl -s --noproxy '*' -o /dev/null -w '%{http_code}' "$@"; }
header() { # name url [curl args]: prints the response header's value
  local name=$1; shift
  curl -s --noproxy '*' -D - -o /dev/null "$@" | tr -d '\r' | awk -v n="$(echo "$name" | tr A-Z a-z)" -F': ' 'tolower($1)==n {print $2}'
}

# run NAME PORT [docker args]: starts a container and waits until it answers.
run() {
  local name=$1 port=$2; shift 2
  NAMES+=("$name")
  docker rm -f "$name" >/dev/null 2>&1
  docker run -d --name "$name" -p "127.0.0.1:$port:8080" "$@" "$IMAGE" >/dev/null || return 1
  for _ in $(seq 50); do
    [ "$(code "http://127.0.0.1:$port/")" = 200 ] && return 0
    sleep 0.2
  done
  echo "container $name did not answer:"; docker logs "$name" 2>&1 | tail -20
  return 1
}

# The shared folders, the AI relay and signing in each have a container and a script of
# their own, run beside these checks and reported after them.
"$(dirname "$0")/shared.sh" "$IMAGE" >"$WORK/shared.log" 2>&1 &
SHARED=$!
"$(dirname "$0")/ai.sh" "$IMAGE" >"$WORK/ai.log" 2>&1 &
AI=$!
"$(dirname "$0")/portal.sh" "$IMAGE" >"$WORK/portal.log" 2>&1 &
PORTAL=$!

U=http://127.0.0.1:18390
mkdir -p "$WORK/main/vault" "$WORK/main/config"
printf 'admin-password-for-tests\n' >"$WORK/admin"
chmod 644 "$WORK/admin"
run slate-it-main 18390 \
  -e ADMIN_PASSWORD_FILE=/run/secrets/admin -v "$WORK/admin:/run/secrets/admin:ro" \
  -v "$WORK/main/vault:/vault" -v "$WORK/main/config:/config" || exit 1
ADMIN=(-b "$(session "$U" admin admin admin-password-for-tests)")

echo "The admin page"
expect "/admin/ needs a sign-in" 303 "$(code "$U/admin/")"
expect "/admin/ refuses a wrong password" 403 "$(code -H "Origin: $U" -d name=admin -d password=wrong "$U/admin/sign-in")"
expect "/admin/ with the admin password" 200 "$(code "${ADMIN[@]}" "$U/admin/")"
TOKEN=$(curl -s --noproxy '*' "${ADMIN[@]}" "$U/admin/users/new" | grep -o 'name="token" value="[0-9a-f]*"' | head -1 | grep -o '[0-9a-f]\{64\}')
add() { # add NAME [PASSWORD] -> prints the password shown
  local out
  out=$(curl -s --noproxy '*' "${ADMIN[@]}" -H "Origin: $U" --data-urlencode "token=$TOKEN" \
    --data-urlencode "name=$1" --data-urlencode "password=${2:-}" "$U/admin/add")
  if [ -n "${2:-}" ]; then echo "$2"; else echo "$out" | grep -o 'class="secret">[^<]*' | cut -d'>' -f2; fi
}
PW_ALICE=$(add alice)
PW_BOB=$(add bob)
PW_AL=$(add al "a chosen password")
expect "adding a user shows a generated password" 24 "${#PW_ALICE}"
expect "a post from another origin is refused" 403 "$(code "${ADMIN[@]}" -H 'Origin: https://evil.example' --data-urlencode "token=$TOKEN" --data-urlencode name=mallory "$U/admin/add")"
expect "a post without the token is refused" 403 "$(code "${ADMIN[@]}" -H "Origin: $U" --data-urlencode name=mallory "$U/admin/add")"
expect "a bad name is refused with a message" 400 "$(code "${ADMIN[@]}" -H "Origin: $U" --data-urlencode "token=$TOKEN" --data-urlencode name=Mallory "$U/admin/add")"
expect "a taken name is refused with a message" 400 "$(code "${ADMIN[@]}" -H "Origin: $U" --data-urlencode "token=$TOKEN" --data-urlencode name=alice "$U/admin/add")"
expect "a new user's folder is owned by PUID:PGID" "1000:1000" "$(stat -c %u:%g "$WORK/main/vault/alice")"
expect "the password file is readable only by its owner" "600 1000" "$(stat -c '%a %u' "$WORK/main/config/users.htpasswd")"
PROXIED=$(curl -s --noproxy '*' "${ADMIN[@]}" -H 'Host: notes.example.com' -H 'X-Forwarded-Proto: https' -H 'Origin: https://notes.example.com' \
  --data-urlencode "token=$TOKEN" --data-urlencode name=erin "$U/admin/add")
expect "behind a proxy the page shows the https address" 1 "$(echo "$PROXIED" | grep -c 'https://notes.example.com/dav/erin/')"
expect "over plain HTTP it says so" 1 "$(curl -s --noproxy '*' "${ADMIN[@]}" -H "Origin: $U" --data-urlencode "token=$TOKEN" --data-urlencode name=frank "$U/admin/add" | grep -c 'opened over plain HTTP')"
PAGE=$(curl -s --noproxy '*' "${ADMIN[@]}" "$U/admin/")
expect "the admin page links to the app" 1 "$(echo "$PAGE" | grep -c 'href="/" target="_blank" rel="noopener">Open Slate')"
expect "and shows the free space on the vault volume" 1 "$(echo "$PAGE" | grep -c '<b>[0-9.]* [KMGT]\?i\?B</b> free of')"
PAGE=$(curl -s --noproxy '*' "${ADMIN[@]}" "$U/admin/server")
expect "and the image's version" "$(docker exec slate-it-main /opt/slate/slate-admin version)" "$(echo "$PAGE" | tr -d '\n' | grep -o 'Version</span><span class="v plain">[^<]*' | sed 's/.*>//')"
expect "a user's password does not open /admin/" 303 "$(code -u "alice:$PW_ALICE" "$U/admin/")"
A=(-u "alice:$PW_ALICE")
B=(-u "bob:$PW_BOB")

echo "Access"
expect "/ needs no credentials" 200 "$(code "$U/")"
expect "a new user can connect at once, no restart" 207 "$(code "${A[@]}" -X PROPFIND -H 'Depth: 0' "$U/dav/alice/")"
expect "and without the trailing slash" 207 "$(code "${A[@]}" -X PROPFIND -H 'Depth: 1' "$U/dav/alice")"
expect "a vault without credentials gets 401" 401 "$(code -X PROPFIND "$U/dav/alice/")"
expect "a wrong password gets 401" 401 "$(code -u alice:wrong -X PROPFIND "$U/dav/alice/")"
expect "another user's credentials get 403" 403 "$(code "${B[@]}" -X PROPFIND "$U/dav/alice/")"
expect "a user named al cannot reach alice" 403 "$(code -u "al:$PW_AL" -X PROPFIND "$U/dav/alice/")"
expect "/dav/ itself gets 403" 403 "$(code "${A[@]}" -X PROPFIND -H 'Depth: 1' "$U/dav/")"
expect "a name in another case gets 403" 403 "$(code "${A[@]}" -X PROPFIND "$U/dav/Alice/")"
expect ".deleted is unreachable" 403 "$(code "${A[@]}" -X PROPFIND "$U/dav/.deleted/")"
echo bobs >"$WORK/bobs" && curl -s --noproxy '*' "${B[@]}" -T "$WORK/bobs" "$U/dav/bob/b.md" >/dev/null
for p in "/dav/alice/../bob/b.md" "/dav/alice/%2e%2e/bob/b.md" "/dav/alice/..%2fbob/b.md" "/dav/alice/%2e%2e%2fbob/b.md" "/dav/alice/../../vault/bob/b.md"; do
  c=$(code "${A[@]}" --path-as-is "$U$p")
  case $c in 403 | 404 | 400) ok "no way to bob through $p ($c)" ;; *) bad "no way to bob through $p" "got $c" ;; esac
done
for d in "/dav/bob/stolen.md" "/dav/alice/../bob/stolen.md" "/dav/%62ob/stolen.md" "/dav/stolen.md"; do
  echo x | curl -s --noproxy '*' "${A[@]}" -T - "$U/dav/alice/m.md" >/dev/null
  expect "MOVE to $d is refused" 403 "$(code "${A[@]}" -X MOVE -H 'Host: notes.example.com' -H "Destination: https://notes.example.com$d" "$U/dav/alice/m.md")"
  expect "COPY to $d is refused" 403 "$(code "${A[@]}" -X COPY -H 'Host: notes.example.com' -H "Destination: https://notes.example.com$d" "$U/dav/alice/m.md")"
done
expect "and over plain HTTP" 403 "$(code "${A[@]}" -X MOVE -H "Destination: $U/dav/bob/stolen.md" "$U/dav/alice/m.md")"
expect "bob's vault is untouched" "b.md" "$(ls "$WORK/main/vault/bob" | tr '\n' ' ' | xargs)"

echo "Sync"
expect "create with If-None-Match: *" 201 "$(code "${A[@]}" -X PUT -H 'If-None-Match: *' --data-binary 'first' "$U/dav/alice/Note.md")"
expect "create again with If-None-Match: * gets 412" 412 "$(code "${A[@]}" -X PUT -H 'If-None-Match: *' --data-binary 'second' "$U/dav/alice/Note.md")"
sleep 1.1 # past Apache's one-second weak-ETag window
ETAG=$(header ETag "${A[@]}" -I "$U/dav/alice/Note.md")
expect "a stale If-Match PUT gets 412" 412 "$(code "${A[@]}" -X PUT -H 'If-Match: "stale"' --data-binary 'lost' "$U/dav/alice/Note.md")"
expect "and leaves the file unchanged" first "$(cat "$WORK/main/vault/alice/Note.md")"
expect "a current If-Match PUT succeeds" 204 "$(code "${A[@]}" -X PUT -H "If-Match: $ETAG" --data-binary 'second' "$U/dav/alice/Note.md")"
expect "a stale If-Match DELETE gets 412" 412 "$(code "${A[@]}" -X DELETE -H "If-Match: $ETAG" "$U/dav/alice/Note.md")"
expect "and the file survives" second "$(cat "$WORK/main/vault/alice/Note.md")"
expect "MKCOL" 201 "$(code "${A[@]}" -X MKCOL "$U/dav/alice/Notes")"
expect "MKCOL on an existing folder gets 405" 405 "$(code "${A[@]}" -X MKCOL "$U/dav/alice/Notes")"
expect "a PROPFIND of a subfolder without its slash" 207 "$(code "${A[@]}" -X PROPFIND -H 'Depth: 1' "$U/dav/alice/Notes")"
expect "a nested PUT" 201 "$(code "${A[@]}" -X PUT --data-binary 'n' "$U/dav/alice/Notes/Nested%20note.md")"
expect "files written over WebDAV are owned by PUID:PGID" "1000:1000" "$(stat -c %u:%g "$WORK/main/vault/alice/Notes/Nested note.md")"
expect "a MOVE behind an HTTPS proxy, with nothing set" 201 "$(code "${A[@]}" -X MOVE -H 'Host: notes.example.com' -H 'Destination: https://notes.example.com/dav/alice/Moved.md' "$U/dav/alice/Notes/Nested%20note.md")"
expect "a MOVE over plain HTTP" 201 "$(code "${A[@]}" -X MOVE -H "Destination: $U/dav/alice/Moved2.md" "$U/dav/alice/Moved.md")"
expect "a MOVE to another host's https address" 201 "$(code "${A[@]}" -X MOVE -H 'Destination: https://umbrel.local/dav/alice/Moved.md' "$U/dav/alice/Moved2.md")"
echo two | curl -s --noproxy '*' "${A[@]}" -T - "$U/dav/alice/Two.md" >/dev/null
expect "a COPY over an existing file" 204 "$(code "${A[@]}" -X COPY -H 'Host: notes.example.com' -H 'Destination: https://notes.example.com/dav/alice/Two.md' "$U/dav/alice/Moved.md")"
expect "copies the content" n "$(cat "$WORK/main/vault/alice/Two.md")"
# Slate keeps its own files in .backstage/: a dot-folder must be as ordinary as any other.
# It is there from the start, with the record of what is shared (docs/hosting.md).
expect "MKCOL of .backstage, already there" 405 "$(code "${A[@]}" -X MKCOL "$U/dav/alice/.backstage")"
expect "a PUT into .backstage" 201 "$(code "${A[@]}" -X PUT --data-binary '{}' "$U/dav/alice/.backstage/config.json")"
expect "and a GET back" '{}' "$(curl -s --noproxy '*' "${A[@]}" "$U/dav/alice/.backstage/config.json")"
expect "listed by PROPFIND" 1 "$(curl -s --noproxy '*' "${A[@]}" -X PROPFIND -H 'Depth: 1' "$U/dav/alice/.backstage/" | grep -c '/dav/alice/.backstage/config.json<')"

sleep 1.1
BEFORE=$(header ETag "${A[@]}" -I "$U/dav/alice/Two.md")
docker exec -u 1000:1000 slate-it-main sh -c 'printf n > /vault/alice/.bridge-tmp && touch -r /vault/alice/Two.md /vault/alice/.bridge-tmp && mv /vault/alice/.bridge-tmp /vault/alice/Two.md'
sleep 1.1
AFTER=$(header ETag "${A[@]}" -I "$U/dav/alice/Two.md")
if [ -n "$BEFORE" ] && [ "$BEFORE" != "$AFTER" ]; then ok "a file replaced by rename gets a new ETag, even with the same size and time"; else bad "rename changes the ETag" "$BEFORE -> $AFTER"; fi

# A large upload must never be seen half-written.
head -c 4000000 /dev/zero >"$WORK/small" && head -c 30000000 /dev/zero >"$WORK/big"
curl -s --noproxy '*' "${A[@]}" -T "$WORK/small" "$U/dav/alice/big.bin" >/dev/null
curl -s --noproxy '*' "${A[@]}" --limit-rate 10M -T "$WORK/big" "$U/dav/alice/big.bin" >/dev/null &
UPLOAD=$!
SIZES=$(python3 - "$WORK/main/vault/alice/big.bin" "$UPLOAD" <<'EOF'
import os, sys, time
path, pid = sys.argv[1], int(sys.argv[2])
seen = set()
end = time.time() + 15
while time.time() < end:
    try:
        seen.add(os.stat(path).st_size)
    except FileNotFoundError:
        seen.add(-1)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        break
    time.sleep(0.01)
seen.add(os.stat(path).st_size)
print(" ".join(str(s) for s in sorted(seen)))
EOF
)
wait $UPLOAD
expect "a reader sees the old file or the new one, never part of one" "4000000 30000000" "$SIZES"
expect "upload temp files are not listed" 0 "$(curl -s --noproxy '*' "${A[@]}" -X PROPFIND -H 'Depth: 1' "$U/dav/alice/" | grep -c davfs)"

LOCKBODY='<?xml version="1.0"?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockinfo>'
echo bob | curl -s --noproxy '*' "${B[@]}" -T - "$U/dav/bob/Two.md" >/dev/null
expect "alice can LOCK her Two.md" 200 "$(code "${A[@]}" -X LOCK -H 'Content-Type: text/xml' --data "$LOCKBODY" "$U/dav/alice/Two.md")"
expect "her lock does not block bob's Two.md" 204 "$(code "${B[@]}" -X PUT --data-binary b2 "$U/dav/bob/Two.md")"
expect "her lock does block a write without its token" 423 "$(code "${A[@]}" -X PUT --data-binary z "$U/dav/alice/Two.md")"

echo "Headers"
expect "WebDAV responses are sandboxed" "default-src 'none'; sandbox; frame-ancestors 'none'" "$(header Content-Security-Policy "${A[@]}" "$U/dav/alice/Moved.md")"
expect "index.html is revalidated" no-cache "$(header Cache-Control "$U/")"
expect "sw.js is revalidated" no-cache "$(header Cache-Control "$U/sw.js")"
ASSET=$(cd "$(dirname "$0")/../../dist/assets" && ls | head -1)
expect "hashed assets are immutable" "public, max-age=31536000, immutable" "$(header Cache-Control "$U/assets/$ASSET")"
expect "the manifest's type" application/manifest+json "$(header Content-Type "$U/manifest.webmanifest")"
expect "wasm's type" application/wasm "$(header Content-Type "$U/pdfjs/openjpeg.wasm")"
expect "the admin page cannot be framed" 1 "$(header Content-Security-Policy "${ADMIN[@]}" "$U/admin/" | grep -c "frame-ancestors 'none'")"
expect "the admin page is not cached" no-store "$(header Cache-Control "${ADMIN[@]}" "$U/admin/")"

echo "Vault folders"
folder() { # folder ACTION NAME FOLDER [CONFIRM]: posts to the admin page, prints the status
  code "${ADMIN[@]}" -H "Origin: $U" --data-urlencode "token=$TOKEN" --data-urlencode "name=$2" \
    --data-urlencode "folder=$3" --data-urlencode "confirm=${4:-}" "$U/admin/folder/$1"
}
expect "adding a vault folder" 200 "$(folder add alice Work)"
expect "it is made as PUID:PGID" "1000:1000" "$(stat -c %u:%g "$WORK/main/vault/alice/Work")"
expect "alice can sync it" 207 "$(code "${A[@]}" -X PROPFIND -H 'Depth: 0' "$U/dav/alice/Work/")"
expect "bob cannot" 403 "$(code "${B[@]}" -X PROPFIND -H 'Depth: 0' "$U/dav/alice/Work/")"
expect "a folder name with spaces" 200 "$(folder add alice 'My Notes')"
expect "works too" 207 "$(code "${A[@]}" -X PROPFIND -H 'Depth: 0' "$U/dav/alice/My%20Notes/")"
expect "a path as a folder name is refused" 400 "$(folder add alice '../bob')"
expect "a folder for another user's name is refused" 400 "$(folder add nobody Work)"
echo n | curl -s --noproxy '*' "${A[@]}" -T - "$U/dav/alice/inbox.md" >/dev/null
expect "alice can move a note into it" 201 "$(code "${A[@]}" -X MOVE -H "Destination: https://notes.example.com/dav/alice/Work/inbox.md" "$U/dav/alice/inbox.md")"
expect "bob cannot move a note into it" 403 "$(code "${B[@]}" -X MOVE -H "Destination: https://notes.example.com/dav/alice/Work/b.md" "$U/dav/bob/b.md")"
expect "nor alice out of it into bob's" 403 "$(code "${A[@]}" -X MOVE -H "Destination: https://notes.example.com/dav/bob/x.md" "$U/dav/alice/Work/inbox.md")"
expect "a folder named like it is not covered by it" 201 "$(code "${A[@]}" -X MKCOL "$U/dav/alice/Workshop")"
PAGE=$(curl -s --noproxy '*' "${ADMIN[@]}" "$U/admin/user?name=alice")
expect "the admin page lists the folder, with a copy button" 1 "$(echo "$PAGE" | grep -c 'data-copy="My Notes"')"
expect "and does not list folders alice made herself" 0 "$(echo "$PAGE" | grep -c 'Workshop')"
expect "the page's stylesheet is served" 200 "$(code "${ADMIN[@]}" "$U/admin/admin.css")"
expect "and its script" "text/javascript; charset=utf-8" "$(header Content-Type "${ADMIN[@]}" "$U/admin/admin.js")"
expect "the page allows only its own script and style" 1 "$(header Content-Security-Policy "${ADMIN[@]}" "$U/admin/" | grep -c "style-src 'self'; script-src 'self'")"
expect "a vault folder's setup code is a PNG" image/png "$(header Content-Type "${ADMIN[@]}" "$U/admin/qr?name=alice&folder=My%20Notes")"
expect "and needs the admin password" 401 "$(code -u "alice:$PW_ALICE" "$U/admin/qr?name=alice")"
expect "and is not made for a folder that is not a vault folder" 404 "$(code "${ADMIN[@]}" "$U/admin/qr?name=alice&folder=Workshop")"
expect "the page shows it, with its link" 1 "$(echo "$PAGE" | grep -c 'connect=%2Fdav%2Falice%2F&amp;folder=My%20Notes&amp;user=alice')"
expect "removing it needs its name typed" 400 "$(folder remove alice Work work)"
expect "removing it" 200 "$(folder remove alice Work Work)"
expect "its URL then answers 403, never 404" 403 "$(code "${A[@]}" -X PROPFIND -H 'Depth: 1' "$U/dav/alice/Work/")"
expect "and refuses a new folder there" 403 "$(code "${A[@]}" -X MKCOL "$U/dav/alice/Work")"
expect "it is archived, not erased" 1 "$(docker exec -u 1000:1000 slate-it-main sh -c 'ls /vault/.deleted/alice.Work-*/' | grep -c '^inbox.md$')"
expect "the folder named like it still works" 207 "$(code "${A[@]}" -X PROPFIND -H 'Depth: 0' "$U/dav/alice/Workshop/")"
docker exec -u 1000:1000 slate-it-main rm -rf "/vault/alice/My Notes"
expect "a vault folder deleted on the server answers 403, never 404" 403 "$(code "${A[@]}" -X PROPFIND -H 'Depth: 1' "$U/dav/alice/My%20Notes/")"
docker restart slate-it-main >/dev/null
for _ in $(seq 50); do [ "$(code "$U/")" = 200 ] && break; sleep 0.2; done
expect "a restart ends every session" 303 "$(code "${ADMIN[@]}" "$U/admin/")"
ADMIN=(-b "$(session "$U" admin admin admin-password-for-tests)")
TOKEN=$(curl -s --noproxy '*' "${ADMIN[@]}" "$U/admin/users/new" | grep -o 'name="token" value="[0-9a-f]*"' | head -1 | grep -o '[0-9a-f]\{64\}')
expect "after a restart, the removed folder is still refused" 403 "$(code "${A[@]}" -X PROPFIND -H 'Depth: 0' "$U/dav/alice/Work/")"
expect "adding it again" 200 "$(folder add alice Work)"
expect "makes it work again" 207 "$(code "${A[@]}" -X PROPFIND -H 'Depth: 0' "$U/dav/alice/Work/")"
expect "the CLI lists vault folders" 1 "$(docker exec slate-it-main /opt/slate/slate-admin folder list | grep -c '^alice  *Work ')"

echo "Changing users"
NEW=$(curl -s --noproxy '*' "${ADMIN[@]}" -H "Origin: $U" --data-urlencode "token=$TOKEN" --data-urlencode name=bob "$U/admin/reset" | grep -o 'class="secret">[^<]*' | cut -d'>' -f2)
expect "after a reset the old password is refused at once" 401 "$(code "${B[@]}" -X PROPFIND -H 'Depth: 0' "$U/dav/bob/")"
expect "and the new one works at once" 207 "$(code -u "bob:$NEW" -X PROPFIND -H 'Depth: 0' "$U/dav/bob/")"
expect "the reset page offers both ways" 2 "$(curl -s --noproxy '*' "${ADMIN[@]}" "$U/admin/reset?name=bob" | grep -c 'Generate a password\|Set this password')"
expect "a reset with a typed password" 200 "$(code "${ADMIN[@]}" -H "Origin: $U" --data-urlencode "token=$TOKEN" --data-urlencode name=bob --data-urlencode 'password=bob typed this one' "$U/admin/reset")"
expect "the typed password works at once" 207 "$(code -u 'bob:bob typed this one' -X PROPFIND -H 'Depth: 0' "$U/dav/bob/")"
expect "and the generated one no longer does" 401 "$(code -u "bob:$NEW" -X PROPFIND -H 'Depth: 0' "$U/dav/bob/")"
expect "a typed password that is too short is refused" 400 "$(code "${ADMIN[@]}" -H "Origin: $U" --data-urlencode "token=$TOKEN" --data-urlencode name=bob --data-urlencode 'password=short' "$U/admin/reset")"
NEW='bob typed this one'
OVERVIEW=$(curl -s --noproxy '*' "${ADMIN[@]}" "$U/admin/" "$U/admin/users" "$U/admin/user?name=alice")
if echo "$OVERVIEW" | grep -q 'Moved.md\|Two.md\|big.bin'; then bad "the admin page shows no file names" "it does"; else ok "the admin page shows no file names"; fi
WANT=$(find "$WORK/main/vault/alice" -type f ! -name '.davfs.tmp*' ! -name shared-folders.json | wc -l | xargs)
expect "the admin page counts alice's files" 1 "$(echo "$OVERVIEW" | grep -c "<p class=\"meta\">$WANT files")"
expect "searching finds her, and hides bob" "0 1" "$(curl -s --noproxy '*' "${ADMIN[@]}" "$U/admin/users?q=ali" | grep -o 'id="user-[^>]*>' | awk '/user-alice/ {a = / hidden>/} /user-bob/ {b = / hidden>/} END {print a+0, b+0}')"
expect "removing alice" 200 "$(code "${ADMIN[@]}" -H "Origin: $U" --data-urlencode "token=$TOKEN" --data-urlencode name=alice --data-urlencode confirm=alice "$U/admin/remove")"
expect "her URL then answers 403, never 404" 403 "$(code "${A[@]}" -X PROPFIND -H 'Depth: 1' "$U/dav/alice/")"
expect "and so does her vault folder's" 403 "$(code "${A[@]}" -X PROPFIND -H 'Depth: 1' "$U/dav/alice/Work/")"
# .deleted/ is private to PUID, so it is read from inside the container: the
# test may not run as root or as uid 1000.
expect "her vault is archived, not erased" 1 "$(docker exec -u 1000:1000 slate-it-main ls /vault/.deleted | grep -c '^alice-')"
expect "with its files" 2 "$(docker exec -u 1000:1000 slate-it-main sh -c 'ls /vault/.deleted/alice-*/' | grep -c 'Moved.md\|Two.md')"
expect ".deleted/ is private to PUID" "700 1000" "$(docker exec slate-it-main stat -c '%a %u' /vault/.deleted)"
expect "bob still works" 207 "$(code -u "bob:$NEW" -X PROPFIND -H 'Depth: 0' "$U/dav/bob/")"
expect "the CLI adds a user" 0 "$(docker exec slate-it-main /opt/slate/slate-admin user add carol >/dev/null; echo $?)"
expect "as PUID:PGID, though docker exec runs as root" "1000:1000" "$(stat -c %u:%g "$WORK/main/vault/carol")"
expect "and carol can connect at once" 207 "$(code -u "carol:$(docker exec slate-it-main /opt/slate/slate-admin user reset carol | grep -o '[a-z0-9-]\{24\}$')" -X PROPFIND -H 'Depth: 0' "$U/dav/carol/")"
expect "the CLI lists users" 1 "$(docker exec slate-it-main /opt/slate/slate-admin user list | grep -c '^carol ')"
expect "the CLI refuses a bad name" 1 "$(docker exec slate-it-main /opt/slate/slate-admin user add 'Bad Name' >/dev/null 2>&1; echo $?)"

echo "Logs and secrets"
# Requests that fail in ways Apache reports with a path. Every name starts with
# "Hidden", which must reach the logs only when SLATE_LOG_LEVEL asks for more.
failures() { # failures CONTAINER URL USER PASSWORD: USER's vault must hold a.md
  local who=(-u "$3:$4") dav="$2/dav/$3" on="$1:"
  docker exec -u 1000:1000 "$1" sh -c "cd /vault/$3 && echo x >Hidden-file.md && chmod 000 Hidden-file.md \
    && mkdir Hidden-folder && chmod 000 Hidden-folder && ln -s /etc/hostname Hidden-link.md"
  # Logged without the request, so LogLevel does not cover it (see httpdArgs).
  expect "$on a COPY into a folder that does not exist" 409 "$(code "${who[@]}" -X COPY -H "Destination: $dav/Hidden-nowhere/a.md" "$dav/a.md")"
  expect "$on an unreadable file" 403 "$(code "${who[@]}" "$dav/Hidden-file.md")"
  expect "$on a file in an unreadable folder" 403 "$(code "${who[@]}" "$dav/Hidden-folder/a.md")"
  expect "$on a symlink" 403 "$(code "${who[@]}" "$dav/Hidden-link.md")"
  expect "$on a name that is too long" 403 "$(code "${who[@]}" "$dav/Hidden-long$(printf 'g%.0s' $(seq 300)).md")"
  expect "$on a malformed address" 400 "$(code "${who[@]}" "$dav/Hidden-bad%zz.md")"
}
# Other ways to write /dav/, which the access log must recognise too.
for p in /%64av/bob //dav/bob /x/../dav/bob /DAV/bob; do
  curl -s --noproxy '*' --path-as-is -o /dev/null -u "bob:$NEW" "$U$p/Hidden-spelling.md"
  curl -s --noproxy '*' --path-as-is -o /dev/null -u "bob:$NEW" "$U$p/Hidden-spelling%zz.md"
done
curl -s --noproxy '*' -o /dev/null "$U/no-such-app-file.js"
echo n | curl -s --noproxy '*' -u "bob:$NEW" -T - "$U/dav/bob/a.md" >/dev/null
failures slate-it-main "$U" bob "$NEW"
mkdir -p "$WORK/info/vault" "$WORK/info/config"
run slate-it-info 18391 -e SLATE_LOG_LEVEL=info -v "$WORK/info/vault:/vault" -v "$WORK/info/config:/config" || exit 1
PW_DAVE=$(docker exec slate-it-info /opt/slate/slate-admin user add dave | grep -o '[a-z0-9-]\{24\}$')
for _ in $(seq 50); do [ "$(code -u "dave:$PW_DAVE" -X PUT --data-binary n http://127.0.0.1:18391/dav/dave/a.md)" = 201 ] && break; sleep 0.2; done
failures slate-it-info http://127.0.0.1:18391 dave "$PW_DAVE"
sleep 0.5 # for docker to collect the lines
INFO=$(docker logs slate-it-info 2>&1)
for n in nowhere file folder link long bad; do
  if echo "$INFO" | grep -q ":error\].*Hidden-$n"; then ok "SLATE_LOG_LEVEL=info shows Hidden-$n"; else bad "SLATE_LOG_LEVEL=info shows Hidden-$n" "it does not"; fi
done
docker rm -f slate-it-info >/dev/null
LOGS=$(docker logs slate-it-main 2>&1)
if echo "$LOGS" | grep -q 'Note.md\|Moved.md\|Nested\|Two.md\|stolen\|Hidden'; then bad "the logs hold no WebDAV paths" "$(echo "$LOGS" | grep -m3 'Note.md\|Moved.md\|Nested\|Two.md\|stolen\|Hidden')"; else ok "the logs hold no WebDAV paths"; fi
expect "app requests are logged with their path, once" 1 "$(echo "$LOGS" | grep -c '"GET /no-such-app-file.js ')"
expect "the healthcheck is not in the access log" 0 "$(echo "$LOGS" | grep -c '127.0.0.1 - ')"
if echo "$LOGS" | grep -q 'admin-password-for-tests'; then bad "the logs hold no admin password" "they do"; else ok "the logs hold no admin password"; fi
expect "Apache runs as uid 1000 only" "1000" "$(docker exec slate-it-main sh -c 'for p in /proc/[0-9]*; do [ "$(cat $p/comm)" = httpd ] && stat -c %u $p; done' | sort -u | xargs)"
for _ in $(seq 30); do
  [ "$(docker inspect -f '{{.State.Health.Status}}' slate-it-main)" = healthy ] && break
  sleep 1
done
expect "the healthcheck reports healthy" healthy "$(docker inspect -f '{{.State.Health.Status}}' slate-it-main)"

echo "Other ways to start"
run slate-it-envpw 18391 -e ADMIN_PASSWORD=env-password-for-tests -v "$WORK/main/vault:/vault" -v "$WORK/main/config:/config" || exit 1
expect "ADMIN_PASSWORD works" 200 "$(code -b "$(session http://127.0.0.1:18391 admin admin env-password-for-tests)" "http://127.0.0.1:18391/admin/")"
expect "and is not passed on to Apache" "PUID=1000 0" "$(docker exec -u 1000:1000 slate-it-envpw sh -c 'tr "\0" "\n" < /proc/1/environ > /tmp/e; echo "$(grep ^PUID= /tmp/e) $(grep -c ADMIN_PASSWORD /tmp/e)"')"
docker rm -f slate-it-envpw >/dev/null

mkdir -p "$WORK/nonroot/vault" "$WORK/nonroot/config"
docker run --rm --entrypoint chown -v "$WORK/nonroot:/w" "$IMAGE" -R 1000:1000 /w
run slate-it-nonroot 18392 --user 1000:1000 -v "$WORK/nonroot/vault:/vault" -v "$WORK/nonroot/config:/config" || exit 1
expect "starting as a non-root user works" 200 "$(code http://127.0.0.1:18392/)"
expect "with no admin password the admin page answers 503" 503 "$(code http://127.0.0.1:18392/admin/)"
docker rm -f slate-it-nonroot >/dev/null

mkdir -p "$WORK/badname/config"
printf 'Bad Name:x\n' >"$WORK/badname/config/users.htpasswd"
NAMES+=(slate-it-bad)
docker run -d --name slate-it-bad -v "$WORK/badname/config:/config" "$IMAGE" >/dev/null
sleep 2
expect "a bad line in the password file stops the container" exited "$(docker inspect -f '{{.State.Status}}' slate-it-bad)"
expect "with a message naming the line" 1 "$(docker logs slate-it-bad 2>&1 | grep -c 'line 1')"

echo
echo "Shared folders"
wait "$SHARED" || FAILED=$((FAILED + 1))
cat "$WORK/shared.log"

echo
echo "The AI relay"
wait "$AI" || FAILED=$((FAILED + 1))
cat "$WORK/ai.log"

echo
echo "Signing in, accounts, devices and SLATE_URL"
wait "$PORTAL" || FAILED=$((FAILED + 1))
cat "$WORK/portal.log"

echo
echo "$PASSED passed, $FAILED failed, not counting the totals of the scripts above"
[ "$FAILED" = 0 ]
