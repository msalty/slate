#!/usr/bin/env bash
# Runs the shared-folder checks in docs/hosting.md against a real container.
# integration.sh runs this beside its own checks; it also runs on its own:
#
#   docker/test/shared.sh slate:test
#
# Needs docker, curl and python3. Uses port 18395 and a temporary folder, and
# removes its container when it ends.
set -uo pipefail
. "$(dirname "$0")/signin.sh"

IMAGE=${1:-slate:test}
C=slate-it-shared
U=http://127.0.0.1:18395
WORK=$(mktemp -d)
FAILED=0
PASSED=0

cleanup() {
  docker rm -f "$C" >/dev/null 2>&1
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
body() { curl -s --noproxy '*' "$@"; }
etag() { body -D - -o /dev/null -I "$@" | tr -d '\r' | awk -F': ' 'tolower($1)=="etag" {print $2}'; }
hrefs() { body -X PROPFIND -H 'Depth: 1' "$@" | grep -o '<D:href>[^<]*' | cut -d'>' -f2 | sort | xargs; }
inside() { docker exec -u 1000:1000 "$C" "$@"; }
admin() { docker exec "$C" /opt/slate/slate-admin "$@"; }
user() { printf '%s-password-for-tests\n' "$1" | docker exec -i "$C" /opt/slate/slate-admin user add "$1" --password-stdin >/dev/null; }

mkdir -p "$WORK/vault" "$WORK/config"
docker rm -f "$C" >/dev/null 2>&1
docker run -d --name "$C" -p 127.0.0.1:18395:8080 -e ADMIN_PASSWORD=admin-password-for-tests \
  -v "$WORK/vault:/vault" -v "$WORK/config:/config" "$IMAGE" >/dev/null || exit 1
for _ in $(seq 50); do [ "$(code "$U/")" = 200 ] && break; sleep 0.2; done
for n in alice bob carol; do user "$n"; done
# The password for WebDAV and what Slate calls, and a session for the pages.
declare -A CK
for n in alice bob carol; do CK[$n]=$(session "$U" account "$n" "$n-password-for-tests"); done
A=(-u alice:alice-password-for-tests -b "${CK[alice]}")
B=(-u bob:bob-password-for-tests -b "${CK[bob]}")
K=(-u carol:carol-password-for-tests -b "${CK[carol]}")
ADMIN=(-b "$(session "$U" admin admin admin-password-for-tests)")
FA=$U/dav/alice/Shared/Family
FB=$U/dav/bob/Shared/Family

expect "the CLI shares a folder" 0 "$(admin shared add Family alice bob >/dev/null; echo $?)"

echo "One folder in two vaults"
expect "alice creates a note in it" 201 "$(code "${A[@]}" -X PUT -H 'If-None-Match: *' --data-binary first "$FA/Plan.md")"
expect "it is stored once, in .spaces" first "$(inside cat /vault/.spaces/family/Plan.md)"
expect "owned by PUID:PGID" 1000:1000 "$(stat -c %u:%g "$WORK/vault/.spaces/family/Plan.md" 2>/dev/null || docker exec "$C" stat -c %u:%g /vault/.spaces/family/Plan.md)"
expect "alice's Shared/ lists it, under her address" "/dav/alice/Shared/ /dav/alice/Shared/Family/" "$(hrefs "${A[@]}" "$U/dav/alice/Shared/")"
expect "and its files" "/dav/alice/Shared/Family/ /dav/alice/Shared/Family/Plan.md" "$(hrefs "${A[@]}" "$FA/")"
expect "bob's Shared/ lists it, under his" "/dav/bob/Shared/ /dav/bob/Shared/Family/" "$(hrefs "${B[@]}" "$U/dav/bob/Shared/")"
expect "and its files" "/dav/bob/Shared/Family/ /dav/bob/Shared/Family/Plan.md" "$(hrefs "${B[@]}" "$FB/")"
expect "bob reads what alice wrote" first "$(body "${B[@]}" "$FB/Plan.md")"
expect "bob makes a folder in it" 201 "$(code "${B[@]}" -X MKCOL "$FB/Trips")"
expect "and writes in that" 201 "$(code "${B[@]}" -T "$0" "$FB/Trips/a%20b.md")"
expect "alice lists it" "/dav/alice/Shared/Family/Trips/ /dav/alice/Shared/Family/Trips/a%20b.md" "$(hrefs "${A[@]}" "$FA/Trips/")"
expect "bob's files are owned by PUID:PGID too" 1000:1000 "$(docker exec "$C" stat -c %u:%g '/vault/.spaces/family/Trips/a b.md')"
expect "a file in Shared/ itself stays alice's own" 201 "$(code "${A[@]}" -T "$0" "$U/dav/alice/Shared/mine.md")"
expect "and bob does not see it" 404 "$(code "${B[@]}" "$U/dav/bob/Shared/mine.md")"

echo "Conditional writes across the two addresses"
sleep 1.1 # past Apache's one-second weak-ETag window
E=$(etag "${A[@]}" "$FA/Plan.md")
expect "both addresses give one ETag" "$E" "$(etag "${B[@]}" "$FB/Plan.md")"
expect "bob cannot create what alice made" 412 "$(code "${B[@]}" -X PUT -H 'If-None-Match: *' --data-binary x "$FB/Plan.md")"
expect "alice writes with the current ETag" 204 "$(code "${A[@]}" -X PUT -H "If-Match: $E" --data-binary second "$FA/Plan.md")"
expect "bob's stale If-Match PUT gets 412" 412 "$(code "${B[@]}" -X PUT -H "If-Match: $E" --data-binary lost "$FB/Plan.md")"
expect "bob's stale If-Match DELETE gets 412" 412 "$(code "${B[@]}" -X DELETE -H "If-Match: $E" "$FB/Plan.md")"
expect "and alice's text stands" second "$(body "${A[@]}" "$FA/Plan.md")"

echo "Moves and copies"
dest() { printf 'Destination: https://notes.example.com%s' "$1"; }
code "${A[@]}" -X MKCOL "$U/dav/alice/Notes" >/dev/null
echo x | code "${A[@]}" -T - "$U/dav/alice/Notes/x.md" >/dev/null
expect "a COPY into it" 201 "$(code "${A[@]}" -X COPY -H "$(dest /dav/alice/Shared/Family/copy.md)" "$U/dav/alice/Notes/x.md")"
expect "a MOVE into it" 201 "$(code "${A[@]}" -X MOVE -H "$(dest /dav/alice/Shared/Family/x.md)" "$U/dav/alice/Notes/x.md")"
expect "bob has it" x "$(body "${B[@]}" "$FB/x.md")"
expect "a MOVE back out" 201 "$(code "${A[@]}" -X MOVE -H "$(dest /dav/alice/Notes/x.md)" "$FA/x.md")"
expect "bob no longer has it" 404 "$(code "${B[@]}" "$FB/x.md")"
expect "a COPY out" 201 "$(code "${A[@]}" -X COPY -H "$(dest /dav/alice/Notes/c2.md)" "$FA/copy.md")"
expect "a MOVE within it" 201 "$(code "${B[@]}" -X MOVE -H "$(dest /dav/bob/Shared/Family/Trips/copy.md)" "$FB/copy.md")"

echo "Nobody else gets in"
expect "carol gets 403 at the folder's name in her vault" 403 "$(code "${K[@]}" -X PROPFIND -H 'Depth: 1' "$U/dav/carol/Shared/Family/")"
expect "and for a file in it" 403 "$(code "${K[@]}" "$U/dav/carol/Shared/Family/Plan.md")"
for p in /dav/alice/Shared/Family/Plan.md /dav/bob/Shared/Family/Plan.md /dav/carol/../alice/Shared/Family/Plan.md \
  /dav/carol/%2e%2e/alice/Shared/Family/Plan.md /dav/carol/..%2falice/Shared/Family/Plan.md /dav/alice/Shared/%46amily/Plan.md \
  /dav/alice//Shared//Family//Plan.md /dav/.spaces/family/Plan.md /dav/%2espaces/family/Plan.md /dav/carol/../.spaces/family/Plan.md \
  /dav/carol/../../vault/.spaces/family/Plan.md /.spaces/family/Plan.md /vault/.spaces/family/Plan.md /dav/carol/.spaces/family/Plan.md; do
  c=$(code "${K[@]}" --path-as-is "$U$p")
  case $c in 403 | 404 | 400) ok "carol: $p ($c)" ;; *) bad "carol: $p" "got $c" ;; esac
