#!/usr/bin/env bash
# Checks signing in, making an account, devices and SLATE_URL (docs/hosting.md)
# against a real container. Run by integration.sh, or alone:
#
#   docker/test/portal.sh slate:test
#
# Uses ports 18399 and 18400.
set -uo pipefail
. "$(dirname "$0")/signin.sh"

IMAGE=${1:-slate:test}
C=slate-it-portal
U=http://127.0.0.1:18399
WORK=$(mktemp -d)
FAILED=0
PASSED=0

cleanup() {
  docker rm -f "$C" "$C-lan" >/dev/null 2>&1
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
to() { curl -s --noproxy '*' -o /dev/null -w '%{http_code} %{redirect_url}' "$@"; }
token() { grep -o 'name="token" value="[0-9a-f]*"' | head -1 | grep -o '[0-9a-f]\{64\}'; }
start() { # NAME PORT [docker args]
  local name=$1 port=$2; shift 2
  docker rm -f "$name" >/dev/null 2>&1
  docker run -d --name "$name" -p "127.0.0.1:$port:8080" -e ADMIN_PASSWORD=admin-password-for-tests "$@" "$IMAGE" >/dev/null || exit 1
  for _ in $(seq 50); do [ "$(code "http://127.0.0.1:$port/sw.js")" = 200 ] && break; sleep 0.2; done
}

mkdir -p "$WORK/vault" "$WORK/config"
start "$C" 18399 -v "$WORK/vault:/vault" -v "$WORK/config:/config"
printf 'alice-password-for-tests\n' | docker exec -i "$C" /opt/slate/slate-admin user add alice --password-stdin >/dev/null
A=(-u alice:alice-password-for-tests)

echo "Signing in"
expect "no page asks with the browser's own dialog" 0 "$(body -D - "$U/admin/" "$U/account/" "$U/account/sign-in" "$U/admin/sign-in" | grep -ci '^www-authenticate')"
expect "a page asked for signed out is remembered" "303 $U/account/sign-in?next=%2Faccount%2Fdevice" "$(to "$U/account/device")"
expect "the vault's password on a page's address does nothing" 303 "$(code "${A[@]}" "$U/account/")"
expect "nor the admin's" 303 "$(code -u admin:admin-password-for-tests "$U/admin/")"
form() { local at=$1 name=$2 pw=$3; shift 3; to -H "Origin: $U" --data-urlencode "name=$name" --data-urlencode "password=$pw" "$@" "$U/$at/sign-in"; }
expect "a user goes to their own page, or first to setting up a device" "303 $U/account/welcome" "$(form account alice alice-password-for-tests)"
expect "the admin is sent on to sign in under /admin/" "307 $U/admin/sign-in" "$(form account admin admin-password-for-tests)"
expect "and goes to the admin page" "303 $U/admin/" "$(form admin admin admin-password-for-tests)"
expect "a browser follows that by itself" "200 $U/admin/" "$(curl -s --noproxy '*' -L -c "$WORK/jar" -b "$WORK/jar" -o /dev/null -w '%{http_code} %{url_effective}' \
  -H "Origin: $U" --data-urlencode name=admin --data-urlencode password=admin-password-for-tests "$U/account/sign-in")"
expect "a wrong password" 403 "$(form account alice wrong | cut -c1-3)"
expect "a form from another site" 403 "$(code -H 'Origin: https://evil.example' --data-urlencode name=alice --data-urlencode password=alice-password-for-tests "$U/account/sign-in")"
CA=(-b "$(session "$U" account alice alice-password-for-tests)")
expect "a session opens the pages" 200 "$(code "${CA[@]}" "$U/account/")"
expect "but not the admin's" 303 "$(code "${CA[@]}" "$U/admin/")"
expect "nor her vault" 401 "$(code "${CA[@]}" -X PROPFIND -H 'Depth: 0' "$U/dav/alice/")"
for p in api/people api ai/openai/models dav-leave/alice/x; do
  expect "nor /account/$p, which takes the password" 401 "$(code "${CA[@]}" -X POST -H "Origin: $U" -H 'X-Slate-Action: 1' -d '{}' "$U/account/$p")"
done
for p in //account/api/people /account//api/people /account/./api/people /account/%61pi/people /account/x/../api/people; do
  expect "however it is written: $p" 401 "$(code --path-as-is "${CA[@]}" -X POST -H "Origin: $U" -H 'X-Slate-Action: 1' -d '{}' "$U$p")"
done
expect "sessions are readable only by their owner" "700 1000" "$(docker exec "$C" stat -c '%a %u' /tmp/slate/sessions)"
T=$(body "${CA[@]}" "$U/account/profile" | token)
expect "signing out" "303 $U/account/sign-in" "$(to "${CA[@]}" -H "Origin: $U" --data-urlencode "token=$T" "$U/account/sign-out")"
expect "ends it on the server" 303 "$(code "${CA[@]}" "$U/account/")"
for _ in $(seq 10); do form account bob wrong >/dev/null; done
expect "guessing is stopped after ten" 429 "$(form account bob wrong | cut -c1-3)"

echo "Making an account"
expect "it is off until the admin allows it" 403 "$(code "$U/account/sign-up")"
ADMIN=(-b "$(session "$U" admin admin admin-password-for-tests)")
T=$(body "${ADMIN[@]}" "$U/admin/server" | token)
expect "the admin allows it" 303 "$(code "${ADMIN[@]}" -H "Origin: $U" --data-urlencode "token=$T" --data-urlencode open=on "$U/admin/sign-up")"
docker exec -u 1000:1000 "$C" mkdir /vault/orphan
up() { to -H "Origin: $U" --data-urlencode "name=$1" --data-urlencode "password=$2" --data-urlencode "again=$2" "$U/account/sign-up"; }
expect "carol makes hers" "303 $U/account/welcome" "$(up carol carol-password-for-tests)"
expect "and syncs at once" 207 "$(code -u carol:carol-password-for-tests -X PROPFIND -H 'Depth: 1' "$U/dav/carol/")"
expect "a folder already there is given to nobody" 400 "$(up orphan orphan-password-tests | cut -c1-3)"
expect "nor a name that is taken" 400 "$(up alice other-password-for-tests | cut -c1-3)"
expect "nor the admin's" 400 "$(up admin other-password-for-tests | cut -c1-3)"

echo "Devices"
checkin() { code "$@" -H "Origin: $U" -H 'X-Slate-Action: 1' -d '{"id":"p1","name":"Test phone","platform":"Android","app":true,"build":"b"}' "$U/account/api/device"; }
expect "a device checks in" 200 "$(checkin "${A[@]}")"
expect "not without the password" 401 "$(checkin)"
CA=(-b "$(session "$U" account alice alice-password-for-tests)")
expect "alice sees it" 1 "$(body "${CA[@]}" "$U/account/device" | grep -c 'class="fname">Test phone')"
expect "and so does the admin" 1 "$(body "${ADMIN[@]}" "$U/admin/user?name=alice" | grep -c '<span class="fname">Test phone')"
expect "carol does not" 0 "$(body -b "$(session "$U" account carol carol-password-for-tests)" "$U/account/device" "$U/account/devices.json" | grep -c 'Test phone')"
expect "with a device, signing in opens her own page" "303 $U/account/" "$(form account alice alice-password-for-tests)"
expect "the list is private on disk" "600 1000" "$(docker exec "$C" stat -c '%a %u' /config/devices.json)"
expect "Slate can tell what this is before signing in" '{"signUp":true,"slate":1}' "$(body "$U/account/server")"

echo "SLATE_URL"
L=http://127.0.0.1:18400
start "$C-lan" 18400 -e SLATE_URL=https://notes.example.com
printf 'alice-password-for-tests\n' | docker exec -i "$C-lan" /opt/slate/slate-admin user add alice --password-stdin >/dev/null
AT=(-H 'Host: notes.example.com' -H 'X-Forwarded-Proto: https')
expect "the app opened elsewhere is sent there" "302 https://notes.example.com/account/arrive?to=%2F%3Fadd%3Dtask%26x%3Da%252Fb" "$(to "$L/?add=task&x=a%2Fb")"
expect "so is index.html" 302 "$(code "$L/index.html")"
expect "and both portals" "302 https://notes.example.com/account/arrive?to=%2Fadmin%2F" "$(to "$L/admin/")"
expect "arriving goes on to the page" "302 https://notes.example.com/admin/" "$(body "${AT[@]}" -o /dev/null -D - "$L/account/arrive?to=%2Fadmin%2F" | tr -d '\r' | awk 'NR==1 {c=$2} tolower($1)=="location:" {print c, ($2 ~ /^\// ? "https://notes.example.com" : "") $2}')"
expect "at its own address the app opens" 200 "$(code "${AT[@]}" "$L/")"
expect "and with the port spelled out" 200 "$(code -H 'Host: Notes.example.com:443' "$L/")"
expect "a proxy that hides the address gets an answer, not a loop" 502 "$(code "$L/account/arrive?to=%2F")"
expect "an installed copy still gets its updates" 200 "$(code -H 'Sec-Fetch-Mode: cors' "$L/index.html")"
expect "from an older browser too" 200 "$(code "$L/index.html?__WB_REVISION__=abc")"
expect "and syncs as before" 207 "$(code "${A[@]}" -X PROPFIND -H 'Depth: 0' "$L/dav/alice/")"
expect "and learns the address" '{"signUp":false,"slate":1,"url":"https://notes.example.com"}' "$(body "$L/account/server")"
expect "the cookie is only for HTTPS behind a proxy that has it" 1 "$(body "${AT[@]}" -H 'Origin: https://notes.example.com' -D - -o /dev/null --data-urlencode name=alice --data-urlencode password=alice-password-for-tests "$L/account/sign-in" | grep -ci '^set-cookie: .*HttpOnly; Secure; SameSite=Lax')"
expect "the healthcheck is not sent away" 0 "$(docker exec "$C-lan" /opt/slate/slate-admin health; echo $?)"
start "$C-lan" 18400 -e SLATE_URL=https://notes.example.com -e SLATE_URL_ENFORCE=off
expect "SLATE_URL_ENFORCE=off opens anywhere" "200 303" "$(code "$L/") $(code "$L/admin/")"

echo
echo "$PASSED passed, $FAILED failed (signing in)"
[ "$FAILED" = 0 ]
