#!/usr/bin/env python3
"""
Generate docs/encryption-vectors.json, the known-answer test vectors for the
encryption format (docs/encryption.md, Appendix A).

Written in Python, independently of Slate's TypeScript, so that the two
implementations check each other: Slate's tests decrypt these vectors, and the
recovery kit's decrypt.py checks itself against them (--self-test).

Every "random" value is derived from a fixed label, so the file is reproducible:

    python3 scripts/encryption-vectors.py > docs/encryption-vectors.json
"""

import base64
import hashlib
import json
import os
import sys
import unicodedata

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src", "core", "crypto", "kit"))
from decrypt import CROCKFORD, PAD_BLOCK, password_kek, recovery_kek  # noqa: E402
from cryptography.hazmat.primitives.ciphers.aead import AESGCM  # noqa: E402


def fixed(label, n):
    return hashlib.sha256(f"slate test vector: {label}".encode()).digest()[:n]


def b64(data):
    return base64.b64encode(data).decode()


def pad(data, block):
    data = data + b"\x80"
    return data + b"\0" * (-len(data) % block)


def base32(data):
    bits = "".join(f"{b:08b}" for b in data)
    bits += "0" * (-len(bits) % 5)
    return "".join(CROCKFORD[int(bits[i : i + 5], 2)] for i in range(0, len(bits), 5))


def recovery_text(key):
    chars = base32(key) + base32(hashlib.sha256(key).digest())[:4]
    return "-".join(chars[i : i + 4] for i in range(0, len(chars), 4))


PASSWORD = unicodedata.normalize("NFC", "Ångström correct horse ✓")
KEYS = {"0a1b2c3d": fixed("vault key 1", 32), "4e5f6071": fixed("vault key 2", 32)}
CURRENT = "4e5f6071"
RECOVERY = fixed("recovery key", 32)
CREATED = {"0a1b2c3d": "2026-01-01T00:00:00.000Z", "4e5f6071": "2026-06-01T00:00:00.000Z"}
WRAPPED_AT = "2026-06-01T00:00:00.000Z"

password_kdf = {"alg": "argon2id", "v": 19, "m": 65536, "t": 3, "p": 1, "salt": b64(fixed("password salt", 16))}
recovery_kdf = {"alg": "hkdf-sha256", "salt": b64(fixed("recovery salt", 16)), "info": "slate recovery v1"}
password_kek_bytes = password_kek(PASSWORD, password_kdf)
recovery_kek_bytes = recovery_kek(RECOVERY, recovery_kdf)


def wrap(kek, key_id, kind, kdf):
    nonce = fixed(f"wrap nonce {key_id} {kind}", 12)
    sealed = AESGCM(kek).encrypt(nonce, KEYS[key_id], f"slate-keyring:1:{key_id}:{kind}".encode())
    return {"type": kind, "created": WRAPPED_AT, "kdf": kdf, "nonce": b64(nonce), "wrapped": b64(sealed)}


keyring = {
    "format": "slate-keyring",
    "version": 1,
    "current": CURRENT,
    "keys": [
        {
            "id": key_id,
            "created": CREATED[key_id],
            "wraps": [
                wrap(password_kek_bytes, key_id, "password", password_kdf),
                wrap(recovery_kek_bytes, key_id, "recovery", recovery_kdf),
            ],
        }
        for key_id in KEYS
    ],
}

counter = 0


def seal_raw(kind, key_id, padded, label=None):
    global counter
    counter += 1
    header = f"slate-enc:1:{kind}:{key_id}"
    nonce = fixed(label or f"token nonce {counter}", 12)
    data = nonce + AESGCM(KEYS[key_id]).encrypt(nonce, padded, header.encode())
    return f"{header}:{b64(data)}"


def token(kind, text, key_id=CURRENT):
    return seal_raw(kind, key_id, pad(text.encode("utf-8"), PAD_BLOCK[kind]))


BODY = (
    "# Taxes 2026\n"
    "\n"
    "Total owed: €1,234.56 — see [[Accountant]] #finance\n"
    "\n"
    "- [ ] File by April 15 📅 2027-04-15\n"
    "- [x] Gather 1099s\n"
    "\n"
    "> Nothing here should be readable without the password.\n"
    "\n"
    "Ünïcödé, 中文, emoji 🔐, and a line that is long enough to push this body past one padding block of 256 bytes.\n"
)

tokens = []


