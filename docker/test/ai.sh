#!/usr/bin/env bash
# Runs the AI relay's checks (docs/ai-profiles.md) against a real container,
# with a stand-in for the provider. integration.sh runs this beside its own
# checks; it also runs on its own:
#
#   docker/test/ai.sh slate:test
#
# Needs docker, curl, openssl and python3. Uses ports 18396-18398 and a
# temporary folder, and removes its container when it ends.
set -uo pipefail
. "$(dirname "$0")/signin.sh"

IMAGE=${1:-slate:test}
C=slate-it-ai
U=http://127.0.0.1:18396
WORK=$(mktemp -d)
FAILED=0
PASSED=0
UP=

cleanup() {
  [ -n "$UP" ] && kill "$UP" 2>/dev/null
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

# The provider: HTTP on 18397 and HTTPS on 18398. It writes down each request,
# and answers in five pieces, a fifth of a second apart.
mkdir -p "$WORK/vault" "$WORK/config" "$WORK/up"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=ai.test -addext 'subjectAltName=DNS:ai.test' \
  -keyout "$WORK/up/key.pem" -out "$WORK/up/cert.pem" 2>/dev/null
chmod 644 "$WORK/up/cert.pem"
cat >"$WORK/up/up.py" <<'PY'
import http.server, json, ssl, sys, threading, time
work = sys.argv[1]
class H(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    def log_message(self, *a): pass
    def do_GET(self):
        b = json.dumps({'data': [{'id': 'small'}, {'id': 'seer'}]}).encode()
        self.send_response(200); self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_POST(self):
        q = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        with open(work + '/seen', 'w') as f:
            json.dump({'path': self.path, 'auth': self.headers['Authorization'], 'model': q['model'], 'len': len(json.dumps(q)),
                       'headers': sorted(k.lower() for k in self.headers)}, f)
        self.send_response(200); self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Transfer-Encoding', 'chunked'); self.end_headers()
        for i in range(5):
            d = b'data: %d\n\n' % i
            self.wfile.write(b'%x\r\n%s\r\n' % (len(d), d)); self.wfile.flush(); time.sleep(.2)
        self.wfile.write(b'0\r\n\r\n')
plain = http.server.ThreadingHTTPServer(('0.0.0.0', 18397), H)
secure = http.server.ThreadingHTTPServer(('0.0.0.0', 18398), H)
c = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); c.load_cert_chain(work + '/cert.pem', work + '/key.pem')
secure.socket = c.wrap_socket(secure.socket, server_side=True)
threading.Thread(target=plain.serve_forever, daemon=True).start()
secure.serve_forever()
PY
python3 "$WORK/up/up.py" "$WORK/up" 2>/dev/null &
UP=$!
seen() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$WORK/up/seen" "$1"; }

start() { # start [docker args]
  docker rm -f "$C" >/dev/null 2>&1
  docker run -d --name "$C" -p 127.0.0.1:18396:8080 --add-host ai.test:host-gateway -e ADMIN_PASSWORD=admin-password-for-tests \
    -v "$WORK/vault:/vault" -v "$WORK/config:/config" "$@" "$IMAGE" >/dev/null || exit 1
  for _ in $(seq 50); do [ "$(code "$U/")" = 200 ] && break; sleep 0.2; done
  ADMIN=(-b "$(session "$U" admin admin admin-password-for-tests)")
  TOKEN=$(body "${ADMIN[@]}" "$U/admin/ai/new" | grep -o 'name="token" value="[0-9a-f]*"' | head -1 | grep -o '[0-9a-f]\{64\}')
}
A=(-u alice:alice-password-for-tests)
B=(-u bob:bob-password-for-tests)
start
for n in alice bob; do printf '%s-password-for-tests\n' "$n" | docker exec -i "$C" /opt/slate/slate-admin user add "$n" --password-stdin >/dev/null; done

admin() { local to=$1; shift; curl -s --noproxy '*' "${ADMIN[@]}" -H "Origin: $U" --data-urlencode "token=$TOKEN" "$@" "$U/admin/ai/$to"; }
save() { # save ID URL [curl args]
  local id=$1 url=$2; shift 2
  admin save -o /dev/null -w '%{redirect_url}' --data-urlencode "id=$id" --data-urlencode profile=Home --data-urlencode provider=custom \
    --data-urlencode mode=relay --data-urlencode "url=$url" --data-urlencode text=small --data-urlencode vision=seer \
    --data-urlencode context=8000 "$@" | sed 's/.*id=//'
}
CHAT=$U/account/ai/openai/chat/completions
ASK=(-H "Origin: $U" -H 'X-Slate-Action: 1' -H 'Content-Type: application/json' -d '{"model":"x","stream":true,"messages":[{"role":"user","content":"hi"}]}')

ID=$(save "" http://ai.test:18397 --data-urlencode key=sk-hidden-for-tests)
expect "the admin page saves a profile" 12 "${#ID}"
expect "readable only by its owner" "600 1000" "$(docker exec "$C" stat -c '%a %u' /config/ai-profiles.json)"
admin give -o /dev/null --data-urlencode name=alice --data-urlencode "ai=$ID"
expect "alice is offered it, without key or address" '{"ai":{"contextTokens":8000,"mode":"relay","name":"Home","path":"/account/ai/openai","provider":"custom","textModel":"small","visionModel":"seer"},"ok":true}' \
  "$(body "${A[@]}" -H "Origin: $U" -H 'X-Slate-Action: 1' -d '{}' "$U/account/api/ai")"
expect "bob is not" '{"ai":null,"ok":true}' "$(body "${B[@]}" -H "Origin: $U" -H 'X-Slate-Action: 1' -d '{}' "$U/account/api/ai")"
expect "without a sign-in the relay answers 401" 401 "$(code "${ASK[@]}" "$CHAT")"
expect "bob gets 403" 403 "$(code "${B[@]}" "${ASK[@]}" "$CHAT")"
expect "another site gets 403" 403 "$(code "${A[@]}" "${ASK[@]}" -H 'Origin: https://evil.example' "$CHAT")"
expect "nothing has reached the provider yet" no "$([ -e "$WORK/up/seen" ] && echo yes || echo no)"
expect "alice's answer arrives piece by piece" "5 yes" "$(body -N "${A[@]}" "${ASK[@]}" "$CHAT" | python3 -c '
import sys, time
at = [time.time() for l in sys.stdin if l.strip()]
print(len(at), "yes" if at[-1] - at[0] > 0.5 else "no: all within %.2fs" % (at[-1] - at[0]))')"
expect "with the server's key" "Bearer sk-hidden-for-tests" "$(seen auth)"
expect "and the profile's model" small "$(seen model)"
expect "and nothing about her" "['accept-encoding', 'authorization', 'connection', 'content-length', 'content-type', 'host', 'user-agent']" "$(seen headers)"
python3 -c '
import json, sys
json.dump({"messages": [{"role": "user", "content": [{"type": "text", "text": "?"}, {"type": "image_url", "image_url": {"url": "data:image/webp;base64," + "A" * 6000000}}]}]}, open(sys.argv[1], "w"))' "$WORK/up/picture"
expect "a 6 MB picture gets through" 200 "$(code "${A[@]}" -H "Origin: $U" -H 'X-Slate-Action: 1' -H 'Content-Type: application/json' --data-binary "@$WORK/up/picture" "$CHAT")"
expect "whole, to the model that sees" "seer yes" "$(seen model) $([ "$(seen len)" -gt 6000000 ] && echo yes)"
expect "the test button finds the models" 1 "$(admin test --data-urlencode "id=$ID" | grep -c 'It lists the models set here')"

echo "Over HTTPS"
save "$ID" https://ai.test:18398 --data-urlencode key=sk-hidden-for-tests >/dev/null
rm -f "$WORK/up/seen"
expect "a certificate nobody vouches for is refused" 502 "$(code "${A[@]}" "${ASK[@]}" "$CHAT")"
expect "and says so" 1 "$(body "${A[@]}" "${ASK[@]}" "$CHAT" | grep -c 'certificate could not be verified')"
expect "before anything is sent" no "$([ -e "$WORK/up/seen" ] && echo yes || echo no)"
LOGS=$(docker logs "$C" 2>&1)
start -v "$WORK/up/cert.pem:/etc/ssl/certs/ai-test.pem:ro"
expect "one the container trusts is accepted" 200 "$(code "${A[@]}" "${ASK[@]}" "$CHAT")"
LOGS="$LOGS$(docker logs "$C" 2>&1)"
expect "the logs hold no key" 0 "$(echo "$LOGS" | grep -c 'sk-hidden')"
expect "nor do the files Apache reads" 0 "$(docker exec "$C" sh -c 'grep -rl sk-hidden /tmp/slate /usr/local/apache2/conf 2>/dev/null' | wc -l | xargs)"
expect "nor any admin page" 0 "$(body "${ADMIN[@]}" "$U/admin/ai" "$U/admin/ai/profile?id=$ID" "$U/admin/user?name=alice" | grep -c 'sk-hidden')"

echo
echo "$PASSED passed, $FAILED failed"
[ "$FAILED" = 0 ]