done
for p in /dav/.spaces/ /dav/.spaces/family/ /dav/alice/.spaces/family/ /dav/alice/../.spaces/family/; do
  c=$(code "${A[@]}" --path-as-is -X PROPFIND -H 'Depth: 0' "$U$p")
  case $c in 403 | 404) ok ".spaces has no address, even for a member: $p ($c)" ;; *) bad ".spaces at $p" "got $c" ;; esac
done
echo c | code "${K[@]}" -T - "$U/dav/carol/c.md" >/dev/null
for m in MOVE COPY; do
  for d in /dav/alice/Shared/Family/c.md /dav/bob/Shared/Family/c.md /dav/carol/../alice/Shared/Family/c.md /dav/alice/Shared/%46amily/c.md /dav/.spaces/family/c.md; do
    expect "carol: $m to $d is refused" 403 "$(code "${K[@]}" -X $m -H "$(dest $d)" "$U/dav/carol/c.md")"
  done
  expect "carol: $m to the folder's name in her own vault is refused" 403 "$(code "${K[@]}" -X $m -H "$(dest /dav/carol/Shared/Family/c.md)" "$U/dav/carol/c.md")"
  expect "alice: $m to bob's address of the same folder is refused" 403 "$(code "${A[@]}" -X $m -H "$(dest /dav/bob/Shared/Family/c.md)" "$FA/Plan.md")"
  expect "alice: $m from the shared folder into bob's vault is refused" 403 "$(code "${A[@]}" -X $m -H "$(dest /dav/bob/c.md)" "$FA/Plan.md")"