def add_token(kind, text, key_id=CURRENT, note=""):
    t = token(kind, text, key_id)
    tokens.append({"kind": kind, "plaintext": text, "token": t, "note": note})
    return t


secret_new = add_token("inline", "hunter2", note="a short secret under the current key")
secret_old = add_token("inline", "hunter2", "0a1b2c3d", note="the same secret under the older key")
add_token("inline", "x" * 31, note="31 bytes: pads to exactly one 32-byte block")
add_token("inline", "x" * 32, note="32 bytes: needs a second block for the 0x80")
add_token("inline", "line one\nline two\n", note="a selection spanning lines")
body_token = add_token("note", BODY, note="a note body over one 256-byte block")
add_token("note", "", note="an empty body")
add_token("note", "﻿Starts with a byte-order mark\r\nand CRLF line endings\r\n", note="BOM and CRLF survive exactly")

FM = "---\ntags: [finance, taxes]\nkeywords: [1099, brokerage]\n---\n"
FAKE = "slate-enc:1:note:7f3a9c2e:" + b64(fixed("not a real token", 60 + 256 - 32))

notes = [
    {
        "name": "front matter and an encrypted body",
        "encrypted": f"{FM}```slate-encrypted\n{body_token}\n```\n",
        "decrypted": FM + BODY,
    },
    {
        "name": "no front matter",
        "encrypted": f"```slate-encrypted\n{body_token}\n```\n",
        "decrypted": BODY,
    },
    {
        "name": "stray text outside the fence stays where it was",
        "encrypted": f"{FM}Added elsewhere.\n```slate-encrypted\n{body_token}\n```\nAlso added.\n",
        "decrypted": f"{FM}Added elsewhere.\n{BODY}Also added.\n",
    },
    {
        "name": "CRLF front matter and fence",
        "encrypted": f"---\r\ntags: [x]\r\n---\r\n```slate-encrypted\r\n{body_token}\r\n```\r\n",
        "decrypted": f"---\r\ntags: [x]\r\n---\r\n{BODY}",
    },
    {
        "name": "inline selections under two keys",
        "encrypted": f"{FM}Bank login: `{secret_new}` — the old one was `{secret_old}`.\n",
        "decrypted": f"{FM}Bank login: hunter2 — the old one was hunter2.\n",
    },
    {
        "name": "an example token inside another code block is left alone",
        "encrypted": f"# Format\n\n~~~markdown\n```slate-encrypted\n{FAKE}\n```\n~~~\n",
        "decrypted": f"# Format\n\n~~~markdown\n```slate-encrypted\n{FAKE}\n```\n~~~\n",
    },
]

body_payload = body_token.split(":")[4]
first = base64.b64decode(secret_new.split(":")[4])
flipped = first[:20] + bytes([first[20] ^ 1]) + first[21:]
invalid = [
    {"why": "one ciphertext bit flipped", "kind": "inline", "token": f"slate-enc:1:inline:{CURRENT}:{b64(flipped)}"},
    {"why": "a note token relabelled as inline", "kind": "inline", "token": f"slate-enc:1:inline:{CURRENT}:{body_payload}"},
    {"why": "key ID changed to the other key", "kind": "note", "token": f"slate-enc:1:note:0a1b2c3d:{body_payload}"},
    {"why": "authentic, but no 0x80 padding marker", "kind": "inline", "token": seal_raw("inline", CURRENT, b"\0" * 32)},
    {"why": "authentic and padded, but not UTF-8", "kind": "inline", "token": seal_raw("inline", CURRENT, pad(b"\xff\xfe", 32))},
]

json.dump(
    {
        "description": "Known-answer vectors for Slate's encryption format. See docs/encryption.md, Appendix A.",
        "generator": "scripts/encryption-vectors.py",
        "passwords": [PASSWORD, unicodedata.normalize("NFD", PASSWORD)],
        "passwordNote": "The second is the first in decomposed form (NFD); both must open the keyring, because passwords are NFC-normalized.",
        "recoveryKey": recovery_text(RECOVERY),
        "recoveryKeyBytes": RECOVERY.hex(),
        "vaultKeys": {k: v.hex() for k, v in KEYS.items()},
        "keyring": keyring,
        "tokens": tokens,
        "notes": notes,
        "invalid": invalid,
    },
    sys.stdout,
    ensure_ascii=False,
    indent=2,
)
sys.stdout.write("\n")
