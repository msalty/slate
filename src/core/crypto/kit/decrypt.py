#!/usr/bin/env python3
"""
Decrypt notes encrypted by Slate, without Slate.

Part of the recovery kit Slate keeps in .backstage/encryption/ (backstage/encryption/
in a vault from before Slate renamed the folder). It needs Python 3
and one library, `cryptography` (version 44 or later, for Argon2id):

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
TOKEN = r"slate-enc:\d+:[a-z]+:[0-9a-f]{8}:[A-Za-z0-9+/]+={0,2}"
FRONT_MATTER = re.compile(r"---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|\Z)")
FENCE = re.compile(r"(^|\n)```slate-encrypted[ \t]*\r?\n(" + TOKEN + r")\r?\n```[ \t]*(?:\r?\n|\Z)")
INLINE = re.compile(r"`(slate-enc:\d+:inline:[0-9a-f]{8}:[A-Za-z0-9+/]+={0,2})`")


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
    chars = re.sub(r"[\s-]", "", text.upper())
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
    stripped = padded.rstrip(b"\0")
    if not stripped.endswith(b"\x80") or len(padded) % PAD_BLOCK[kind]:
        raise DecryptError("bad padding")
    try:
        return stripped[:-1].decode("utf-8")
    except UnicodeDecodeError:
        raise DecryptError("not UTF-8") from None


def decrypt_note(text, keys, warn=lambda message: None):
    """The note with its body and every inline selection decrypted."""
    m = FRONT_MATTER.match(text) if text.startswith("---") else None
    start = m.end() if m else 0
    # Searched in the body on its own, so that `^` matches where it starts.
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
        return sys.stdin.readline().rstrip("\r\n")
    return getpass.getpass("Recovery key: " if args.recovery_key else "Password: ")


def default_keyring(vault):
    """The keyring's place in VAULT: `.backstage/`, or `backstage/` in a vault from before the rename."""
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