done
expect "nothing of carol's got in" 0 "$(inside find /vault/.spaces -name c.md | wc -l | xargs)"

echo "The folder itself is protected"
FILES=$(inside find /vault/.spaces/family -type f | wc -l | xargs)
for s in "" / // /.; do
  expect "MOVE Shared/Family$s is refused" 403 "$(code "${A[@]}" --path-as-is -X MOVE -H "$(dest /dav/alice/Stolen)" "$FA$s")"
  for m in MOVE COPY; do
    for h in F T; do
      expect "$m over Shared/Family$s, Overwrite $h, is refused" 403 "$(code "${A[@]}" -X $m -H "Overwrite: $h" -H "$(dest "/dav/alice/Shared/Family$s")" "$U/dav/alice/Notes")"
      expect "$m of its own content over it is refused" 403 "$(code "${A[@]}" -X $m -H "Overwrite: $h" -H "$(dest "/dav/alice/Shared/Family$s")" "$FA/Trips")"
    done
  done
done
for p in Shared Shared/ ""; do
  expect "DELETE of the folder above it (/$p) is refused" 403 "$(code "${A[@]}" -X DELETE "$U/dav/alice/$p")"
  expect "MOVE of it" 403 "$(code "${A[@]}" -X MOVE -H "$(dest /dav/alice/Other)" "$U/dav/alice/$p")"
  expect "MOVE over it" 403 "$(code "${A[@]}" -X MOVE -H 'Overwrite: T' -H "$(dest "/dav/alice/$p")" "$U/dav/alice/Notes")"
  expect "COPY over it" 403 "$(code "${A[@]}" -X COPY -H 'Overwrite: T' -H "$(dest "/dav/alice/$p")" "$U/dav/alice/Notes")"
done
expect "every file is still there" "$FILES" "$(inside find /vault/.spaces/family -type f | wc -l | xargs)"
expect "a file in it can be deleted as usual" 204 "$(code "${B[@]}" -X DELETE "$FB/Trips/copy.md")"
expect "and a folder in it" 204 "$(code "${B[@]}" -X DELETE "$FB/Trips/")"

echo "A missing placeholder"
inside rmdir /vault/alice/Shared/Family
expect "alice's listing is refused, not short of a folder" 403 "$(code "${A[@]}" -X PROPFIND -H 'Depth: 1' "$U/dav/alice/")"
expect "and Shared/" 403 "$(code "${A[@]}" -X PROPFIND -H 'Depth: 1' "$U/dav/alice/Shared/")"
expect "and the folder" 403 "$(code "${A[@]}" -X PROPFIND -H 'Depth: 1' "$FA/")"
expect "bob is not affected" 207 "$(code "${B[@]}" -X PROPFIND -H 'Depth: 1' "$FB/")"
code "${ADMIN[@]}" "$U/admin/" >/dev/null
expect "opening the admin page puts it back" 207 "$(code "${A[@]}" -X PROPFIND -H 'Depth: 1' "$FA/")"
inside mv /vault/.spaces/family /vault/.spaces/family.away
expect "the shared files missing on the server answer 403, never 404" 403 "$(code "${A[@]}" -X PROPFIND -H 'Depth: 1' "$FA/")"
inside mv /vault/.spaces/family.away /vault/.spaces/family

