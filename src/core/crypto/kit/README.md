<!-- slate-recovery-kit 1 -->
# Slate encryption: recovery kit

This folder lets you read your encrypted notes without Slate. Keep it with the
vault: it travels with every copy and backup of the vault folder. Without
`keyring.json`, and without your password or recovery key, the encrypted parts
of your notes cannot be read by anyone, including you.

| File | What it is |
| --- | --- |
| `keyring.json` | The vault's keys, each stored encrypted under your password and under your recovery key. Not secret on its own. |
| `decrypt.html` | Open it in any web browser, offline. Choose `keyring.json`, type your password or recovery key, then choose notes or paste one. |
| `decrypt.py` | The same for Python 3 with the `cryptography` package (44 or later): `python3 decrypt.py VAULT_FOLDER OUTPUT_FOLDER`. |
| `test-vectors.json` | Known answers for checking any implementation of this format: `python3 decrypt.py --self-test test-vectors.json`. |
| `README.md` | This file: the format, in full, for writing a decryptor from scratch. |

Slate rewrites these files when its format moves on. Edits made here are lost.

## What is encrypted

A note's front matter (the `---` block at the top) is never encrypted, so tags
and properties stay readable. Either the rest of the note, its **body**, is
encrypted whole, or individual **selections** inside it are. Filenames are not
encrypted. Attachments are not encrypted.

A whole note looks like this. The fence holds one line: a token.

~~~markdown
---
tags: [finance]
---
```slate-encrypted
slate-enc:1:note:4e5f6071:BASE64…
```
~~~

A selection is a token in an inline code span:

```markdown
Bank login: `slate-enc:1:inline:4e5f6071:BASE64…` — ask first.
```

Decrypting a note means replacing the fence (from its opening backticks to the
end of its closing line) with the decrypted body, and each inline code span
with its decrypted text. Anything outside the fence stays where it is.

## Primitives

- AES-256-GCM: 12-byte nonce, 16-byte tag appended to the ciphertext.
- Argon2id (RFC 9106, version 0x13), 32-byte output.
- HKDF-SHA-256, 32-byte output.
- SHA-256.
- Base64 is standard RFC 4648, with `+`, `/` and `=` padding.
- Text is UTF-8. Passwords are normalized to Unicode NFC before encoding.
  Decrypted text is used exactly as it comes out.

## Keys and the keyring

Every note and selection is encrypted with a **vault key**: 32 random bytes.
`keyring.json` stores each vault key wrapped (encrypted) under a key-encryption
key (KEK):

```json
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
```

- `id` is 8 lowercase hex characters. Tokens name the key they were made with.
- `current` is the key new text is encrypted with. Older keys stay, so older
  text still opens.
- Password KEK = Argon2id(password, salt, memory `m` KiB, `t` passes, `p`
  lanes).
- Recovery KEK = HKDF-SHA-256(input = the recovery key's 32 bytes, salt,
  info = the `info` string).
- Vault key = AES-256-GCM-decrypt(KEK, `nonce`, `wrapped`, associated data =
  `slate-keyring:1:<id>:<type>`). A wrong secret fails the tag check.
- If a key has more than one wrap of a type, try the newest (`created`) first.
- Wraps of any other `type` can be ignored.

## The recovery key

56 characters of Crockford base32 (`0123456789ABCDEFGHJKMNPQRSTVWXYZ`), written
in 14 groups of 4. Ignore case, spaces and hyphens; read `I` and `L` as `1` and
`O` as `0`.

- The first 52 characters are the 32 bytes, most significant bit first. The
  last 4 bits of character 52 are zero.
- The last 4 characters are a checksum: the first 20 bits of SHA-256 of the 32
  bytes, as 4 base32 characters.

## Tokens

```
slate-enc:<version>:<kind>:<key id>:<base64 of nonce ‖ ciphertext ‖ tag>
```

- `version` is `1`. `kind` is `note` (a body) or `inline` (a selection).
- Decrypt with AES-256-GCM under the named vault key, with the associated data
  `slate-enc:<version>:<kind>:<key id>`: the token up to, not including, its
  last colon.
- The result is padded: strip trailing `0x00` bytes, then exactly one `0x80`.
  Anything else means the token is damaged. Bodies are padded to multiples of
  256 bytes and selections to multiples of 32.
- What remains is the UTF-8 text.

## Finding tokens in a note

- **Front matter** is a first line of `---` up to the next line of `---`. The
  body starts after it.
- **A whole note** is a line of ` ```slate-encrypted ` (trailing spaces
  allowed) at the start of a line in the body, then a line holding the token,
  then a line of ` ``` `. Lines may end in CRLF.
- **A selection** is a single-backtick code span holding an `inline` token.
- A token shown as an example inside another code block is not encrypted text.
  Decryptors that cannot tell can simply skip tokens that fail to decrypt.
