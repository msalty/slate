const A=`<!-- slate-recovery-kit 2 -->
# Slate encryption: recovery kit

This folder lets you read your encrypted notes without Slate. Keep it with the
vault: it travels with every copy and backup of the vault folder. Without
\`keyring.json\`, and without your password or recovery key, the encrypted parts
of your notes cannot be read by anyone, including you.

| File | What it is |
| --- | --- |
| \`keyring.json\` | The vault's keys, each stored encrypted under your password and under your recovery key. Not secret on its own. |
| \`decrypt.html\` | Open it in any web browser, offline. Choose \`keyring.json\`, type your password or recovery key, then choose notes or paste one. |
| \`decrypt.py\` | The same for Python 3 with the \`cryptography\` package (44 or later): \`python3 decrypt.py VAULT_FOLDER OUTPUT_FOLDER\`. |
| \`test-vectors.json\` | Known answers for checking any implementation of this format: \`python3 decrypt.py --self-test test-vectors.json\`. |
| \`README.md\` | This file: the format, in full, for writing a decryptor from scratch. |

Slate rewrites these files when its format moves on. Edits made here are lost.

## What is encrypted

A note's front matter (the \`---\` block at the top) is never encrypted, so tags
and properties stay readable. Either the rest of the note, its **body**, is
encrypted whole, or individual **selections** inside it are. Filenames are not
encrypted. Attachments are not encrypted.

A whole note looks like this. The fence holds one line: a token.

~~~markdown
---
tags: [finance]
---
\`\`\`slate-encrypted
slate-enc:1:note:4e5f6071:BASE64…
\`\`\`
~~~

A selection is a token in an inline code span:

\`\`\`markdown
Bank login: \`slate-enc:1:inline:4e5f6071:BASE64…\` — ask first.
\`\`\`

Decrypting a note means replacing the fence (from its opening backticks to the
end of its closing line) with the decrypted body, and each inline code span
with its decrypted text. Anything outside the fence stays where it is.

## Primitives

- AES-256-GCM: 12-byte nonce, 16-byte tag appended to the ciphertext.
- Argon2id (RFC 9106, version 0x13), 32-byte output.
- HKDF-SHA-256, 32-byte output.
- SHA-256.
- Base64 is standard RFC 4648, with \`+\`, \`/\` and \`=\` padding.
- Text is UTF-8. Passwords are normalized to Unicode NFC before encoding.
  Decrypted text is used exactly as it comes out.

## Keys and the keyring

Every note and selection is encrypted with a **vault key**: 32 random bytes.
\`keyring.json\` stores each vault key wrapped (encrypted) under a key-encryption
key (KEK):

\`\`\`json
{
  "format": "slate-keyring",
  "version": 1,
  "current": "4e5f6071",
  "keys": [
    {
      "id": "4e5f6071",
      "created": "2026-06-01T00:00:00.000Z",
      "wraps": [
        { "type": "password", "created": "…",
          "kdf": { "alg": "argon2id", "v": 19, "m": 65536, "t": 3, "p": 1, "salt": "BASE64" },
          "nonce": "BASE64", "wrapped": "BASE64" },
        { "type": "recovery", "created": "…",
          "kdf": { "alg": "hkdf-sha256", "salt": "BASE64", "info": "slate recovery v1" },
          "nonce": "BASE64", "wrapped": "BASE64" }
      ]
    }
  ]
}
\`\`\`

- \`id\` is 8 lowercase hex characters. Tokens name the key they were made with.
- \`current\` is the key new text is encrypted with. Older keys stay, so older
  text still opens.
- Password KEK = Argon2id(password, salt, memory \`m\` KiB, \`t\` passes, \`p\`
  lanes).
- Recovery KEK = HKDF-SHA-256(input = the recovery key's 32 bytes, salt,
  info = the \`info\` string).
- Vault key = AES-256-GCM-decrypt(KEK, \`nonce\`, \`wrapped\`, associated data =
  \`slate-keyring:1:<id>:<type>\`). A wrong secret fails the tag check.
- If a key has more than one wrap of a type, try the newest (\`created\`) first.
- Wraps of any other \`type\` can be ignored.

## The recovery key

56 characters of Crockford base32 (\`0123456789ABCDEFGHJKMNPQRSTVWXYZ\`), written
in 14 groups of 4. Ignore case, spaces and hyphens; read \`I\` and \`L\` as \`1\` and
\`O\` as \`0\`.

- The first 52 characters are the 32 bytes, most significant bit first. The
  last 4 bits of character 52 are zero.
- The last 4 characters are a checksum: the first 20 bits of SHA-256 of the 32
  bytes, as 4 base32 characters.

## Tokens

\`\`\`
slate-enc:<version>:<kind>:<key id>:<base64 of nonce ‖ ciphertext ‖ tag>
\`\`\`

- \`version\` is \`1\`. \`kind\` is \`note\` (a body) or \`inline\` (a selection).
- Decrypt with AES-256-GCM under the named vault key, with the associated data
  \`slate-enc:<version>:<kind>:<key id>\`: the token up to, not including, its
  last colon.
- The result is padded: strip trailing \`0x00\` bytes, then exactly one \`0x80\`.
  Anything else means the token is damaged. Bodies are padded to multiples of
  256 bytes and selections to multiples of 32.
- What remains is the UTF-8 text.

## Finding tokens in a note

- **Front matter** is a first line of \`---\` up to the next line of \`---\`. The
  body starts after it.
- **A whole note** is a line of \` \`\`\`slate-encrypted \` (trailing spaces
  allowed) at the start of a line in the body, then a line holding the token,
  then a line of \` \`\`\` \`. Lines may end in CRLF.
- **A selection** is a single-backtick code span holding an \`inline\` token.
- A token shown as an example inside another code block is not encrypted text.
  Decryptors that cannot tell can simply skip tokens that fail to decrypt.
`,t=`#!/usr/bin/env python3
"""
Decrypt notes encrypted by Slate, without Slate.

Part of the recovery kit Slate keeps in .backstage/encryption/ (backstage/encryption/
in a vault from before Slate renamed the folder). It needs Python 3
and one library, \`cryptography\` (version 44 or later, for Argon2id):

    python3 -m pip install cryptography

Decrypt a whole vault into a separate folder (the vault itself is not touched):

    python3 decrypt.py VAULT_FOLDER OUTPUT_FOLDER

Every note with encrypted parts is written, decrypted, to the same path under
OUTPUT_FOLDER. The output must not be inside the vault, or a sync would upload
it. Decrypt one note to the terminal:

    python3 decrypt.py --note NOTE.md --keyring VAULT/.backstage/encryption/keyring.json

You are asked for the password; add --recovery-key to give the recovery key
instead. The format is described in README.md beside this file.
"""

import argparse
import base64
import getpass
import hashlib
import json
import os
import re
import sys
import unicodedata

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.argon2 import Argon2id
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
PAD_BLOCK = {"note": 256, "inline": 32}
TOKEN = r"slate-enc:\\d+:[a-z]+:[0-9a-f]{8}:[A-Za-z0-9+/]+={0,2}"
FRONT_MATTER = re.compile(r"---\\r?\\n[\\s\\S]*?\\r?\\n---[ \\t]*(?:\\r?\\n|\\Z)")
FENCE = re.compile(r"(^|\\n)\`\`\`slate-encrypted[ \\t]*\\r?\\n(" + TOKEN + r")\\r?\\n\`\`\`[ \\t]*(?:\\r?\\n|\\Z)")
INLINE = re.compile(r"\`(slate-enc:\\d+:inline:[0-9a-f]{8}:[A-Za-z0-9+/]+={0,2})\`")


class DecryptError(Exception):
    pass


def b64(text):
    return base64.b64decode(text, validate=True)


# ------------------------------------------------------------------ secrets


def password_kek(password, kdf):
    if kdf["alg"] != "argon2id" or kdf["v"] != 19:
        raise DecryptError("unknown password KDF")
    return Argon2id(
        salt=b64(kdf["salt"]),
        length=32,
        iterations=kdf["t"],
        lanes=kdf["p"],
        memory_cost=kdf["m"],
    ).derive(unicodedata.normalize("NFC", password).encode("utf-8"))


def parse_recovery_key(text):
    chars = re.sub(r"[\\s-]", "", text.upper())
    chars = chars.replace("I", "1").replace("L", "1").replace("O", "0")
    if len(chars) != 56 or any(c not in CROCKFORD for c in chars):
        raise DecryptError("that is not a recovery key")
    value = 0
    for c in chars[:52]:
        value = (value << 5) | CROCKFORD.index(c)
    if value & 0xF:
        raise DecryptError("the recovery key has a typo in it")
    key = (value >> 4).to_bytes(32, "big")
    digest = int.from_bytes(hashlib.sha256(key).digest()[:3], "big") >> 4
    check = "".join(CROCKFORD[(digest >> s) & 31] for s in (15, 10, 5, 0))
    if check != chars[52:]:
        raise DecryptError("the recovery key has a typo in it")
    return key


def recovery_kek(key, kdf):
    if kdf["alg"] != "hkdf-sha256":
        raise DecryptError("unknown recovery KDF")
    return HKDF(
        algorithm=hashes.SHA256(), length=32, salt=b64(kdf["salt"]), info=kdf["info"].encode("utf-8")
    ).derive(key)


def open_keyring(keyring, password=None, recovery_key=None):
    """Every vault key the secret opens, as {key id: 32 bytes}."""
    if keyring.get("format") != "slate-keyring" or keyring.get("version") != 1:
        raise DecryptError("not a keyring this script can read")
    kind = "password" if password is not None else "recovery"
    recovery = parse_recovery_key(recovery_key) if kind == "recovery" else None
    keks = {}
    opened = {}
    for key in keyring["keys"]:
        wraps = sorted((w for w in key["wraps"] if w["type"] == kind), key=lambda w: w["created"], reverse=True)
        for w in wraps:
            cache = json.dumps(w["kdf"], sort_keys=True)
            if cache not in keks:
                keks[cache] = password_kek(password, w["kdf"]) if kind == "password" else recovery_kek(recovery, w["kdf"])
            aad = f"slate-keyring:1:{key['id']}:{kind}".encode()
            try:
                opened[key["id"]] = AESGCM(keks[cache]).decrypt(b64(w["nonce"]), b64(w["wrapped"]), aad)
                break
            except InvalidTag:
                continue
    if keyring["current"] not in opened:
        raise DecryptError(f"that {kind} does not unlock this vault")
    return opened


# ------------------------------------------------------------------ tokens


def decrypt_token(keys, token, kind):
    parts = token.split(":")
    if len(parts) != 5 or parts[0] != "slate-enc" or parts[1] != "1":
        raise DecryptError("not a version 1 token")
    _, _, token_kind, key_id, body = parts
    if token_kind != kind:
        raise DecryptError(f"expected {kind}, found {token_kind}")
    if key_id not in keys:
        raise DecryptError(f"key {key_id} is not unlocked")
    data = b64(body)
    try:
        padded = AESGCM(keys[key_id]).decrypt(data[:12], data[12:], ":".join(parts[:4]).encode())
    except InvalidTag:
        raise DecryptError("damaged") from None
    stripped = padded.rstrip(b"\\0")
    if not stripped.endswith(b"\\x80") or len(padded) % PAD_BLOCK[kind]:
        raise DecryptError("bad padding")
    try:
        return stripped[:-1].decode("utf-8")
    except UnicodeDecodeError:
        raise DecryptError("not UTF-8") from None


def decrypt_note(text, keys, warn=lambda message: None):
    """The note with its body and every inline selection decrypted."""
    m = FRONT_MATTER.match(text) if text.startswith("---") else None
    start = m.end() if m else 0
    # Searched in the body on its own, so that \`^\` matches where it starts.
    for fence in FENCE.finditer(text[start:]):
        begin = start + fence.start() + len(fence.group(1))
        try:
            plain = decrypt_token(keys, fence.group(2), "note")
        except DecryptError as e:
            warn(f"encrypted body: {e}")
            continue
        text = text[:begin] + plain + text[start + fence.end():]
        break

    def inline(match):
        try:
            return decrypt_token(keys, match.group(1), "inline")
        except DecryptError as e:
            warn(f"encrypted selection: {e}")
            return match.group(0)

    return INLINE.sub(inline, text)


def has_encrypted_parts(text):
    return bool(FENCE.search(text) or INLINE.search(text))


# ------------------------------------------------------------------ self-test


def self_test(path):
    """Check this script against Slate's published test vectors."""
    with open(path, encoding="utf-8") as f:
        v = json.load(f)
    expected = {k: bytes.fromhex(h) for k, h in v["vaultKeys"].items()}
    for password in v["passwords"]:
        assert open_keyring(v["keyring"], password=password) == expected, "password"
    assert open_keyring(v["keyring"], recovery_key=v["recoveryKey"]) == expected, "recovery key"
    assert parse_recovery_key(v["recoveryKey"]).hex() == v["recoveryKeyBytes"], "recovery bytes"
    try:
        open_keyring(v["keyring"], password=v["passwords"][0] + "x")
        raise AssertionError("a wrong password opened the keyring")
    except DecryptError:
        pass
    for t in v["tokens"]:
        assert decrypt_token(expected, t["token"], t["kind"]) == t["plaintext"], t["token"][:40]
    for n in v["notes"]:
        assert decrypt_note(n["encrypted"], expected) == n["decrypted"], n["name"]
    for bad in v["invalid"]:
        try:
            decrypt_token(expected, bad["token"], bad["kind"])
            raise AssertionError(f"accepted invalid token: {bad['why']}")
        except DecryptError:
            pass
    print(f"ok: {len(v['tokens'])} tokens, {len(v['notes'])} notes, {len(v['invalid'])} invalid")


# ------------------------------------------------------------------ command line


def read_secret(args):
    if args.secret_stdin:
        return sys.stdin.readline().rstrip("\\r\\n")
    return getpass.getpass("Recovery key: " if args.recovery_key else "Password: ")


def default_keyring(vault):
    """The keyring's place in VAULT: \`.backstage/\`, or \`backstage/\` in a vault from before the rename."""
    for folder in (".backstage", "backstage"):
        path = os.path.join(vault, folder, "encryption", "keyring.json")
        if os.path.exists(path):
            return path
    return os.path.join(vault, ".backstage", "encryption", "keyring.json")


def main():
    parser = argparse.ArgumentParser(description="Decrypt notes encrypted by Slate.")
    parser.add_argument("vault", nargs="?", help="the vault folder")
    parser.add_argument("output", nargs="?", help="where to write decrypted copies")
    parser.add_argument("--note", help="decrypt one note and print it")
    parser.add_argument("--keyring", help="the keyring (default: VAULT/.backstage/encryption/keyring.json)")
    parser.add_argument("--recovery-key", action="store_true", help="use the recovery key, not the password")
    parser.add_argument("--secret-stdin", action="store_true", help="read the secret from standard input")
    parser.add_argument("--self-test", metavar="VECTORS", help="check this script against test vectors")
    args = parser.parse_args()

    if args.self_test:
        self_test(args.self_test)
        return

    keyring_path = args.keyring or (args.vault and default_keyring(args.vault))
    if not keyring_path or not (args.note or (args.vault and args.output)):
        parser.error("give VAULT and OUTPUT, or --note with --keyring")
    if not args.note:
        vault = os.path.realpath(args.vault)
        output = os.path.realpath(args.output)
        if output == vault or output.startswith(vault + os.sep):
            sys.exit("error: the output folder must be outside the vault, or a sync would upload it")
    with open(keyring_path, encoding="utf-8") as f:
        keyring = json.load(f)
    secret = read_secret(args)
    try:
        keys = open_keyring(keyring, **({"recovery_key": secret} if args.recovery_key else {"password": secret}))
    except DecryptError as e:
        sys.exit(f"error: {e}")

    if args.note:
        with open(args.note, encoding="utf-8", newline="") as f:
            sys.stdout.write(decrypt_note(f.read(), keys, lambda m: print(f"warning: {m}", file=sys.stderr)))
        return

    count = 0
    for folder, _, names in os.walk(vault):
        for name in names:
            if not name.endswith(".md"):
                continue
            source = os.path.join(folder, name)
            with open(source, encoding="utf-8", newline="") as f:
                text = f.read()
            if not has_encrypted_parts(text):
                continue
            rel = os.path.relpath(source, vault)
            plain = decrypt_note(text, keys, lambda m, rel=rel: print(f"warning: {rel}: {m}", file=sys.stderr))
            target = os.path.join(output, rel)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with open(target, "w", encoding="utf-8", newline="") as f:
                f.write(plain)
            count += 1
    print(f"Decrypted {count} note{'s' if count != 1 else ''} into {output}")


if __name__ == "__main__":
    main()
`,i=`<!doctype html>
<!-- slate-recovery-kit 1 -->
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Decrypt Slate notes</title>
<style>
  :root { color-scheme: light dark; font: 15px/1.5 system-ui, sans-serif; }
  body { max-width: 760px; margin: 2rem auto; padding: 0 1rem; }
  h1 { font-size: 1.4rem; }
  h2 { font-size: 1.05rem; margin-top: 2rem; }
  fieldset { border: 1px solid #8884; border-radius: 8px; padding: 1rem; }
  label { display: block; margin: .5rem 0; }
  input[type=password], input[type=text], textarea { width: 100%; box-sizing: border-box; font: inherit; padding: .4rem; }
  textarea { font-family: ui-monospace, monospace; font-size: 13px; min-height: 8rem; }
  button { font: inherit; padding: .35rem .9rem; }
  .status { margin: .5rem 0; min-height: 1.5em; }
  .error { color: #c62828; }
  .ok { color: #2e7d32; }
  .result { border-top: 1px solid #8884; padding: .75rem 0; }
  .result h3 { font-size: .95rem; margin: 0 0 .4rem; word-break: break-all; }
  small { opacity: .75; }
</style>
</head>
<body>
<h1>Decrypt Slate notes</h1>
<p>Part of the recovery kit in your vault's <code>.backstage/encryption/</code> folder
(<code>backstage/encryption/</code> in a vault from before Slate renamed it). The folder is hidden,
like every name starting with a dot: in a file picker on a Mac, ⌘⇧. shows it.
  Everything happens on this computer; nothing is sent anywhere, and nothing is saved
  unless you save it.</p>

<h2>1. Unlock</h2>
<fieldset>
  <label>The keyring, <code>.backstage/encryption/keyring.json</code>
    <input id="keyring" type="file" accept=".json,application/json">
  </label>
  <label>Password or recovery key
    <input id="secret" type="password" autocomplete="off">
  </label>
  <label><input id="useRecovery" type="checkbox"> This is the recovery key</label>
  <button id="unlock">Unlock</button>
  <div id="unlockStatus" class="status" role="status"></div>
</fieldset>

<h2>2. Decrypt</h2>
<fieldset>
  <label>Notes (<code>.md</code> files)
    <input id="notes" type="file" accept=".md,text/markdown" multiple>
  </label>
  <label>Or a whole folder
    <input id="folder" type="file" webkitdirectory>
  </label>
  <label>Or paste a note
    <textarea id="pasted" spellcheck="false"></textarea>
  </label>
  <button id="decrypt" disabled>Decrypt</button>
  <div id="decryptStatus" class="status" role="status"></div>
  <div id="results"></div>
</fieldset>

<p><small>The format is described in <code>README.md</code> beside this file.</small></p>

<!--ARGON2-->
<script>
'use strict'
;(function () {
  var CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
  var PAD = { note: 256, inline: 32 }
  var TOKEN = 'slate-enc:\\\\d+:[a-z]+:[0-9a-f]{8}:[A-Za-z0-9+/]+={0,2}'
  var FRONT_MATTER = /^---\\r?\\n[\\s\\S]*?\\r?\\n---[ \\t]*(?:\\r?\\n|$)/
  var FENCE = new RegExp('(^|\\\\n)\`\`\`slate-encrypted[ \\\\t]*\\\\r?\\\\n(' + TOKEN + ')\\\\r?\\\\n\`\`\`[ \\\\t]*(?:\\\\r?\\\\n|$)', 'g')
  var INLINE = /\`(slate-enc:\\d+:inline:[0-9a-f]{8}:[A-Za-z0-9+/]+={0,2})\`/g
  var subtle = window.crypto && window.crypto.subtle
  var keys = null

  function $(id) { return document.getElementById(id) }
  function say(el, text, kind) { el.textContent = text; el.className = 'status ' + (kind || '') }
  function utf8(s) { return new TextEncoder().encode(s) }
  function b64(s) {
    var bin = atob(s), out = new Uint8Array(bin.length)
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  }

  function recoveryBytes(text) {
    var chars = text.toUpperCase().replace(/[\\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0')
    if (chars.length !== 56) throw new Error('A recovery key has 56 characters; this has ' + chars.length + '.')
    var bits = ''
    for (var i = 0; i < 52; i++) {
      var v = CROCKFORD.indexOf(chars[i])
      if (v < 0) throw new Error('This recovery key has a typo in it.')
      bits += ('0000' + v.toString(2)).slice(-5)
    }
    if (/1/.test(bits.slice(256))) throw new Error('This recovery key has a typo in it.')
    var out = new Uint8Array(32)
    for (var j = 0; j < 32; j++) out[j] = parseInt(bits.slice(j * 8, j * 8 + 8), 2)
    return subtle.digest('SHA-256', out).then(function (hash) {
      var h = new Uint8Array(hash), hb = ''
      for (var k = 0; k < 3; k++) hb += ('0000000' + h[k].toString(2)).slice(-8)
      var check = ''
      for (var c = 0; c < 4; c++) check += CROCKFORD[parseInt(hb.slice(c * 5, c * 5 + 5), 2)]
      if (check !== chars.slice(52)) throw new Error('This recovery key has a typo in it.')
      return out
    })
  }

  function aesKey(raw) {
    return subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['decrypt'])
  }

  function kek(wrap, secret, recovery) {
    var kdf = wrap.kdf
    if (wrap.type === 'password') {
      if (kdf.alg !== 'argon2id' || kdf.v !== 19) return Promise.reject(new Error('Unknown password KDF'))
      return hashwasm.argon2id({
        password: utf8(secret.normalize('NFC')), salt: b64(kdf.salt), iterations: kdf.t,
        parallelism: kdf.p, memorySize: kdf.m, hashLength: 32, outputType: 'binary'
      }).then(aesKey)
    }
    if (kdf.alg !== 'hkdf-sha256') return Promise.reject(new Error('Unknown recovery KDF'))
    return subtle.importKey('raw', recovery, 'HKDF', false, ['deriveBits']).then(function (base) {
      return subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: b64(kdf.salt), info: utf8(kdf.info) }, base, 256)
    }).then(aesKey)
  }

  function openWrap(k, raw, aad) {
    var sealed = b64(raw.nonce)
    return subtle.decrypt({ name: 'AES-GCM', iv: sealed, additionalData: utf8(aad) }, k, b64(raw.wrapped))
  }

  async function openKeyring(keyring, secret, useRecovery) {
    if (keyring.format !== 'slate-keyring' || keyring.version !== 1) throw new Error('This is not a keyring this page can read.')
    var type = useRecovery ? 'recovery' : 'password'
    var recovery = useRecovery ? await recoveryBytes(secret) : null
    var keks = {}, opened = {}
    for (var i = 0; i < keyring.keys.length; i++) {
      var key = keyring.keys[i]
      var wraps = key.wraps.filter(function (w) { return w.type === type })
        .sort(function (a, b) { return a.created < b.created ? 1 : a.created > b.created ? -1 : 0 })
      for (var j = 0; j < wraps.length; j++) {
        var id = JSON.stringify(wraps[j].kdf)
        if (!keks[id]) keks[id] = kek(wraps[j], secret, recovery)
        try {
          var raw = await openWrap(await keks[id], wraps[j], 'slate-keyring:1:' + key.id + ':' + type)
          opened[key.id] = await aesKey(raw)
          break
        } catch (e) { /* the next wrap, if any */ }
      }
    }
    if (!opened[keyring.current]) throw new Error('That ' + (useRecovery ? 'recovery key' : 'password') + ' does not unlock this vault.')
    return opened
  }

  async function decryptToken(token, kind) {
    var parts = token.split(':')
    if (parts.length !== 5 || parts[1] !== '1' || parts[2] !== kind) throw new Error('not a version 1 ' + kind + ' token')
    var key = keys[parts[3]]
    if (!key) throw new Error('key ' + parts[3] + ' is not unlocked')
    var plain
    try {
      var data = b64(parts[4])
      plain = new Uint8Array(await subtle.decrypt(
        { name: 'AES-GCM', iv: data.subarray(0, 12), additionalData: utf8(parts.slice(0, 4).join(':')) },
        key, data.subarray(12)))
    } catch (e) { throw new Error('damaged: it does not decrypt with key ' + parts[3]) }
    var end = plain.length - 1
    while (end >= 0 && plain[end] === 0) end--
    if (end < 0 || plain[end] !== 0x80 || plain.length % PAD[kind]) throw new Error('damaged: bad padding')
    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(plain.subarray(0, end))
    } catch (e) { throw new Error('damaged: not UTF-8 text') }
  }

  async function decryptNote(text, problems) {
    var m = text.indexOf('---') === 0 ? FRONT_MATTER.exec(text) : null
    var start = m ? m[0].length : 0
    var body = text.slice(start)
    FENCE.lastIndex = 0
    var f
    while ((f = FENCE.exec(body))) {
      try {
        var plain = await decryptToken(f[2], 'note')
        var from = start + f.index + f[1].length
        text = text.slice(0, from) + plain + text.slice(start + f.index + f[0].length)
        break
      } catch (e) { problems.push('encrypted body: ' + e.message) }
    }
    var out = '', at = 0, t
    INLINE.lastIndex = 0
    while ((t = INLINE.exec(text))) {
      var replacement = t[0]
      try { replacement = await decryptToken(t[1], 'inline') } catch (e) { problems.push('encrypted selection: ' + e.message) }
      out += text.slice(at, t.index) + replacement
      at = t.index + t[0].length
    }
    return out + text.slice(at)
  }

  // FENCE and INLINE are global regexes, so test() would start where the last search left off.
  function hasEncryptedParts(text) {
    FENCE.lastIndex = 0
    INLINE.lastIndex = 0
    var found = FENCE.test(text) || INLINE.test(text)
    FENCE.lastIndex = 0
    INLINE.lastIndex = 0
    return found
  }

  function show(name, text, problems) {
    var div = document.createElement('div')
    div.className = 'result'
    var h = document.createElement('h3')
    h.textContent = name
    var area = document.createElement('textarea')
    area.readOnly = true
    area.value = text
    var link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown' }))
    link.download = name.split('/').pop()
    link.textContent = 'Save decrypted copy'
    div.append(h, area, link)
    if (problems.length) {
      var p = document.createElement('div')
      p.className = 'error'
      p.textContent = problems.join('; ')
      div.append(p)
    }
    $('results').append(div)
  }

  $('unlock').onclick = async function () {
    var status = $('unlockStatus')
    if (!subtle || typeof hashwasm === 'undefined') return say(status, 'This browser cannot run the decryption. Try another.', 'error')
    var file = $('keyring').files[0]
    if (!file) return say(status, 'Choose keyring.json first.', 'error')
    say(status, 'Unlocking… this takes a second or two.')
    try {
      keys = await openKeyring(JSON.parse(await file.text()), $('secret').value, $('useRecovery').checked)
      say(status, 'Unlocked.', 'ok')
      $('decrypt').disabled = false
    } catch (e) {
      keys = null
      $('decrypt').disabled = true
      say(status, e.message, 'error')
    }
  }

  $('decrypt').onclick = async function () {
    $('results').textContent = ''
    var picked = [].slice.call($('notes').files).concat([].slice.call($('folder').files))
      .filter(function (f) { return /\\.md$/i.test(f.name) })
    var count = 0
    for (var i = 0; i < picked.length; i++) {
      var text = await picked[i].text()
      if (!hasEncryptedParts(text)) continue
      var problems = []
      show(picked[i].webkitRelativePath || picked[i].name, await decryptNote(text, problems), problems)
      count++
    }
    if ($('pasted').value.trim()) {
      var pasteProblems = []
      show('Pasted note.md', await decryptNote($('pasted').value, pasteProblems), pasteProblems)
      count++
    }
    say($('decryptStatus'), count ? 'Decrypted ' + count + (count === 1 ? ' note.' : ' notes.') :
      'Nothing encrypted was found in what you chose.', count ? 'ok' : 'error')
  }
})()
<\/script>
</body>
</html>
`,I='/*!\n * hash-wasm (https://www.npmjs.com/package/hash-wasm)\n * (c) Dani Biro\n * @license MIT\n */\n\n!function(A,I){"object"==typeof exports&&"undefined"!=typeof module?I(exports):"function"==typeof define&&define.amd?define(["exports"],I):I((A="undefined"!=typeof globalThis?globalThis:A||self).hashwasm=A.hashwasm||{})}(this,function(A){"use strict";function I(A,I,i,g){return new(i||(i=Promise))(function(C,B){function Q(A){try{h(g.next(A))}catch(A){B(A)}}function E(A){try{h(g.throw(A))}catch(A){B(A)}}function h(A){var I;A.done?C(A.value):(I=A.value,I instanceof i?I:new i(function(A){A(I)})).then(Q,E)}h((g=g.apply(A,I||[])).next())})}"function"==typeof SuppressedError&&SuppressedError;var i,g={name:"argon2",data:"AGFzbQEAAAABKQVgAX8Bf2AAAX9gEH9/f39/f39/f39/f39/f38AYAR/f39/AGACf38AAwYFAAECAwQFBgEBAoCAAgYIAX8BQYCABAsHUwUGbWVtb3J5AgAPX19zdGFja19wb2ludGVyAwASSGFzaF9TZXRNZW1vcnlTaXplAAAOSGFzaF9HZXRCdWZmZXIAAQ5IYXNoX0NhbGN1bGF0ZQAECsc2BV0DAX8BfgF/QQAhAQJAIABBACkDiIAEIgKnIgNGDQBBACEBAkAgACADayIAQRB2IABB//8DcUEAR2oiAEAAQX9HDQBB/wHADwtBACACIABBEHStfDcDiIAECyABwAt0AwJ/AX4BfwJAQQAoAoCABCIADQBBAD8AQRB0IgE2AoCABAJAQQApA4iABCICpyIDQYCAIEYNAEEAIQBBgIAgIANrIgNBEHYgA0H//wNxQQBHaiIDQABBf0YNAUEAIAIgA0EQdK18NwOIgAQLIAEhAAsgAAvcDgECfiAAIAQpAwAiECAAKQMAIhF8IBFCAYZC/v///x+DIBBC/////w+DfnwiEDcDACAMIBAgDCkDAIVCIIkiEDcDACAIIBAgCCkDACIRfCARQgGGQv7///8fgyAQQv////8Pg358IhA3AwAgBCAQIAQpAwCFQiiJIhA3AwAgACAQIAApAwAiEXwgEEL/////D4MgEUIBhkL+////H4N+fCIQNwMAIAwgECAMKQMAhUIwiSIQNwMAIAggECAIKQMAIhF8IBBC/////w+DIBFCAYZC/v///x+DfnwiEDcDACAEIBAgBCkDAIVCAYk3AwAgASAFKQMAIhAgASkDACIRfCARQgGGQv7///8fgyAQQv////8Pg358IhA3AwAgDSAQIA0pAwCFQiCJIhA3AwAgCSAQIAkpAwAiEXwgEUIBhkL+////H4MgEEL/////D4N+fCIQNwMAIAUgECAFKQMAhUIoiSIQNwMAIAEgECABKQMAIhF8IBBC/////w+DIBFCAYZC/v///x+DfnwiEDcDACANIBAgDSkDAIVCMIkiEDcDACAJIBAgCSkDACIRfCAQQv////8PgyARQgGGQv7///8fg358IhA3AwAgBSAQIAUpAwCFQgGJNwMAIAIgBikDACIQIAIpAwAiEXwgEUIBhkL+////H4MgEEL/////D4N+fCIQNwMAIA4gECAOKQMAhUIgiSIQNwMAIAogECAKKQMAIhF8IBFCAYZC/v///x+DIBBC/////w+DfnwiEDcDACAGIBAgBikDAIVCKIkiEDcDACACIBAgAikDACIRfCAQQv////8PgyARQgGGQv7///8fg358IhA3AwAgDiAQIA4pAwCFQjCJIhA3AwAgCiAQIAopAwAiEXwgEEL/////D4MgEUIBhkL+////H4N+fCIQNwMAIAYgECAGKQMAhUIBiTcDACADIAcpAwAiECADKQMAIhF8IBFCAYZC/v///x+DIBBC/////w+DfnwiEDcDACAPIBAgDykDAIVCIIkiEDcDACALIBAgCykDACIRfCARQgGGQv7///8fgyAQQv////8Pg358IhA3AwAgByAQIAcpAwCFQiiJIhA3AwAgAyAQIAMpAwAiEXwgEEL/////D4MgEUIBhkL+////H4N+fCIQNwMAIA8gECAPKQMAhUIwiSIQNwMAIAsgECALKQMAIhF8IBBC/////w+DIBFCAYZC/v///x+DfnwiEDcDACAHIBAgBykDAIVCAYk3AwAgACAFKQMAIhAgACkDACIRfCARQgGGQv7///8fgyAQQv////8Pg358IhA3AwAgDyAQIA8pAwCFQiCJIhA3AwAgCiAQIAopAwAiEXwgEUIBhkL+////H4MgEEL/////D4N+fCIQNwMAIAUgECAFKQMAhUIoiSIQNwMAIAAgECAAKQMAIhF8IBBC/////w+DIBFCAYZC/v///x+DfnwiEDcDACAPIBAgDykDAIVCMIkiEDcDACAKIBAgCikDACIRfCAQQv////8PgyARQgGGQv7///8fg358IhA3AwAgBSAQIAUpAwCFQgGJNwMAIAEgBikDACIQIAEpAwAiEXwgEUIBhkL+////H4MgEEL/////D4N+fCIQNwMAIAwgECAMKQMAhUIgiSIQNwMAIAsgECALKQMAIhF8IBFCAYZC/v///x+DIBBC/////w+DfnwiEDcDACAGIBAgBikDAIVCKIkiEDcDACABIBAgASkDACIRfCAQQv////8PgyARQgGGQv7///8fg358IhA3AwAgDCAQIAwpAwCFQjCJIhA3AwAgCyAQIAspAwAiEXwgEEL/////D4MgEUIBhkL+////H4N+fCIQNwMAIAYgECAGKQMAhUIBiTcDACACIAcpAwAiECACKQMAIhF8IBFCAYZC/v///x+DIBBC/////w+DfnwiEDcDACANIBAgDSkDAIVCIIkiEDcDACAIIBAgCCkDACIRfCARQgGGQv7///8fgyAQQv////8Pg358IhA3AwAgByAQIAcpAwCFQiiJIhA3AwAgAiAQIAIpAwAiEXwgEEL/////D4MgEUIBhkL+////H4N+fCIQNwMAIA0gECANKQMAhUIwiSIQNwMAIAggECAIKQMAIhF8IBBC/////w+DIBFCAYZC/v///x+DfnwiEDcDACAHIBAgBykDAIVCAYk3AwAgAyAEKQMAIhAgAykDACIRfCARQgGGQv7///8fgyAQQv////8Pg358IhA3AwAgDiAQIA4pAwCFQiCJIhA3AwAgCSAQIAkpAwAiEXwgEUIBhkL+////H4MgEEL/////D4N+fCIQNwMAIAQgECAEKQMAhUIoiSIQNwMAIAMgECADKQMAIhF8IBBC/////w+DIBFCAYZC/v///x+DfnwiEDcDACAOIBAgDikDAIVCMIkiEDcDACAJIBAgCSkDACIRfCAQQv////8PgyARQgGGQv7///8fg358IhA3AwAgBCAQIAQpAwCFQgGJNwMAC+MdAQN/QQAhBEEAIAIpAwAgASkDAIU3A5CABEEAIAIpAwggASkDCIU3A5iABEEAIAIpAxAgASkDEIU3A6CABEEAIAIpAxggASkDGIU3A6iABEEAIAIpAyAgASkDIIU3A7CABEEAIAIpAyggASkDKIU3A7iABEEAIAIpAzAgASkDMIU3A8CABEEAIAIpAzggASkDOIU3A8iABEEAIAIpA0AgASkDQIU3A9CABEEAIAIpA0ggASkDSIU3A9iABEEAIAIpA1AgASkDUIU3A+CABEEAIAIpA1ggASkDWIU3A+iABEEAIAIpA2AgASkDYIU3A/CABEEAIAIpA2ggASkDaIU3A/iABEEAIAIpA3AgASkDcIU3A4CBBEEAIAIpA3ggASkDeIU3A4iBBEEAIAIpA4ABIAEpA4ABhTcDkIEEQQAgAikDiAEgASkDiAGFNwOYgQRBACACKQOQASABKQOQAYU3A6CBBEEAIAIpA5gBIAEpA5gBhTcDqIEEQQAgAikDoAEgASkDoAGFNwOwgQRBACACKQOoASABKQOoAYU3A7iBBEEAIAIpA7ABIAEpA7ABhTcDwIEEQQAgAikDuAEgASkDuAGFNwPIgQRBACACKQPAASABKQPAAYU3A9CBBEEAIAIpA8gBIAEpA8gBhTcD2IEEQQAgAikD0AEgASkD0AGFNwPggQRBACACKQPYASABKQPYAYU3A+iBBEEAIAIpA+ABIAEpA+ABhTcD8IEEQQAgAikD6AEgASkD6AGFNwP4gQRBACACKQPwASABKQPwAYU3A4CCBEEAIAIpA/gBIAEpA/gBhTcDiIIEQQAgAikDgAIgASkDgAKFNwOQggRBACACKQOIAiABKQOIAoU3A5iCBEEAIAIpA5ACIAEpA5AChTcDoIIEQQAgAikDmAIgASkDmAKFNwOoggRBACACKQOgAiABKQOgAoU3A7CCBEEAIAIpA6gCIAEpA6gChTcDuIIEQQAgAikDsAIgASkDsAKFNwPAggRBACACKQO4AiABKQO4AoU3A8iCBEEAIAIpA8ACIAEpA8AChTcD0IIEQQAgAikDyAIgASkDyAKFNwPYggRBACACKQPQAiABKQPQAoU3A+CCBEEAIAIpA9gCIAEpA9gChTcD6IIEQQAgAikD4AIgASkD4AKFNwPwggRBACACKQPoAiABKQPoAoU3A/iCBEEAIAIpA/ACIAEpA/AChTcDgIMEQQAgAikD+AIgASkD+AKFNwOIgwRBACACKQOAAyABKQOAA4U3A5CDBEEAIAIpA4gDIAEpA4gDhTcDmIMEQQAgAikDkAMgASkDkAOFNwOggwRBACACKQOYAyABKQOYA4U3A6iDBEEAIAIpA6ADIAEpA6ADhTcDsIMEQQAgAikDqAMgASkDqAOFNwO4gwRBACACKQOwAyABKQOwA4U3A8CDBEEAIAIpA7gDIAEpA7gDhTcDyIMEQQAgAikDwAMgASkDwAOFNwPQgwRBACACKQPIAyABKQPIA4U3A9iDBEEAIAIpA9ADIAEpA9ADhTcD4IMEQQAgAikD2AMgASkD2AOFNwPogwRBACACKQPgAyABKQPgA4U3A/CDBEEAIAIpA+gDIAEpA+gDhTcD+IMEQQAgAikD8AMgASkD8AOFNwOAhARBACACKQP4AyABKQP4A4U3A4iEBEEAIAIpA4AEIAEpA4AEhTcDkIQEQQAgAikDiAQgASkDiASFNwOYhARBACACKQOQBCABKQOQBIU3A6CEBEEAIAIpA5gEIAEpA5gEhTcDqIQEQQAgAikDoAQgASkDoASFNwOwhARBACACKQOoBCABKQOoBIU3A7iEBEEAIAIpA7AEIAEpA7AEhTcDwIQEQQAgAikDuAQgASkDuASFNwPIhARBACACKQPABCABKQPABIU3A9CEBEEAIAIpA8gEIAEpA8gEhTcD2IQEQQAgAikD0AQgASkD0ASFNwPghARBACACKQPYBCABKQPYBIU3A+iEBEEAIAIpA+AEIAEpA+AEhTcD8IQEQQAgAikD6AQgASkD6ASFNwP4hARBACACKQPwBCABKQPwBIU3A4CFBEEAIAIpA/gEIAEpA/gEhTcDiIUEQQAgAikDgAUgASkDgAWFNwOQhQRBACACKQOIBSABKQOIBYU3A5iFBEEAIAIpA5AFIAEpA5AFhTcDoIUEQQAgAikDmAUgASkDmAWFNwOohQRBACACKQOgBSABKQOgBYU3A7CFBEEAIAIpA6gFIAEpA6gFhTcDuIUEQQAgAikDsAUgASkDsAWFNwPAhQRBACACKQO4BSABKQO4BYU3A8iFBEEAIAIpA8AFIAEpA8AFhTcD0IUEQQAgAikDyAUgASkDyAWFNwPYhQRBACACKQPQBSABKQPQBYU3A+CFBEEAIAIpA9gFIAEpA9gFhTcD6IUEQQAgAikD4AUgASkD4AWFNwPwhQRBACACKQPoBSABKQPoBYU3A/iFBEEAIAIpA/AFIAEpA/AFhTcDgIYEQQAgAikD+AUgASkD+AWFNwOIhgRBACACKQOABiABKQOABoU3A5CGBEEAIAIpA4gGIAEpA4gGhTcDmIYEQQAgAikDkAYgASkDkAaFNwOghgRBACACKQOYBiABKQOYBoU3A6iGBEEAIAIpA6AGIAEpA6AGhTcDsIYEQQAgAikDqAYgASkDqAaFNwO4hgRBACACKQOwBiABKQOwBoU3A8CGBEEAIAIpA7gGIAEpA7gGhTcDyIYEQQAgAikDwAYgASkDwAaFNwPQhgRBACACKQPIBiABKQPIBoU3A9iGBEEAIAIpA9AGIAEpA9AGhTcD4IYEQQAgAikD2AYgASkD2AaFNwPohgRBACACKQPgBiABKQPgBoU3A/CGBEEAIAIpA+gGIAEpA+gGhTcD+IYEQQAgAikD8AYgASkD8AaFNwOAhwRBACACKQP4BiABKQP4BoU3A4iHBEEAIAIpA4AHIAEpA4AHhTcDkIcEQQAgAikDiAcgASkDiAeFNwOYhwRBACACKQOQByABKQOQB4U3A6CHBEEAIAIpA5gHIAEpA5gHhTcDqIcEQQAgAikDoAcgASkDoAeFNwOwhwRBACACKQOoByABKQOoB4U3A7iHBEEAIAIpA7AHIAEpA7AHhTcDwIcEQQAgAikDuAcgASkDuAeFNwPIhwRBACACKQPAByABKQPAB4U3A9CHBEEAIAIpA8gHIAEpA8gHhTcD2IcEQQAgAikD0AcgASkD0AeFNwPghwRBACACKQPYByABKQPYB4U3A+iHBEEAIAIpA+AHIAEpA+AHhTcD8IcEQQAgAikD6AcgASkD6AeFNwP4hwRBACACKQPwByABKQPwB4U3A4CIBEEAIAIpA/gHIAEpA/gHhTcDiIgEQZCABEGYgARBoIAEQaiABEGwgARBuIAEQcCABEHIgARB0IAEQdiABEHggARB6IAEQfCABEH4gARBgIEEQYiBBBACQZCBBEGYgQRBoIEEQaiBBEGwgQRBuIEEQcCBBEHIgQRB0IEEQdiBBEHggQRB6IEEQfCBBEH4gQRBgIIEQYiCBBACQZCCBEGYggRBoIIEQaiCBEGwggRBuIIEQcCCBEHIggRB0IIEQdiCBEHgggRB6IIEQfCCBEH4ggRBgIMEQYiDBBACQZCDBEGYgwRBoIMEQaiDBEGwgwRBuIMEQcCDBEHIgwRB0IMEQdiDBEHggwRB6IMEQfCDBEH4gwRBgIQEQYiEBBACQZCEBEGYhARBoIQEQaiEBEGwhARBuIQEQcCEBEHIhARB0IQEQdiEBEHghARB6IQEQfCEBEH4hARBgIUEQYiFBBACQZCFBEGYhQRBoIUEQaiFBEGwhQRBuIUEQcCFBEHIhQRB0IUEQdiFBEHghQRB6IUEQfCFBEH4hQRBgIYEQYiGBBACQZCGBEGYhgRBoIYEQaiGBEGwhgRBuIYEQcCGBEHIhgRB0IYEQdiGBEHghgRB6IYEQfCGBEH4hgRBgIcEQYiHBBACQZCHBEGYhwRBoIcEQaiHBEGwhwRBuIcEQcCHBEHIhwRB0IcEQdiHBEHghwRB6IcEQfCHBEH4hwRBgIgEQYiIBBACQZCABEGYgARBkIEEQZiBBEGQggRBmIIEQZCDBEGYgwRBkIQEQZiEBEGQhQRBmIUEQZCGBEGYhgRBkIcEQZiHBBACQaCABEGogARBoIEEQaiBBEGgggRBqIIEQaCDBEGogwRBoIQEQaiEBEGghQRBqIUEQaCGBEGohgRBoIcEQaiHBBACQbCABEG4gARBsIEEQbiBBEGwggRBuIIEQbCDBEG4gwRBsIQEQbiEBEGwhQRBuIUEQbCGBEG4hgRBsIcEQbiHBBACQcCABEHIgARBwIEEQciBBEHAggRByIIEQcCDBEHIgwRBwIQEQciEBEHAhQRByIUEQcCGBEHIhgRBwIcEQciHBBACQdCABEHYgARB0IEEQdiBBEHQggRB2IIEQdCDBEHYgwRB0IQEQdiEBEHQhQRB2IUEQdCGBEHYhgRB0IcEQdiHBBACQeCABEHogARB4IEEQeiBBEHgggRB6IIEQeCDBEHogwRB4IQEQeiEBEHghQRB6IUEQeCGBEHohgRB4IcEQeiHBBACQfCABEH4gARB8IEEQfiBBEHwggRB+IIEQfCDBEH4gwRB8IQEQfiEBEHwhQRB+IUEQfCGBEH4hgRB8IcEQfiHBBACQYCBBEGIgQRBgIIEQYiCBEGAgwRBiIMEQYCEBEGIhARBgIUEQYiFBEGAhgRBiIYEQYCHBEGIhwRBgIgEQYiIBBACAkACQCADRQ0AA0AgACAEaiIDIAIgBGoiBSkDACABIARqIgYpAwCFIARBkIAEaikDAIUgAykDAIU3AwAgA0EIaiIDIAVBCGopAwAgBkEIaikDAIUgBEGYgARqKQMAhSADKQMAhTcDACAEQRBqIgRBgAhHDQAMAgsLQQAhBANAIAAgBGoiAyACIARqIgUpAwAgASAEaiIGKQMAhSAEQZCABGopAwCFNwMAIANBCGogBUEIaikDACAGQQhqKQMAhSAEQZiABGopAwCFNwMAIARBEGoiBEGACEcNAAsLC64IDAV/AX4EfwJ+An8BfgN/AX4GfwF+A38BfgJAQQAoAoCABCICIAFBCnRqIgMoAgggAUcNACADKAIMIQQgAygCACEFQQAgAygCFCIGrTcDuIgEQQAgBK0iBzcDsIgEQQAgBSABIAVBAnRuIghsIglBAnStNwOoiAQCQAJAAkACQCAERQ0AQX8hCiAFRQ0BIAhBA2whCyAIQQJ0IgStIQwgBa0hDSAGQQJGIQ4gBkF/akECSSEPQgAhEANAQQAgEDcDkIgEIA4gEFAiEXEhEiAQpyETQgAhFEEAIQEDQEEAIBQ3A6CIBCAGQQFGIBIgFEICVHFyIRUgECAUhFAiAyAPcSEWQQJBACADGyEXQX8gAUEBakEDcSAIbEF/aiARGyEYIAEgE3IhGSABIAhsIRpCACEbA0BBAEIANwPAiARBACAbNwOYiAQgFyEBAkAgFkUNAEEAQgE3A8CIBEGQkARBkIgEQZCYBEEAEANBkJAEQZCQBEGQmARBABADQQIhAQsCQCABIAhPDQAgBCAbpyIKbCAaaiABaiEDA0AgA0EAIAQgARtBACAUUCIcG2pBf2ohHQJAAkAgFQ0AIAIgHUEKdCIdaiEeDAELAkAgAUH/AHEiHg0AQQBBACkDwIgEQgF8NwPAiARBkJAEQZCIBEGQmARBABADQZCQBEGQkARBkJgEQQAQAwsgHUEKdCEdIB5BA3RBkJAEaiEeCyACIANBCnRqIAIgHWogAiAeKQMAIh9CIIinIAVwIAogGRsiHSAEbCABIAFBACAbIB2tUSIdGyIeIBwbIBpqIB4gC2ogERsgAUUgHXJrIhwgGGqtIB9C/////w+DIh8gH35CIIggHK1+QiCIfSAMgqdqQQp0akEBEAMgA0EBaiEDIAFBAWoiASAISQ0ACwsgG0IBfCIbIA1SDQALIBRCAXwiFKchASAUQgRSDQALIBBCAXwiECAHUg0ACwsgCUEMdEGAeGohFSAFQX9qIgpFDQIMAQtBAEIDNwOgiARBACAEQX9qrTcDkIgEQYB4IRULIAIgFWohGiAIQQx0IRFBACEIA0AgAiARIAhBAWoiCGxqQYB4aiEeQXghBEEAIRwDQCAaIARqIgFBCGoiAyADKQMAIB4gHGoiAykDAIU3AwAgAUEQaiIdIB0pAwAgA0EIaikDAIU3AwAgAUEYaiIdIB0pAwAgA0EQaikDAIU3AwAgAUEgaiIBIAEpAwAgA0EYaikDAIU3AwAgHEEgaiEcIARBIGoiBEH4B0kNAAsgCCAKRw0ACwsgAiAVaiEcQXghAQNAIAIgAWoiA0EIaiAcIAFqIgRBCGopAwA3AwAgBEEQaikDACEfIARBGGopAwAhGyADQSBqIARBIGopAwA3AwAgA0EYaiAbNwMAIANBEGogHzcDACABQSBqIgFB+AdJDQALCws=",hash:"2b50b0d6"};class C{constructor(){this.mutex=Promise.resolve()}lock(){let A=()=>{};return this.mutex=this.mutex.then(()=>new Promise(A)),new Promise(I=>{A=I})}dispatch(A){return I(this,void 0,void 0,function*(){const I=yield this.lock();try{return yield Promise.resolve(A())}finally{I()}})}}const B="undefined"!=typeof globalThis?globalThis:"undefined"!=typeof self?self:"undefined"!=typeof window?window:global,Q=null!==(i=B.Buffer)&&void 0!==i?i:null,E=B.TextEncoder?new B.TextEncoder:null;function h(A,I){return(15&A)+(A>>6|A>>3&8)<<4|(15&I)+(I>>6|I>>3&8)}function w(A,I){const i=I.length>>1;for(let g=0;g<i;g++){const i=g<<1;A[g]=h(I.charCodeAt(i),I.charCodeAt(i+1))}}const e="a".charCodeAt(0)-10,t="0".charCodeAt(0);function o(A,I,i){let g=0;for(let C=0;C<i;C++){let i=I[C]>>>4;A[g++]=i>9?i+e:i+t,i=15&I[C],A[g++]=i>9?i+e:i+t}return String.fromCharCode.apply(null,A)}const n=null!==Q?A=>{if("string"==typeof A){const I=Q.from(A,"utf8");return new Uint8Array(I.buffer,I.byteOffset,I.length)}if(Q.isBuffer(A))return new Uint8Array(A.buffer,A.byteOffset,A.length);if(ArrayBuffer.isView(A))return new Uint8Array(A.buffer,A.byteOffset,A.byteLength);throw new Error("Invalid data type!")}:A=>{if("string"==typeof A)return E.encode(A);if(ArrayBuffer.isView(A))return new Uint8Array(A.buffer,A.byteOffset,A.byteLength);throw new Error("Invalid data type!")},f="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/",r=new Uint8Array(256);for(let A=0;A<64;A++)r[f.charCodeAt(A)]=A;function F(A,I=!0){const i=A.length,g=i%3,C=[],B=i-g;for(let I=0;I<B;I+=3){const i=(A[I]<<16&16711680)+(A[I+1]<<8&65280)+(255&A[I+2]),g=f.charAt(i>>18&63)+f.charAt(i>>12&63)+f.charAt(i>>6&63)+f.charAt(63&i);C.push(g)}if(1===g){const g=A[i-1],B=f.charAt(g>>2),Q=f.charAt(g<<4&63);C.push(`${B}${Q}`),I&&C.push("==")}else if(2===g){const g=(A[i-2]<<8)+A[i-1],B=f.charAt(g>>10),Q=f.charAt(g>>4&63),E=f.charAt(g<<2&63);C.push(`${B}${Q}${E}`),I&&C.push("=")}return C.join("")}function D(A){let I=Math.floor(.75*A.length);const i=A.length;return"="===A[i-1]&&(I-=1,"="===A[i-2]&&(I-=1)),I}function a(A){const I=D(A),i=A.length,g=new Uint8Array(I);let C=0;for(let I=0;I<i;I+=4){const i=r[A.charCodeAt(I)],B=r[A.charCodeAt(I+1)],Q=r[A.charCodeAt(I+2)],E=r[A.charCodeAt(I+3)];g[C]=i<<2|B>>4,C+=1,g[C]=(15&B)<<4|Q>>2,C+=1,g[C]=(3&Q)<<6|63&E,C+=1}return g}const s=16384,U=new C,S=new Map;function c(A,i){return I(this,void 0,void 0,function*(){let g=null,C=null,B=!1;if("undefined"==typeof WebAssembly)throw new Error("WebAssembly is not supported in this environment!");const Q=()=>new DataView(g.exports.memory.buffer).getUint32(g.exports.STATE_SIZE,!0),E=U.dispatch(()=>I(this,void 0,void 0,function*(){if(!S.has(A.name)){const I=a(A.data),i=WebAssembly.compile(I.buffer);S.set(A.name,i)}const I=yield S.get(A.name);g=yield WebAssembly.instantiate(I,{})})),e=(A=null)=>{B=!0,g.exports.Hash_Init(A)},t=A=>{if(!B)throw new Error("update() called before init()");(A=>{let I=0;for(;I<A.length;){const i=A.subarray(I,I+s);I+=i.length,C.set(i),g.exports.Hash_Update(i.length)}})(n(A))},f=new Uint8Array(2*i),r=(A,I=null)=>{if(!B)throw new Error("digest() called before init()");return B=!1,g.exports.Hash_Final(I),"binary"===A?C.slice(0,i):o(f,C,i)},F=A=>"string"==typeof A?A.length<4096:A.byteLength<s;let D=F;switch(A.name){case"argon2":case"scrypt":D=()=>!0;break;case"blake2b":case"blake2s":D=(A,I)=>I<=512&&F(A);break;case"blake3":D=(A,I)=>0===I&&F(A);break;case"xxhash64":case"xxhash3":case"xxhash128":case"crc64":D=()=>!1}return yield(()=>I(this,void 0,void 0,function*(){g||(yield E);const A=g.exports.Hash_GetBuffer(),I=g.exports.memory.buffer;C=new Uint8Array(I,A,s)}))(),{getMemory:()=>C,writeMemory:(A,I=0)=>{C.set(A,I)},getExports:()=>g.exports,setMemorySize:A=>{g.exports.Hash_SetMemorySize(A);const I=g.exports.Hash_GetBuffer(),i=g.exports.memory.buffer;C=new Uint8Array(i,I,A)},init:e,update:t,digest:r,save:()=>{if(!B)throw new Error("save() can only be called after init() and before digest()");const I=g.exports.Hash_GetState(),i=Q(),C=g.exports.memory.buffer,E=new Uint8Array(C,I,i),h=new Uint8Array(4+i);return w(h,A.hash),h.set(E,4),h},load:I=>{if(!(I instanceof Uint8Array))throw new Error("load() expects an Uint8Array generated by save()");const i=g.exports.Hash_GetState(),C=Q(),E=4+C,w=g.exports.memory.buffer;if(I.length!==E)throw new Error(`Bad state length (expected ${E} bytes, got ${I.length})`);if(!function(A,I){if(A.length!==2*I.length)return!1;for(let i=0;i<I.length;i++){const g=i<<1;if(I[i]!==h(A.charCodeAt(g),A.charCodeAt(g+1)))return!1}return!0}(A.hash,I.subarray(0,4)))throw new Error("This state was written by an incompatible hash implementation");const e=I.subarray(4);new Uint8Array(w,i,C).set(e),B=!0},calculate:(A,I=null,B=null)=>{if(!D(A,I))return e(I),t(A),r("hex",B);const Q=n(A);return C.set(Q),g.exports.Hash_Calculate(Q.length,I,B),o(f,C,i)},hashLength:i}})}var k={name:"blake2b",data:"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",hash:"22cf500a"};function G(A){return!Number.isInteger(A)||A<8||A>512||A%8!=0?new Error("Invalid variant! Valid values: 8, 16, ..., 512"):null}function p(A=512,I=null){if(G(A))return Promise.reject(G(A));let i=null,g=A;if(null!==I){if(i=n(I),i.length>64)return Promise.reject(new Error("Max key length is 64 bytes"));C=A,B=i.length,g=C|B<<16}var C,B;const Q=A/8;return c(k,Q).then(A=>{g>512&&A.writeMemory(i),A.init(g);const I={init:g>512?()=>(A.writeMemory(i),A.init(g),I):()=>(A.init(g),I),update:i=>(A.update(i),I),digest:I=>A.digest(I),save:()=>A.save(),load:i=>(A.load(i),I),blockSize:128,digestSize:Q};return I})}new C;const y=new DataView(new ArrayBuffer(4));function H(A){return y.setInt32(0,A,!0),new Uint8Array(y.buffer)}function u(A,i,g){return I(this,void 0,void 0,function*(){if(g<=64){const A=yield p(8*g);return A.update(H(g)),A.update(i),A.digest("binary")}const I=Math.ceil(g/32)-2,C=new Uint8Array(g);A.init(),A.update(H(g)),A.update(i);let B=A.digest("binary");C.set(B.subarray(0,32),0);for(let i=1;i<I;i++)A.init(),A.update(B),B=A.digest("binary"),C.set(B.subarray(0,32),32*i);const Q=g-32*I;let E;return 64===Q?(E=A,E.init()):E=yield p(8*Q),E.update(B),B=E.digest("binary"),C.set(B.subarray(0,Q),32*I),C})}function Y(A){return I(this,void 0,void 0,function*(){var I;const{parallelism:i,iterations:C,hashLength:B}=A,Q=n(A.password),E=n(A.salt),h=function(A){switch(A){case"d":return 0;case"i":return 1;default:return 2}}(A.hashType),{memorySize:e}=A,t=n(null!==(I=A.secret)&&void 0!==I?I:""),[f,r]=yield Promise.all([c(g,1024),p(512)]);f.setMemorySize(1024*e+1024);const D=new Uint8Array(24),a=new DataView(D.buffer);a.setInt32(0,i,!0),a.setInt32(4,B,!0),a.setInt32(8,e,!0),a.setInt32(12,C,!0),a.setInt32(16,19,!0),a.setInt32(20,h,!0),f.writeMemory(D,1024*e),r.init(),r.update(D),r.update(H(Q.length)),r.update(Q),r.update(H(E.length)),r.update(E),r.update(H(t.length)),r.update(t),r.update(H(0));const s=4*Math.floor(e/(4*i)),U=new Uint8Array(72),S=r.digest("binary");U.set(S);for(let A=0;A<i;A++){U.set(H(0),64),U.set(H(A),68);let I=A*s,i=yield u(r,U,1024);f.writeMemory(i,1024*I),I+=1,U.set(H(1),64),i=yield u(r,U,1024),f.writeMemory(i,1024*I)}const k=new Uint8Array(1024);w(k,f.calculate(new Uint8Array([]),e));const G=yield u(r,k,B);if("hex"===A.outputType){return o(new Uint8Array(2*B),G,B)}return"encoded"===A.outputType?function(A,I,i){const g=[`m=${I.memorySize}`,`t=${I.iterations}`,`p=${I.parallelism}`].join(",");return`$argon2${I.hashType}$v=19$${g}$${F(A,!1)}$${F(i,!1)}`}(E,A,G):G})}const V=A=>{var I;if(!A||"object"!=typeof A)throw new Error("Invalid options parameter. It requires an object.");if(!A.password)throw new Error("Password must be specified");if(A.password=n(A.password),A.password.length<1)throw new Error("Password must be specified");if(!A.salt)throw new Error("Salt must be specified");if(A.salt=n(A.salt),A.salt.length<8)throw new Error("Salt should be at least 8 bytes long");if(A.secret=n(null!==(I=A.secret)&&void 0!==I?I:""),!Number.isInteger(A.iterations)||A.iterations<1)throw new Error("Iterations should be a positive number");if(!Number.isInteger(A.parallelism)||A.parallelism<1)throw new Error("Parallelism should be a positive number");if(!Number.isInteger(A.hashLength)||A.hashLength<4)throw new Error("Hash length should be at least 4 bytes.");if(!Number.isInteger(A.memorySize))throw new Error("Memory size should be specified.");if(A.memorySize<8*A.parallelism)throw new Error("Memory size should be at least 8 * parallelism.");if(void 0===A.outputType&&(A.outputType="hex"),!["hex","binary","encoded"].includes(A.outputType))throw new Error(`Insupported output type ${A.outputType}. Valid values: [\'hex\', \'binary\', \'encoded\']`)};A.argon2Verify=function(A){return I(this,void 0,void 0,function*(){(A=>{if(!A||"object"!=typeof A)throw new Error("Invalid options parameter. It requires an object.");if(void 0===A.hash||"string"!=typeof A.hash)throw new Error("Hash should be specified")})(A);const I=((A,I,i)=>{const g=I.match(/^\\$argon2(id|i|d)\\$v=([0-9]+)\\$((?:[mtp]=[0-9]+,){2}[mtp]=[0-9]+)\\$([A-Za-z0-9+/]+)\\$([A-Za-z0-9+/]+)$/);if(!g)throw new Error("Invalid hash");const[,C,B,Q,E,h]=g;if("19"!==B)throw new Error(`Unsupported version: ${B}`);const w={},e={m:"memorySize",p:"parallelism",t:"iterations"};for(const A of Q.split(",")){const[I,i]=A.split("=");w[e[I]]=Number(i)}return Object.assign(Object.assign({},w),{password:A,secret:i,hashType:C,salt:a(E),hashLength:D(h),outputType:"encoded"})})(A.password,A.hash,A.secret);V(I);const i=A.hash.lastIndexOf("$")+1;return(yield Y(I)).substring(i)===A.hash.substring(i)})},A.argon2d=function(A){return I(this,void 0,void 0,function*(){return V(A),Y(Object.assign(Object.assign({},A),{hashType:"d"}))})},A.argon2i=function(A){return I(this,void 0,void 0,function*(){return V(A),Y(Object.assign(Object.assign({},A),{hashType:"i"}))})},A.argon2id=function(A){return I(this,void 0,void 0,function*(){return V(A),Y(Object.assign(Object.assign({},A),{hashType:"id"}))})}});\n',r=`{
  "description": "Known-answer vectors for Slate's encryption format. See docs/encryption.md, Appendix A.",
  "generator": "scripts/encryption-vectors.py",
  "passwords": [
    "Ångström correct horse ✓",
    "Ångström correct horse ✓"
  ],
  "passwordNote": "The second is the first in decomposed form (NFD); both must open the keyring, because passwords are NFC-normalized.",
  "recoveryKey": "9WA7-10V0-A7DA-7CSM-6PHY-MBCT-6BEB-VP19-T2HQ-RYA3-JS9N-7X6N-FDDG-DZEZ",
  "recoveryKeyBytes": "4f1470836051daa3b33435a3ea2d9a32dcbdd829d0a37c7943965353f4d57b5b",
  "vaultKeys": {
    "0a1b2c3d": "49868fc2897be553233df890c3cdde89d484ce022765722d6e1fff11985ac5d5",
    "4e5f6071": "0c95ae395b52e032ea60014aef74dbdfd1029d9c0ca9ccf9dd4e14ff3aecc110"
  },
  "keyring": {
    "format": "slate-keyring",
    "version": 1,
    "current": "4e5f6071",
    "keys": [
      {
        "id": "0a1b2c3d",
        "created": "2026-01-01T00:00:00.000Z",
        "wraps": [
          {
            "type": "password",
            "created": "2026-06-01T00:00:00.000Z",
            "kdf": {
              "alg": "argon2id",
              "v": 19,
              "m": 65536,
              "t": 3,
              "p": 1,
              "salt": "kdfeFJCWvrTq340Nz6nlKg=="
            },
            "nonce": "/pvicEzbxtpkqXUR",
            "wrapped": "93nY+I5gM3JujYJ5eiB5oyNbq+tsrvSavyJxOAKeiUmgzNPCQCA5dM7/XnAsJBcb"
          },
          {
            "type": "recovery",
            "created": "2026-06-01T00:00:00.000Z",
            "kdf": {
              "alg": "hkdf-sha256",
              "salt": "eNRQyRTcD7v/8M/8nJ+PoA==",
              "info": "slate recovery v1"
            },
            "nonce": "ijvt5ztQsi873AH+",
            "wrapped": "gfvQJEnB0d7Og5pbSqXXMvLHsXzQkGVo0zS9beGA2juAl1zKYjDpATLEZyF+HrXN"
          }
        ]
      },
      {
        "id": "4e5f6071",
        "created": "2026-06-01T00:00:00.000Z",
        "wraps": [
          {
            "type": "password",
            "created": "2026-06-01T00:00:00.000Z",
            "kdf": {
              "alg": "argon2id",
              "v": 19,
              "m": 65536,
              "t": 3,
              "p": 1,
              "salt": "kdfeFJCWvrTq340Nz6nlKg=="
            },
            "nonce": "8ecAZrfr2Wm0RRjj",
            "wrapped": "wmp3AVQkgKWadD443bFG3bvfPGAZlORGxMw/dYsAIoKz6LYqz8qR2i0OtzIgVlx8"
          },
          {
            "type": "recovery",
            "created": "2026-06-01T00:00:00.000Z",
            "kdf": {
              "alg": "hkdf-sha256",
              "salt": "eNRQyRTcD7v/8M/8nJ+PoA==",
              "info": "slate recovery v1"
            },
            "nonce": "ByfOxfjM//u0wl3H",
            "wrapped": "fRWTdZkfmRqrXPsneyPe6m/Vr6uqwdBst8j3DM/aJe25ujQCteZ5UEOnSkUL9Qf8"
          }
        ]
      }
    ]
  },
  "tokens": [
    {
      "kind": "inline",
      "plaintext": "hunter2",
      "token": "slate-enc:1:inline:4e5f6071:HG81bik6MkHBThvCPUAqPf0whJZ8IgxP1ya5zf7M0tpEbpHtUgmsbkWiWB+Lwd7U5WxW54IQ2vP8onxv",
      "note": "a short secret under the current key"
    },
    {
      "kind": "inline",
      "plaintext": "hunter2",
      "token": "slate-enc:1:inline:0a1b2c3d:wBruZZVFrtX6hEYMN1qDKAFy6yNsSF3GsM3FJNjXJxu/bhlGm1ScgNbclcP90tKpH32YNHJloq/rvSMe",
      "note": "the same secret under the older key"
    },
    {
      "kind": "inline",
      "plaintext": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "token": "slate-enc:1:inline:4e5f6071:/9j1dfzZWVGdRvZ4mIkIbssNemBWBS1WXbrvp+eTQriayn8A7hC1+Tahex8uyIyjoqSPaJQa29tx6xxT",
      "note": "31 bytes: pads to exactly one 32-byte block"
    },
    {
      "kind": "inline",
      "plaintext": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "token": "slate-enc:1:inline:4e5f6071:9Gg163eVGuXmq2VJXx6xtOnNkPONOb/y+9j3O4uDNPVC7iHwLDh/UT2ynkdz853H//1TVKAoXepMOEOmqKm1G5KG5N7NwysIOnD6Zvm6yyz36uBu3wIBYO6/4pU=",
      "note": "32 bytes: needs a second block for the 0x80"
    },
    {
      "kind": "inline",
      "plaintext": "line one\\nline two\\n",
      "token": "slate-enc:1:inline:4e5f6071:hBfHvitflaOxwdR369Ni3no/XSeRoDaS2DiNQjat5sDMxgDtbTpq+bVU7YumU0+7fbTGMwuuWA8VpvSh",
      "note": "a selection spanning lines"
    },
    {
      "kind": "note",
      "plaintext": "# Taxes 2026\\n\\nTotal owed: €1,234.56 — see [[Accountant]] #finance\\n\\n- [ ] File by April 15 📅 2027-04-15\\n- [x] Gather 1099s\\n\\n> Nothing here should be readable without the password.\\n\\nÜnïcödé, 中文, emoji 🔐, and a line that is long enough to push this body past one padding block of 256 bytes.\\n",
      "token": "slate-enc:1:note:4e5f6071:y8G7AVlSDmqJZLxVG8w5HRJOrMZj+J7DhFYARdbmcrRwFqZ3XrW4AzVCQARUpqvsK904ahV6xzVH+6Jui5bMvbwgeyGSvi6nyhEtSE/IyQCSnLzHdojhfjghX6qNP1fhs342yghwK+fxNintoL4mIYPbaFSZ/VTb8su5d2FMEUSFpgbBVpueqes7Ij0smo/E4kZfVMgoi7lWWipzjBcThBnHf7FkR1DUHdLthvOJT7JQ6uFTChemw6EKBXVXaL1a+s4J0NmMHgCsnOK3pZrjLbAW3p3CGXTzF3AScBHbR/HI3r3k5F4TdYi1uGyKWfkZaahsiWfwUzJg9TSE/Hsii7gmearifaDqpYSkfM5pv2x97hTevHjP7wv6TjB88Ilz6JyjusL2XIIYIneK3VNmqeUIx3H5Wn2tdb3FW/bgbC9ZHbxAZ6nKCiXIObm9lcZLPZAk2F4UhhiyFHAqtxrSlZwqZDJe6QJHxaZWfZFqteApYPzvgn4Rv/xPv5VPi5+qv9JcmBD009+0x+GtKbAQxdi+8faV9HvpxklEnEw3PzpLgG2fddHIQXkCU4KEtdEZOBQXlaOsh6+jCi15tl0ubNRpehCrUrCBlb/nLR/z/vwcpWmBQ8XIc6sh31QVhsg/WOk4usMuoYEtp9hwsQ+/h5qbAg6q847PMVIffbUcXHNPxBsKNTiVJTwT5g2otgstW33nrOAGNvAgT99F",
      "note": "a note body over one 256-byte block"
    },
    {
      "kind": "note",
      "plaintext": "",
      "token": "slate-enc:1:note:4e5f6071:Y1jVHp+PnsLyeHLstqDVcDFVVT/THQgs4Hm5ZuuinLSdqurreQ0m0OGt30Rc0Gb+vSpAvBKLmy4mKkWJev2SYACUSMMggrYHAzV4x4y95jZTxWuWT00B5HrKSDfRjLd9zd6HqJJ2SAz6uAdbiuP4CuX5fnCe0HHO2WOPYUdgFREJrmakJUs4Dvy/CJaMytzpkDfv1DoEZCrlfR+v2MrfsUnQ7QW7ISQZirgkrlKfDn5VBkrMXY0aO2ApTfZ6LxMbEeilRzu5Zd0Fy7SvpAEdmjyLg+Bv9CuOukQFVIAfEZdFjfYtISWqZslV+XE9z1e94K0AVp5J3KWBb0hq/oSTmrDnutr+KdnvJn0LkKsf8N65c/snTMM216jshtw=",
      "note": "an empty body"
    },
    {
      "kind": "note",
      "plaintext": "\uFEFFStarts with a byte-order mark\\r\\nand CRLF line endings\\r\\n",
      "token": "slate-enc:1:note:4e5f6071:0uQhcOcEMrKC0RaejybvPoeyDK3CI9lrP+bAI9AstOvXm2rwgVVinJNylMu05g9CFqdthgahe0X3NIbO0c8phgQGMUGMcwA4DjjVYDODCUsTHRiS/cFOPjc64B4U1BgFWbyhAUg38ik5KZgulVeF4CMlz1aniOwCzfZea9Wws1GyGbjsq1DEQAXU2DsdEW0qyd33eWhuUoK1hRvoJV/5RXkrKehjEqj+WYl/6I+rzgNWls7VxEKRJceOJ4O1hloyfenxxdxYLhkLG6pS8W0Ca/kOoJDOdwpkYoiUJQIALVDrxRgJLLgoAxlTlAJDIAvqSotZRdaBUTxRYUZwLtxICVi7ryG1ItPj8/dY+tFaJm70ni95HiDKXPV/CBQ=",
      "note": "BOM and CRLF survive exactly"
    }
  ],
  "notes": [
    {
      "name": "front matter and an encrypted body",
      "encrypted": "---\\ntags: [finance, taxes]\\nkeywords: [1099, brokerage]\\n---\\n\`\`\`slate-encrypted\\nslate-enc:1:note:4e5f6071:y8G7AVlSDmqJZLxVG8w5HRJOrMZj+J7DhFYARdbmcrRwFqZ3XrW4AzVCQARUpqvsK904ahV6xzVH+6Jui5bMvbwgeyGSvi6nyhEtSE/IyQCSnLzHdojhfjghX6qNP1fhs342yghwK+fxNintoL4mIYPbaFSZ/VTb8su5d2FMEUSFpgbBVpueqes7Ij0smo/E4kZfVMgoi7lWWipzjBcThBnHf7FkR1DUHdLthvOJT7JQ6uFTChemw6EKBXVXaL1a+s4J0NmMHgCsnOK3pZrjLbAW3p3CGXTzF3AScBHbR/HI3r3k5F4TdYi1uGyKWfkZaahsiWfwUzJg9TSE/Hsii7gmearifaDqpYSkfM5pv2x97hTevHjP7wv6TjB88Ilz6JyjusL2XIIYIneK3VNmqeUIx3H5Wn2tdb3FW/bgbC9ZHbxAZ6nKCiXIObm9lcZLPZAk2F4UhhiyFHAqtxrSlZwqZDJe6QJHxaZWfZFqteApYPzvgn4Rv/xPv5VPi5+qv9JcmBD009+0x+GtKbAQxdi+8faV9HvpxklEnEw3PzpLgG2fddHIQXkCU4KEtdEZOBQXlaOsh6+jCi15tl0ubNRpehCrUrCBlb/nLR/z/vwcpWmBQ8XIc6sh31QVhsg/WOk4usMuoYEtp9hwsQ+/h5qbAg6q847PMVIffbUcXHNPxBsKNTiVJTwT5g2otgstW33nrOAGNvAgT99F\\n\`\`\`\\n",
      "decrypted": "---\\ntags: [finance, taxes]\\nkeywords: [1099, brokerage]\\n---\\n# Taxes 2026\\n\\nTotal owed: €1,234.56 — see [[Accountant]] #finance\\n\\n- [ ] File by April 15 📅 2027-04-15\\n- [x] Gather 1099s\\n\\n> Nothing here should be readable without the password.\\n\\nÜnïcödé, 中文, emoji 🔐, and a line that is long enough to push this body past one padding block of 256 bytes.\\n"
    },
    {
      "name": "no front matter",
      "encrypted": "\`\`\`slate-encrypted\\nslate-enc:1:note:4e5f6071:y8G7AVlSDmqJZLxVG8w5HRJOrMZj+J7DhFYARdbmcrRwFqZ3XrW4AzVCQARUpqvsK904ahV6xzVH+6Jui5bMvbwgeyGSvi6nyhEtSE/IyQCSnLzHdojhfjghX6qNP1fhs342yghwK+fxNintoL4mIYPbaFSZ/VTb8su5d2FMEUSFpgbBVpueqes7Ij0smo/E4kZfVMgoi7lWWipzjBcThBnHf7FkR1DUHdLthvOJT7JQ6uFTChemw6EKBXVXaL1a+s4J0NmMHgCsnOK3pZrjLbAW3p3CGXTzF3AScBHbR/HI3r3k5F4TdYi1uGyKWfkZaahsiWfwUzJg9TSE/Hsii7gmearifaDqpYSkfM5pv2x97hTevHjP7wv6TjB88Ilz6JyjusL2XIIYIneK3VNmqeUIx3H5Wn2tdb3FW/bgbC9ZHbxAZ6nKCiXIObm9lcZLPZAk2F4UhhiyFHAqtxrSlZwqZDJe6QJHxaZWfZFqteApYPzvgn4Rv/xPv5VPi5+qv9JcmBD009+0x+GtKbAQxdi+8faV9HvpxklEnEw3PzpLgG2fddHIQXkCU4KEtdEZOBQXlaOsh6+jCi15tl0ubNRpehCrUrCBlb/nLR/z/vwcpWmBQ8XIc6sh31QVhsg/WOk4usMuoYEtp9hwsQ+/h5qbAg6q847PMVIffbUcXHNPxBsKNTiVJTwT5g2otgstW33nrOAGNvAgT99F\\n\`\`\`\\n",
      "decrypted": "# Taxes 2026\\n\\nTotal owed: €1,234.56 — see [[Accountant]] #finance\\n\\n- [ ] File by April 15 📅 2027-04-15\\n- [x] Gather 1099s\\n\\n> Nothing here should be readable without the password.\\n\\nÜnïcödé, 中文, emoji 🔐, and a line that is long enough to push this body past one padding block of 256 bytes.\\n"
    },
    {
      "name": "stray text outside the fence stays where it was",
      "encrypted": "---\\ntags: [finance, taxes]\\nkeywords: [1099, brokerage]\\n---\\nAdded elsewhere.\\n\`\`\`slate-encrypted\\nslate-enc:1:note:4e5f6071:y8G7AVlSDmqJZLxVG8w5HRJOrMZj+J7DhFYARdbmcrRwFqZ3XrW4AzVCQARUpqvsK904ahV6xzVH+6Jui5bMvbwgeyGSvi6nyhEtSE/IyQCSnLzHdojhfjghX6qNP1fhs342yghwK+fxNintoL4mIYPbaFSZ/VTb8su5d2FMEUSFpgbBVpueqes7Ij0smo/E4kZfVMgoi7lWWipzjBcThBnHf7FkR1DUHdLthvOJT7JQ6uFTChemw6EKBXVXaL1a+s4J0NmMHgCsnOK3pZrjLbAW3p3CGXTzF3AScBHbR/HI3r3k5F4TdYi1uGyKWfkZaahsiWfwUzJg9TSE/Hsii7gmearifaDqpYSkfM5pv2x97hTevHjP7wv6TjB88Ilz6JyjusL2XIIYIneK3VNmqeUIx3H5Wn2tdb3FW/bgbC9ZHbxAZ6nKCiXIObm9lcZLPZAk2F4UhhiyFHAqtxrSlZwqZDJe6QJHxaZWfZFqteApYPzvgn4Rv/xPv5VPi5+qv9JcmBD009+0x+GtKbAQxdi+8faV9HvpxklEnEw3PzpLgG2fddHIQXkCU4KEtdEZOBQXlaOsh6+jCi15tl0ubNRpehCrUrCBlb/nLR/z/vwcpWmBQ8XIc6sh31QVhsg/WOk4usMuoYEtp9hwsQ+/h5qbAg6q847PMVIffbUcXHNPxBsKNTiVJTwT5g2otgstW33nrOAGNvAgT99F\\n\`\`\`\\nAlso added.\\n",
      "decrypted": "---\\ntags: [finance, taxes]\\nkeywords: [1099, brokerage]\\n---\\nAdded elsewhere.\\n# Taxes 2026\\n\\nTotal owed: €1,234.56 — see [[Accountant]] #finance\\n\\n- [ ] File by April 15 📅 2027-04-15\\n- [x] Gather 1099s\\n\\n> Nothing here should be readable without the password.\\n\\nÜnïcödé, 中文, emoji 🔐, and a line that is long enough to push this body past one padding block of 256 bytes.\\nAlso added.\\n"
    },
    {
      "name": "CRLF front matter and fence",
      "encrypted": "---\\r\\ntags: [x]\\r\\n---\\r\\n\`\`\`slate-encrypted\\r\\nslate-enc:1:note:4e5f6071:y8G7AVlSDmqJZLxVG8w5HRJOrMZj+J7DhFYARdbmcrRwFqZ3XrW4AzVCQARUpqvsK904ahV6xzVH+6Jui5bMvbwgeyGSvi6nyhEtSE/IyQCSnLzHdojhfjghX6qNP1fhs342yghwK+fxNintoL4mIYPbaFSZ/VTb8su5d2FMEUSFpgbBVpueqes7Ij0smo/E4kZfVMgoi7lWWipzjBcThBnHf7FkR1DUHdLthvOJT7JQ6uFTChemw6EKBXVXaL1a+s4J0NmMHgCsnOK3pZrjLbAW3p3CGXTzF3AScBHbR/HI3r3k5F4TdYi1uGyKWfkZaahsiWfwUzJg9TSE/Hsii7gmearifaDqpYSkfM5pv2x97hTevHjP7wv6TjB88Ilz6JyjusL2XIIYIneK3VNmqeUIx3H5Wn2tdb3FW/bgbC9ZHbxAZ6nKCiXIObm9lcZLPZAk2F4UhhiyFHAqtxrSlZwqZDJe6QJHxaZWfZFqteApYPzvgn4Rv/xPv5VPi5+qv9JcmBD009+0x+GtKbAQxdi+8faV9HvpxklEnEw3PzpLgG2fddHIQXkCU4KEtdEZOBQXlaOsh6+jCi15tl0ubNRpehCrUrCBlb/nLR/z/vwcpWmBQ8XIc6sh31QVhsg/WOk4usMuoYEtp9hwsQ+/h5qbAg6q847PMVIffbUcXHNPxBsKNTiVJTwT5g2otgstW33nrOAGNvAgT99F\\r\\n\`\`\`\\r\\n",
      "decrypted": "---\\r\\ntags: [x]\\r\\n---\\r\\n# Taxes 2026\\n\\nTotal owed: €1,234.56 — see [[Accountant]] #finance\\n\\n- [ ] File by April 15 📅 2027-04-15\\n- [x] Gather 1099s\\n\\n> Nothing here should be readable without the password.\\n\\nÜnïcödé, 中文, emoji 🔐, and a line that is long enough to push this body past one padding block of 256 bytes.\\n"
    },
    {
      "name": "inline selections under two keys",
      "encrypted": "---\\ntags: [finance, taxes]\\nkeywords: [1099, brokerage]\\n---\\nBank login: \`slate-enc:1:inline:4e5f6071:HG81bik6MkHBThvCPUAqPf0whJZ8IgxP1ya5zf7M0tpEbpHtUgmsbkWiWB+Lwd7U5WxW54IQ2vP8onxv\` — the old one was \`slate-enc:1:inline:0a1b2c3d:wBruZZVFrtX6hEYMN1qDKAFy6yNsSF3GsM3FJNjXJxu/bhlGm1ScgNbclcP90tKpH32YNHJloq/rvSMe\`.\\n",
      "decrypted": "---\\ntags: [finance, taxes]\\nkeywords: [1099, brokerage]\\n---\\nBank login: hunter2 — the old one was hunter2.\\n"
    },
    {
      "name": "an example token inside another code block is left alone",
      "encrypted": "# Format\\n\\n~~~markdown\\n\`\`\`slate-encrypted\\nslate-enc:1:note:7f3a9c2e:zqatgHxTc1Loz4r/e6wFty9l6ih4D7BfNXY9QKUDtSM=\\n\`\`\`\\n~~~\\n",
      "decrypted": "# Format\\n\\n~~~markdown\\n\`\`\`slate-encrypted\\nslate-enc:1:note:7f3a9c2e:zqatgHxTc1Loz4r/e6wFty9l6ih4D7BfNXY9QKUDtSM=\\n\`\`\`\\n~~~\\n"
    }
  ],
  "invalid": [
    {
      "why": "one ciphertext bit flipped",
      "kind": "inline",
      "token": "slate-enc:1:inline:4e5f6071:HG81bik6MkHBThvCPUAqPf0whJZ9IgxP1ya5zf7M0tpEbpHtUgmsbkWiWB+Lwd7U5WxW54IQ2vP8onxv"
    },
    {
      "why": "a note token relabelled as inline",
      "kind": "inline",
      "token": "slate-enc:1:inline:4e5f6071:y8G7AVlSDmqJZLxVG8w5HRJOrMZj+J7DhFYARdbmcrRwFqZ3XrW4AzVCQARUpqvsK904ahV6xzVH+6Jui5bMvbwgeyGSvi6nyhEtSE/IyQCSnLzHdojhfjghX6qNP1fhs342yghwK+fxNintoL4mIYPbaFSZ/VTb8su5d2FMEUSFpgbBVpueqes7Ij0smo/E4kZfVMgoi7lWWipzjBcThBnHf7FkR1DUHdLthvOJT7JQ6uFTChemw6EKBXVXaL1a+s4J0NmMHgCsnOK3pZrjLbAW3p3CGXTzF3AScBHbR/HI3r3k5F4TdYi1uGyKWfkZaahsiWfwUzJg9TSE/Hsii7gmearifaDqpYSkfM5pv2x97hTevHjP7wv6TjB88Ilz6JyjusL2XIIYIneK3VNmqeUIx3H5Wn2tdb3FW/bgbC9ZHbxAZ6nKCiXIObm9lcZLPZAk2F4UhhiyFHAqtxrSlZwqZDJe6QJHxaZWfZFqteApYPzvgn4Rv/xPv5VPi5+qv9JcmBD009+0x+GtKbAQxdi+8faV9HvpxklEnEw3PzpLgG2fddHIQXkCU4KEtdEZOBQXlaOsh6+jCi15tl0ubNRpehCrUrCBlb/nLR/z/vwcpWmBQ8XIc6sh31QVhsg/WOk4usMuoYEtp9hwsQ+/h5qbAg6q847PMVIffbUcXHNPxBsKNTiVJTwT5g2otgstW33nrOAGNvAgT99F"
    },
    {
      "why": "key ID changed to the other key",
      "kind": "note",
      "token": "slate-enc:1:note:0a1b2c3d:y8G7AVlSDmqJZLxVG8w5HRJOrMZj+J7DhFYARdbmcrRwFqZ3XrW4AzVCQARUpqvsK904ahV6xzVH+6Jui5bMvbwgeyGSvi6nyhEtSE/IyQCSnLzHdojhfjghX6qNP1fhs342yghwK+fxNintoL4mIYPbaFSZ/VTb8su5d2FMEUSFpgbBVpueqes7Ij0smo/E4kZfVMgoi7lWWipzjBcThBnHf7FkR1DUHdLthvOJT7JQ6uFTChemw6EKBXVXaL1a+s4J0NmMHgCsnOK3pZrjLbAW3p3CGXTzF3AScBHbR/HI3r3k5F4TdYi1uGyKWfkZaahsiWfwUzJg9TSE/Hsii7gmearifaDqpYSkfM5pv2x97hTevHjP7wv6TjB88Ilz6JyjusL2XIIYIneK3VNmqeUIx3H5Wn2tdb3FW/bgbC9ZHbxAZ6nKCiXIObm9lcZLPZAk2F4UhhiyFHAqtxrSlZwqZDJe6QJHxaZWfZFqteApYPzvgn4Rv/xPv5VPi5+qv9JcmBD009+0x+GtKbAQxdi+8faV9HvpxklEnEw3PzpLgG2fddHIQXkCU4KEtdEZOBQXlaOsh6+jCi15tl0ubNRpehCrUrCBlb/nLR/z/vwcpWmBQ8XIc6sh31QVhsg/WOk4usMuoYEtp9hwsQ+/h5qbAg6q847PMVIffbUcXHNPxBsKNTiVJTwT5g2otgstW33nrOAGNvAgT99F"
    },
    {
      "why": "authentic, but no 0x80 padding marker",
      "kind": "inline",
      "token": "slate-enc:1:inline:4e5f6071:TJiw5ltFk5Dc6Qgqj3TEj1sCHxKqjzPmnaGKJKIyo/fI2cQvKYEvRi3ox61biWkYQaSqicmcdKJE/Gw+"
    },
    {
      "why": "authentic and padded, but not UTF-8",
      "kind": "inline",
      "token": "slate-enc:1:inline:4e5f6071:vo8rrzfgFjwN3FvLWMtlKdLQWqe9cVfgNEFG0uumUjXvWZgu79SLWrYEPe07Ts1rVw+zZJKGbun0UV6l"
    }
  ]
}
`,a=2;function o(e){const n=/^<!-- slate-recovery-kit (\d+) -->/.exec(e??"");return n?Number(n[1]):0}function s(){return[["decrypt.html",i.replace("<!--ARGON2-->",()=>`<script>
${I}
<\/script>`)],["decrypt.py",t],["test-vectors.json",r],["README.md",A]]}export{a as KIT_VERSION,s as kitFiles,o as kitVersionOf};
//# sourceMappingURL=kit-DaYewy79.js.map