echo "Locks"
LOCKBODY='<?xml version="1.0"?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockinfo>'
LOCK=$(body -D - -o /dev/null "${A[@]}" -X LOCK -H 'Content-Type: text/xml' --data "$LOCKBODY" "$FA/Plan.md" | tr -d '\r' | awk -F': ' 'tolower($1)=="lock-token" {print $2}')
expect "alice's lock blocks bob's write to the same file" 423 "$(code "${B[@]}" -X PUT --data-binary z "$FB/Plan.md")"
expect "alice writes with her token" 204 "$(code "${A[@]}" -X PUT -H "If: ($LOCK)" --data-binary third "$FA/Plan.md")"
expect "alice unlocks" 204 "$(code "${A[@]}" -X UNLOCK -H "Lock-Token: $LOCK" "$FA/Plan.md")"
expect "and bob can write" 204 "$(code "${B[@]}" -X PUT --data-binary fourth "$FB/Plan.md")"

echo "The admin page"
token() { grep -o 'name="token" value="[0-9a-f]*"' | head -1 | grep -o '[0-9a-f]\{64\}'; }
TOKEN=$(body "${ADMIN[@]}" "$U/admin/shared/new" | token)
adminpost() { # ACTION [field=value...]
  local action=$1 args=(); shift
  for f in "$@"; do args+=(--data-urlencode "$f"); done
  code "${ADMIN[@]}" -H "Origin: $U" --data-urlencode "token=$TOKEN" "${args[@]}" "$U/admin/shared/$action"
}
record() { inside cat "/vault/$1/.backstage/shared-folders.json"; }
field() { python3 -c 'import json,sys; r=json.load(sys.stdin); print(eval(sys.argv[1]))' "$1"; }
expect "adding carol" 303 "$(adminpost member-add id=family user=carol)"
expect "she has the files at once, no restart" fourth "$(body "${K[@]}" "$U/dav/carol/Shared/Family/Plan.md")"
expect "and sees the folder in her own vault" 1 "$(hrefs "${K[@]}" "$U/dav/carol/Shared/" | grep -c '/dav/carol/Shared/Family/')"
expect "her record, through her own address" "Family Shared/Family alice alice,bob,carol" \
  "$(body "${K[@]}" "$U/dav/carol/.backstage/shared-folders.json" | field '" ".join([r["folders"][0][k] for k in ("name","path","owner")]+[",".join(r["folders"][0]["members"])])')"
PAGE=$(body "${ADMIN[@]}" "$U/admin/shared" "$U/admin/share?id=family")
expect "the page shows it" 1 "$(echo "$PAGE" | grep -c 'id="shared-family"')"
expect "and no file names" 0 "$(echo "$PAGE" | grep -c 'Plan\|Trips')"
expect "a post from another origin is refused" 403 "$(code "${ADMIN[@]}" -H 'Origin: https://evil.example' --data-urlencode "token=$TOKEN" --data-urlencode id=family --data-urlencode user=bob "$U/admin/shared/member-remove")"
inside mkdir -p /vault/carol/Shared/Taken/x
expect "it will not hide a member's own folder" 400 "$(adminpost create folder=Taken member=alice member=carol)"
expect "and then gives it to nobody" 403 "$(code "${A[@]}" -X PROPFIND -H 'Depth: 0' "$U/dav/alice/Shared/Taken/" | sed 's/404/403/')"
expect "a name with spaces" 303 "$(adminpost create 'folder=Our Trips' member=alice member=bob)"
expect "a write in it" 201 "$(code "${A[@]}" -T "$0" "$U/dav/alice/Shared/Our%20Trips/t.md")"
expect "is there for bob" 200 "$(code "${B[@]}" "$U/dav/bob/Shared/Our%20Trips/t.md")"
expect "removing carol" 303 "$(adminpost member-remove id=family user=carol)"
expect "her Shared/ no longer lists it" 0 "$(hrefs "${K[@]}" "$U/dav/carol/Shared/" | grep -c Family)"
expect "its address answers 403, never 404" 403 "$(code "${K[@]}" -X PROPFIND -H 'Depth: 1' "$U/dav/carol/Shared/Family/")"
expect "her record is empty" 0 "$(record carol | field 'len(r["folders"])')"
expect "she can make a folder of that name herself" 201 "$(code "${K[@]}" -X MKCOL "$U/dav/carol/Shared/Family")"
expect "which is her own" 201 "$(code "${K[@]}" -X PUT --data-binary hers "$U/dav/carol/Shared/Family/Plan.md")"
expect "and touches nobody else's" fourth "$(body "${A[@]}" "$FA/Plan.md")"

