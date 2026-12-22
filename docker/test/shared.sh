#!/usr/bin/env bash
# Runs the shared-folder checks in docs/hosting.md against a real container.
# integration.sh runs this beside its own checks; it also runs on its own:
#
#   docker/test/shared.sh slate:test
#
# Needs docker, curl and python3. Uses port 18395 and a temporary folder, and
# removes its container when it ends.
set -uo pipefail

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
A=(-u alice:alice-password-for-tests)
B=(-u bob:bob-password-for-tests)
K=(-u carol:carol-password-for-tests)
FA=$U/dav/alice/Shared/Family
FB=$U/dav/bob/Shared/Family

#SETUP
python3 - "$WORK" <<'PY' > "$WORK/users.conf"
def conds(u, extra=()):
    return "".join(f"        {c}\n" for c in [f"Require user {u}", f"""Require expr "-d '/vault/{u}'" """, *extra])
out = ["RewriteEngine On"]
for u in ("alice", "bob"):
    out.append(f'Alias "/dav/{u}/Shared/Family" "/vault/.spaces/family"')
for u in ("alice", "bob", "carol"):
    ph = [f"""Require expr "-d '/vault/{u}/Shared/Family'" """] if u != "carol" else []
    sp = """Require expr "-d '/vault/.spaces/family'" """
    keep = """Require expr "!(%{REQUEST_METHOD} in {'DELETE','MOVE'} || (%{REQUEST_METHOD} == 'COPY' && %{IS_SUBREQ} == 'true'))" """
    out.append(f'''<Location "/dav/{u}">
    Dav On
    AuthType Basic
    AuthName "Slate"
    AuthBasicProvider file
    AuthUserFile "/config/users.htpasswd"
    AuthzSendForbiddenOnFailure On
    <RequireAll>
{conds(u, ph)}    </RequireAll>
</Location>''')
    if u == "carol":
        out.append(f'''<Location "/dav/{u}/Shared/Family">
    <RequireAll>
{conds(u, ["""Require expr "-d '/vault/carol/Shared/Family' || %{REQUEST_METHOD} == 'MKCOL'" """])}    </RequireAll>
</Location>''')
        continue
    out.append(f'''<Location "/dav/{u}/Shared/Family">
    <RequireAll>
{conds(u, ph + [sp])}    </RequireAll>
</Location>''')
    for p in ("", "/Shared", "/Shared/Family"):
        out.append(f'''<LocationMatch "^/dav/{u}{p}/*$">
    <RequireAll>
{conds(u, ph + ([sp] if p.endswith("Family") else []) + [keep])}    </RequireAll>
</LocationMatch>''')
print("\n".join(out))
PY
inside mkdir -p /vault/.spaces/family /vault/alice/Shared/Family /vault/bob/Shared/Family
docker cp -q "$WORK/users.conf" "$C:/tmp/u" && docker exec "$C" sh -c 'cat /tmp/u > /tmp/slate/users.conf; SLATE_LOG_LEVEL=warn httpd -t -f /usr/local/apache2/conf/slate.conf && kill -USR1 $(cat /tmp/slate/httpd.pid)' || exit 1
sleep 1
#END SETUP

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
echo x | body "${A[@]}" -T - "$U/dav/alice/Notes/x.md"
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
echo c | body "${K[@]}" -T - "$U/dav/carol/c.md"
for m in MOVE COPY; do
  for d in /dav/alice/Shared/Family/c.md /dav/bob/Shared/Family/c.md /dav/carol/../alice/Shared/Family/c.md /dav/alice/Shared/%46amily/c.md /dav/.spaces/family/c.md; do
    expect "carol: $m to $d is refused" 403 "$(code "${K[@]}" -X $m -H "$(dest $d)" "$U/dav/carol/c.md")"
  done
  c=$(code "${K[@]}" -X $m -H "$(dest /dav/carol/Shared/Family/c.md)" "$U/dav/carol/c.md")
  case $c in 403 | 409) ok "carol: $m to the folder's name in her own vault is refused ($c)" ;; *) bad "carol: $m to her own Shared/Family" "got $c" ;; esac
  expect "alice: $m to bob's address of the same folder is refused" 403 "$(code "${A[@]}" -X $m -H "$(dest /dav/bob/Shared/Family/c.md)" "$FA/Plan.md")"
  expect "alice: $m from the shared folder into bob's vault is refused" 403 "$(code "${A[@]}" -X $m -H "$(dest /dav/bob/c.md)" "$FA/Plan.md")"
done
expect "nothing of carol's got in" 0 "$(inside find /vault/.spaces -name c.md | wc -l | xargs)"

echo "The folder itself is protected"
FILES=$(inside find /vault/.spaces/family -type f | wc -l | xargs)
for s in "" / // /.; do
  #DELETE
  expect "DELETE Shared/Family$s is refused" 403 "$(code "${A[@]}" --path-as-is -X DELETE "$FA$s")"
  #END DELETE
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
#REPAIR
inside mkdir /vault/alice/Shared/Family
#END REPAIR
expect "put back, it works again" 207 "$(code "${A[@]}" -X PROPFIND -H 'Depth: 1' "$FA/")"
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

#PHASES

echo
echo "$PASSED passed, $FAILED failed"
[ "$FAILED" = 0 ]