echo "Leaving with one DELETE"
FILES=$(inside find /vault/.spaces -type f | wc -l | xargs)
expect "without credentials" 401 "$(code -X DELETE "$FA/")"
for d in "$FA" "$FA/" "$U/dav/bob/../alice/Shared/Family/" "$U/account/dav-leave/alice/family"; do
  expect "bob cannot take alice out (${d#"$U"})" 403 "$(code "${B[@]}" --path-as-is -X DELETE "$d")"
done
expect "alice is still in" 207 "$(code "${A[@]}" -X PROPFIND -H 'Depth: 1' "$FA/")"
expect "alice leaves, with the slash" 204 "$(code "${A[@]}" -X DELETE "$FA/")"
expect "her Shared/ no longer lists it" 0 "$(hrefs "${A[@]}" "$U/dav/alice/Shared/" | grep -c Family)"
expect "her own files in Shared/ stay" 200 "$(code "${A[@]}" "$U/dav/alice/Shared/mine.md")"
expect "bob keeps everything" fourth "$(body "${B[@]}" "$FB/Plan.md")"
expect "and now owns it" bob "$(record bob | field '[f["owner"] for f in r["folders"] if f["id"]=="family"][0]')"
expect "nothing in .spaces changed" "$FILES" "$(inside find /vault/.spaces -type f | wc -l | xargs)"
expect "a second DELETE does nothing" 403 "$(code "${A[@]}" -X DELETE "$FA/")"
expect "bob, the last, leaves without the slash" 204 "$(code "${B[@]}" -X DELETE "$FB")"
expect "it is archived, not erased" fourth "$(inside sh -c 'cat /vault/.deleted/space.family-*/Plan.md')"
expect "alice's old address answers 403" 403 "$(code "${A[@]}" -X PROPFIND -H 'Depth: 1' "$FA/")"
expect "and so does bob's" 403 "$(code "${B[@]}" -X PROPFIND -H 'Depth: 1' "$FB/")"

echo "The account page"
expect "/account/ needs a sign-in" 303 "$(code "$U/account/")"
expect "the admin does not open it" 303 "$(code "${ADMIN[@]}" "$U/account/")"
expect "a user's does not open /admin/ through it" 303 "$(code "${A[@]}" --path-as-is "$U/account/../admin/")"
expect "a user's password opens it" 200 "$(code "${A[@]}" "$U/account/")"
expect "her setup code is a PNG" image/png "$(body -o /dev/null -w '%{content_type}' "${A[@]}" "$U/account/qr")"
expect "it cannot be framed, and runs nothing inline" 1 "$(body -D - -o /dev/null "${A[@]}" "$U/account/" | grep -c "style-src 'self'; script-src 'self'.*frame-ancestors 'none'")"
expect "its script is served" 200 "$(code "${A[@]}" "$U/account/account.js")"
declare -A TOK
for n in alice bob carol; do TOK[$n]=$(body -b "${CK[$n]}" "$U/account/profile" | token); done
me() { # USER ACTION [field=value...]
  local n=$1 action=$2 args=(); shift 2
  for f in "$@"; do args+=(--data-urlencode "$f"); done
  code -b "${CK[$n]}" -H "Origin: $U" --data-urlencode "token=${TOK[$n]}" "${args[@]}" "$U/account/$action"
}
expect "alice creates a shared folder" 303 "$(me alice create folder=Home)"
expect "and invites bob" 303 "$(me alice invite id=home user=bob)"
expect "nothing is in his vault yet" 403 "$(code "${B[@]}" -X PROPFIND -H 'Depth: 1' "$U/dav/bob/Shared/Home/")"
expect "he sees the invitation" 1 "$(body "${B[@]}" "$U/account/" | grep -c 'alice wants to share Home with you')"
expect "carol does not" 0 "$(body "${K[@]}" "$U/account/" "$U/account/shared" "$U/account/share?id=home" | grep -c Home)"
expect "and cannot accept it" 400 "$(me carol accept id=home path=Shared/Home)"
expect "bob accepts, choosing where it goes" 303 "$(me bob accept id=home path=Team/Home)"
expect "alice writes" 201 "$(code "${A[@]}" -X PUT --data-binary hello "$U/dav/alice/Shared/Home/h.md")"
expect "bob reads it at his own place" hello "$(body "${B[@]}" "$U/dav/bob/Team/Home/h.md")"
expect "bob cannot invite" 400 "$(me bob invite id=home user=carol)"
expect "a form with another user's token is refused" 403 "$(code "${B[@]}" -H "Origin: $U" --data-urlencode "token=${TOK[alice]}" --data-urlencode id=home "$U/account/leave")"

echo "The actions Slate calls"
api() { # USER ACTION BODY [curl args]
  local n=$1 action=$2 json=$3; shift 3
  body -w ' %{http_code}' -u "$n:$n-password-for-tests" -H "Origin: $U" -H 'X-Slate-Action: 1' -H 'Content-Type: application/json' --data "$json" "$@" "$U/account/api/$action" | tr -d '\n'
}
expect "without the header it is refused" 403 "$(code "${B[@]}" -H "Origin: $U" --data '{"id":"home"}' "$U/account/api/leave")"
expect "with its whole answer, at once" "forbidden 0" "$(body -m 4 -w ' %{exitcode}' "${B[@]}" -H "Origin: $U" --data '{"id":"home"}' "$U/account/api/leave" | tr -d '\n' | sed 's/.*"error":"\([a-z]*\)".* \([0-9]*\)$/\1 \2/')"
expect "from another origin too" 403 "$(code "${B[@]}" -H 'Origin: https://evil.example' -H 'X-Slate-Action: 1' --data '{"id":"home"}' "$U/account/api/leave")"
PRE=$(body -D - -o /dev/null -X OPTIONS -H 'Origin: https://evil.example' -H 'Access-Control-Request-Method: POST' -H 'Access-Control-Request-Headers: x-slate-action' "$U/account/api/leave")
expect "a browser's preflight gets no permission" "1 0" "$(echo "$PRE" | grep -c '^HTTP/1.1 401') $(echo "$PRE" | grep -ci access-control-allow)"
expect "bob moves it in his vault" '{"ok":true} 200' "$(api bob move '{"id":"home","path":"Shared/Casa"}')"
expect "it is there at once" hello "$(body "${B[@]}" "$U/dav/bob/Shared/Casa/h.md")"
expect "the old place answers 403" 403 "$(code "${B[@]}" -X PROPFIND -H 'Depth: 1' "$U/dav/bob/Team/Home/")"
expect "alice's has not moved" hello "$(body "${A[@]}" "$U/dav/alice/Shared/Home/h.md")"
inside sh -c 'mkdir -p /vault/bob/Full && echo x > /vault/bob/Full/x.md'
expect "a clash says so" 'clash 409' "$(api bob move '{"id":"home","path":"Full"}' | sed 's/.*"error":"\([a-z]*\)".* \([0-9]*\)$/\1 \2/')"
expect "and so does an unknown folder" 'unknown 404' "$(api bob leave '{"id":"nope"}' | sed 's/.*"error":"\([a-z]*\)".* \([0-9]*\)$/\1 \2/')"
expect "bob leaves" '{"ok":true} 200' "$(api bob leave '{"id":"home"}')"
expect "alice keeps it" hello "$(body "${A[@]}" "$U/dav/alice/Shared/Home/h.md")"
echo "Sharing from Slate"
expect "every vault says this server can share" /account/api/ "$(record carol | field 'r["actions"]')"
expect "who is here" '{"listed":true,"ok":true,"users":["alice","carol"]} 200' "$(api bob people '{}')"
expect "making a folder takes a sign-in" 401 "$(code -H "Origin: $U" -H 'X-Slate-Action: 1' --data '{"name":"X"}' "$U/account/api/create")"
inside sh -c 'mkdir -p /vault/bob/Notes/.backstage'
expect "bob makes one in the folder his Slate syncs" '{"id":"plans","ok":true,"path":"Shared/Plans"} 200' "$(api bob create '{"name":"Plans","root":"Notes","users":["carol"]}')"
expect "and writes in it" 201 "$(code "${B[@]}" -X PUT --data-binary plan "$U/dav/bob/Notes/Shared/Plans/p.md")"
expect "his record there says who is invited" "Shared/Plans carol" "$(record bob/Notes | field '" ".join([r["folders"][0]["path"]]+r["folders"][0]["invited"])')"
expect "carol's record has the invitation" "Plans bob" "$(record carol | field '" ".join([(i["name"]+" "+i["owner"]) for i in r["invites"]])')"
expect "and no way in before she accepts" 403 "$(code "${K[@]}" -X PROPFIND -H 'Depth: 1' "$U/dav/carol/Shared/Plans/")"
expect "alice cannot accept it for herself" 'unknown 404' "$(api alice accept '{"id":"plans"}' | sed 's/.*"error":"\([a-z]*\)".* \([0-9]*\)$/\1 \2/')"
expect "carol cannot invite" 'unknown 404' "$(api carol invite '{"id":"plans","users":["alice"]}' | sed 's/.*"error":"\([a-z]*\)".* \([0-9]*\)$/\1 \2/')"
inside sh -c 'mkdir -p /vault/carol/Shared/Plans && echo mine > /vault/carol/Shared/Plans/own.md'
expect "she accepts, beside a folder of that name" '{"ok":true,"path":"Shared/Plans 2"} 200' "$(api carol accept '{"id":"plans"}')"
expect "and reads it at once" plan "$(body "${K[@]}" "$U/dav/carol/Shared/Plans%202/p.md")"
expect "her own folder is as it was" mine "$(body "${K[@]}" "$U/dav/carol/Shared/Plans/own.md")"
expect "she cannot take bob out" 400 "$(api carol member-remove '{"id":"plans","user":"bob"}' | sed 's/.* //')"
expect "bob can take her out" '{"ok":true} 200' "$(api bob member-remove '{"id":"plans","user":"carol"}')"
expect "and she is" 403 "$(code "${K[@]}" -X PROPFIND -H 'Depth: 1' "$U/dav/carol/Shared/Plans%202/")"

expect "a new password takes the current one" 400 "$(me alice password current=wrong 'password=alice chose this one' 'again=alice chose this one')"
expect "and with it, alice changes hers" 200 "$(me alice password current=alice-password-for-tests 'password=alice chose this one' 'again=alice chose this one')"
expect "the old one is refused at once" 401 "$(code "${A[@]}" -X PROPFIND -H 'Depth: 0' "$U/dav/alice/")"
expect "and where she was signed in with it, she no longer is" 303 "$(code "${A[@]}" "$U/account/")"
A=(-u "alice:alice chose this one" -b "$(session "$U" account alice 'alice chose this one')")
expect "and the new one opens her vault" 207 "$(code "${A[@]}" -X PROPFIND -H 'Depth: 0' "$U/dav/alice/")"

echo "Photos"
python3 - "$WORK/photo.png" <<'PY'
import struct, sys, zlib
def chunk(kind, data): return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data))
w, h = 900, 600
rows = b''.join(b'\0' + bytes([200, 80, 40]) * w for _ in range(h))
open(sys.argv[1], 'wb').write(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)) + chunk(b'tEXt', b'Comment\0GPS-51.5') + chunk(b'IDAT', zlib.compress(rows)) + chunk(b'IEND', b''))
PY
expect "bob adds a photo" 303 "$(code "${B[@]}" -H "Origin: $U" -F "token=${TOK[bob]}" -F "photo=@$WORK/photo.png" "$U/account/photo")"
expect "it is a JPEG" "200 image/jpeg" "$(body -o "$WORK/got.jpg" -w '%{http_code} %{content_type}' "${B[@]}" "$U/account/photo?name=bob")"
expect "without what else was in the file" 0 "$(grep -c GPS "$WORK/got.jpg")"
expect "alice, in a folder with him, sees it" 200 "$(code "${A[@]}" "$U/account/photo?name=bob")"
expect "a sign-in is needed" 401 "$(code "$U/account/photo?name=bob")"
expect "it is private on disk" "600 1000" "$(docker exec "$C" stat -c '%a %u' /config/photos/bob.jpg)"
head -c 12000000 /dev/zero >"$WORK/big.jpg"
expect "one that is too large says so" 1 "$(body "${B[@]}" -H "Origin: $U" -H 'Expect:' -F "token=${TOK[bob]}" -F "photo=@$WORK/big.jpg" "$U/account/photo" | grep -c 'too large')"
expect "the admin takes it away" 303 "$(code "${ADMIN[@]}" -H "Origin: $U" --data-urlencode "token=$TOKEN" --data-urlencode name=bob "$U/admin/photo/remove")"
expect "and it is gone" 404 "$(code "${B[@]}" "$U/account/photo?name=bob")"

echo "The archive"
archive() { # ACTION [field=value...]
  local action=$1 args=(); shift
  for f in "$@"; do args+=(--data-urlencode "$f"); done
  code "${ADMIN[@]}" -H "Origin: $U" --data-urlencode "token=$TOKEN" "${args[@]}" "$U/admin/archive/$action"
}
admin shared add Attic alice bob >/dev/null
code "${B[@]}" -X PUT --data-binary old "$U/dav/bob/Shared/Attic/o.md" >/dev/null
expect "removing a shared folder archives it" 200 "$(adminpost remove id=attic confirm=Attic)"
ITEM=$(inside ls /vault/.deleted | grep '^space.attic-')
expect "and the archive lists it" 1 "$(body "${ADMIN[@]}" "$U/admin/archive" | grep -c "id=\"item-$ITEM\"")"
expect "a restore gives it back" 303 "$(archive restore "item=$ITEM" member=bob member=alice)"
expect "at once, with its files" old "$(body "${A[@]}" "$U/dav/alice/Shared/Attic/o.md")"
adminpost remove id=attic confirm=Attic >/dev/null
ITEM=$(inside ls /vault/.deleted | grep '^space.attic-')
expect "deleting for good takes its name" 400 "$(archive delete "item=$ITEM" confirm=attic)"
expect "and never a path" 400 "$(archive delete "item=../bob" confirm=../bob)"
expect "with its name it goes" 303 "$(archive delete "item=$ITEM" confirm=Attic)"
expect "and nothing of it is left" 0 "$(inside ls -A /vault/.deleted | grep -c 'attic\|erasing')"
expect "its address stays refused" 403 "$(code "${B[@]}" -X PROPFIND -H 'Depth: 1' "$U/dav/bob/Shared/Attic/")"

echo "Removing, restarting, logs"
expect "a vault folder with a shared one in it" 0 "$(admin folder add alice Work >/dev/null && admin shared add Deep alice >/dev/null && admin shared member-add deep bob Work/Deep >/dev/null; echo $?)"
docker exec "$C" sh -c 'rmdir /vault/bob/Work/Deep'
docker restart -t 2 "$C" >/dev/null
for _ in $(seq 50); do [ "$(code "$U/")" = 200 ] && break; sleep 0.2; done
expect "after a restart, a missing placeholder is back" 207 "$(code "${B[@]}" -X PROPFIND -H 'Depth: 1' "$U/dav/bob/Work/Deep/")"
code "${B[@]}" -X MKCOL "$U/dav/bob/Mine" >/dev/null
expect "a folder of bob's own can be moved to a place he left" 201 "$(code "${B[@]}" -X MOVE -H "$(dest /dav/bob/Team/Home)" "$U/dav/bob/Mine")"
expect "and what was left is still refused" 403 "$(code "${B[@]}" -X PROPFIND -H 'Depth: 1' "$FB/")"
expect "the CLI lists them" 3 "$(admin shared list | grep -c '^our-trips \|^home \|^deep ')"
admin user remove alice >/dev/null
expect "removing alice leaves our-trips to bob" bob "$(admin shared list | awk '$1=="our-trips" {print $4}')"
expect "and archives what only she was in" 1 "$(inside sh -c 'ls /vault/.deleted' | grep -c '^space.home-')"
expect "the CLI removes one" 0 "$(admin shared remove our-trips >/dev/null; echo $?)"
expect "and its files are archived" 1 "$(inside sh -c 'ls /vault/.deleted/space.our-trips-*' | grep -c t.md)"
PW=$(admin archive restore "$(inside ls /vault/.deleted | grep '^alice-')" | sed 's/.*: //')
expect "the CLI restores alice, with a new password" 207 "$(code -u "alice:$PW" -X PROPFIND -H 'Depth: 0' "$U/dav/alice/")"
expect "made as PUID:PGID, though docker exec runs as root" "" "$(docker exec "$C" find /vault /config ! -uid 1000 | head -3)"
# Without the two addresses above that are not under /dav/, and so not a note's.
LOGS=$(docker logs "$C" 2>&1 | grep -v 'GET /.spaces/\|GET /vault/')
if echo "$LOGS" | grep -q 'Plan.md\|Shared/\|Trips\|h\.md\|Family'; then bad "the logs hold no WebDAV paths" "$(echo "$LOGS" | grep -m3 'Plan.md\|Shared/\|Trips\|h\.md\|Family')"; else ok "the logs hold no WebDAV paths"; fi
expect "nor the name of a folder somebody left with a DELETE" 0 "$(echo "$LOGS" | grep -c 'dav-leave')"
expect "a refused action is not logged as malformed" 0 "$(echo "$LOGS" | grep '"POST ' | grep -c malformed)"

echo
echo "$PASSED passed, $FAILED failed"
[ "$FAILED" = 0 ]
