# Encryption

A specification for encrypting the bodies of notes, or selections within them,
under one secret per vault — without giving up searchable front matter, and
without making the notes depend on Slate to be read again.

Status: **built**, all five phases of §13 (the crypto core; setup, unlock and
lock; whole-note encryption; selections; sync, history, renames, pop-outs and
key rotation). Encryption is offered in the interface: Settings → Encryption,
*Encrypt this note…* and *Encrypt selection* in the command palette and the
note menus, and a padlock button on the rich-text formatting bar.

---

## The problem

Some notes hold things that should not sit in plain text on a sync provider's
disk: account numbers, medical history, a password typed into a meeting note.
Slate's notes are plain markdown files synced to WebDAV or Google Drive, so
today anyone who can read the sync folder can read them.

Encrypting whole files would fix that and break most of Slate: tags, aliases,
events and properties live in front matter, and a file that is one opaque blob
cannot be listed, filtered or found. So the line is drawn inside the file:
**front matter stays readable, the body (or a selected part of it) does not.**

What that buys, concretely: a note tagged `#finance` with `keywords: [1099]`
still shows up under its tag and in a search for `1099` on a locked device, and
its body is ciphertext everywhere it is stored.

---

## 1. Principles

1. **One secret per vault.** One password unlocks every encrypted note and
   selection in the vault. Nothing is encrypted per note with its own password.
2. **Front matter is never encrypted.** It is the note's public face: tags,
   aliases, events, properties. Anything put there is readable by anyone with
   the file. The filename is too.
3. **Durable over clever.** Only primitives that every platform will still have
   in thirty years: AES-256-GCM, SHA-256, HKDF and Argon2id. The format is
   written down here, a recovery kit lives in the vault, and nothing about
   decryption depends on Slate existing.
4. **Plaintext never touches storage.** Decrypted text lives in memory only. It
   is never written to the vault, IndexedDB, the version history, the search
   index or the service worker cache.
5. **Encrypted text is inert.** Locked, an encrypted part has no tags, links,
   tasks or headings. It is a code span or a fenced block, so the existing
   scanners already skip it (`codeRegions` in `src/core/markdown.ts`).
6. **Encryption is sticky.** Nothing Slate does automatically turns an encrypted
   note back into plain text. A merge with an encrypted side produces an
   encrypted result. An AI answer built from encrypted notes is saved
   encrypted. Only an explicit "Remove encryption" decrypts a note for good.

### 1.1 What this protects against, and what it does not

Protects against:

- the sync provider, or anyone who can read the sync folder or its backups;
- a lost or stolen device while the vault is locked;
- someone with the files but without the password or the recovery key.

Does not protect against:

- anyone using the device while the vault is unlocked;
- malware, a malicious browser extension, or a compromised build of Slate;
- a weak password (Argon2id slows guessing; it cannot make `hunter2` strong);
- metadata: filenames, front matter, timestamps, and roughly how long a note
  is (padding, §4.4, blurs the length);
- someone changing the front matter: it is not authenticated, so tampering
  with it goes undetected (§4.3);
- plaintext that existed *before* a note was encrypted (§8.4);
- the AI provider, if you choose to send it decrypted text (§7).

---

## 2. Cryptography, and post-quantum security

### 2.1 Choices

| Purpose | Algorithm | Where it comes from |
| --- | --- | --- |
| Encrypting content and wrapping keys | AES-256-GCM, 96-bit nonce, 128-bit tag | WebCrypto, native |
| Password → key | Argon2id (RFC 9106), version 0x13 | WASM library bundled into `dist/` |
| Recovery key → key | HKDF-SHA-256 | WebCrypto, native |
| Checksums, IDs | SHA-256 | WebCrypto, native |
| Randomness | `crypto.getRandomValues` | WebCrypto, native |

Default Argon2id parameters: **m = 64 MiB, t = 3, p = 1**, 32-byte output,
16-byte random salt. On a recent phone this should take about a second, which
is the point: every password guess costs an attacker the same. The parameters
are stored with each wrapped key (§3), so they can be raised later without
re-encrypting any notes. If browsers ever ship Argon2id in WebCrypto, Slate
switches to it; the output is identical, so the format does not change.

### 2.2 Why not ML-KEM

Everything in this design is **symmetric**. A quantum computer running Grover's
algorithm can at best square-root a symmetric brute-force search, which turns
a 256-bit key into a 128-bit problem — still out of reach. That is why NSA's
quantum-resistant suite (CNSA 2.0) keeps AES-256 as-is. The NIST post-quantum
standards (ML-KEM, ML-DSA) replace *public-key* algorithms, such as RSA and
elliptic curves, and a single shared password uses none of those.

So this design is post-quantum as it stands, using the oldest and most widely
implemented primitives available. Adding ML-KEM would add an algorithm that has
to keep working for decades and buy nothing.

It *would* buy something for features this spec does not include: encrypting a
note on a device that has not been unlocked, or sharing a note with another
person. If those come, they plug in as a new kind of wrapped key in the keyring
(§3.1, e.g. a hybrid `mlkem768x25519` wrap), and nothing already encrypted
changes.

### 2.3 Text encodings

- **Base64** is standard RFC 4648 base64 with `+`, `/` and `=` padding, all on
  one line.
- **Passwords** are normalized to Unicode NFC, then UTF-8 encoded. Without
  this, the same password typed on two keyboards can produce different bytes.
- **Content** is UTF-8, *not* normalized. What comes out of decryption is
  exactly what went in.

---

## 3. Keys

There is one **vault key**: 32 random bytes generated when encryption is set
up. Every note and selection is encrypted with it, never directly with the
password.

The vault key is stored only in **wrapped** form, encrypted under a key derived
from a secret. There are two wraps:

- **password**: the key is derived from your password with Argon2id;
- **recovery**: the key is derived from the recovery key with HKDF (§3.3).

Either one unlocks the vault. Changing the password re-wraps the vault key and
touches no note. Because the vault key never changes when the password does,
every note ever encrypted stays readable.

### 3.1 The keyring

`.backstage/encryption/keyring.json`, synced like every other backstage file:

```json
{
  "format": "slate-keyring",
  "version": 1,
  "current": "7f3a9c2e",
  "keys": [
    {
      "id": "7f3a9c2e",
      "created": "2026-12-06T18:04:11.000Z",
      "wraps": [
        {
          "type": "password",
          "created": "2026-12-06T18:04:11.000Z",
          "kdf": { "alg": "argon2id", "v": 19, "m": 65536, "t": 3, "p": 1, "salt": "base64…" },
          "nonce": "base64…",
          "wrapped": "base64…"
        },
        {
          "type": "recovery",
          "created": "2026-12-06T18:04:11.000Z",
          "kdf": { "alg": "hkdf-sha256", "salt": "base64…", "info": "slate recovery v1" },
          "nonce": "base64…",
          "wrapped": "base64…"
        }
      ]
    }
  ]
}
```

- `id` is 8 random lowercase hex characters. Every encrypted block names the
  ID of the key it was encrypted with.
- `m` is in KiB, as in RFC 9106.
- `wrapped` is AES-256-GCM(KEK, nonce, vault key), with the 16-byte tag
  appended. The associated data is the UTF-8 string
  `slate-keyring:1:<id>:<type>`.
- A wrong password fails the GCM tag check. Nothing else is needed to verify a
  password.
- `current` is the key new encryptions use. Old keys are never removed (§3.4).
- `created` is an ISO 8601 UTC time with milliseconds, which sort as text.
- Every operation that writes password wraps writes one for every key, all
  under one new salt. However many keys a keyring holds, unlocking runs Argon2id
  once. The same goes for recovery wraps.
- Wraps of a `type` this version does not know are kept exactly as found, so an
  older Slate rewriting the keyring never deletes a newer one's wraps.

The keyring is not secret: without the password or the recovery key it reveals
nothing. That is why it can sync, and it has to, because a vault whose keyring
is lost cannot be decrypted. It is tiny and travels with every copy of the
vault.

**Merging.** Two devices can edit the keyring concurrently (say, a password
changed on both while offline). The merge is semantic, not textual: take the
union of keys by `id`, and for each key keep the newest wrap of each `type`.
Every wrap protects the same vault key, so whichever one survives is valid. The
current key is the newer of the two sides' current keys.

One case needs a second look: a key rotated in on one device while the password
was changed on another. If the password change is newer, the older keys end up
wrapped under the second password and the new current key under the first. The
first password then unlocks with the older keys missing, and the second does
not unlock at all. The rotation's recovery key still opens every key, and a
password change made with it re-wraps them all. Phase 2 has to make this
situation visible, not leave it silent.

### 3.2 Unlocking

1. For each key, take its password wraps, newest first.
2. Run Argon2id on the NFC-normalized password with each wrap's stored
   parameters, at most once per distinct salt and parameters (normally once in
   all).
3. Unwrap each key. If the `current` key's tag check fails, the password is
   wrong. If this device's keyring may be stale, the message suggests syncing
   first. Other keys that fail are reported as missing (§3.1).
4. Import each key as a **non-extractable** WebCrypto `CryptoKey`.
5. The vault is now unlocked (§6).

### 3.3 The recovery key

32 random bytes, shown once at setup and never stored by Slate:

- encoded in Crockford base32 (52 characters), followed by 4 check characters:
  the first 4 base32 characters of SHA-256 of the 32 bytes;
- displayed as 14 groups of 4, e.g. `7K2Q-…-M4XD`;
- on input, case, spaces and hyphens are ignored, `I`/`L` read as `1` and `O`
  as `0`, and a typo fails the checksum before any decryption is attempted.

KEK = HKDF-SHA-256(ikm = the 32 bytes, salt = the wrap's salt,
info = `slate recovery v1`, length 32). There is no Argon2 here: a random
256-bit key cannot be guessed, so slowing down guesses adds nothing. A useful
side effect is that the recovery path needs nothing but primitives built into
every platform.

Setup does not finish until you have saved the recovery key: downloaded it,
printed it, or copied it into a password manager, then typed back its last
group to prove it. Settings can generate a new recovery key (re-wrapping, as
with a password change) when unlocked.

### 3.4 Changing the password versus rotating the key

**Changing the password** writes a new password wrap. It is instant, and no
note changes.

It does *not* lock out the old password for anyone holding an old copy of the
keyring. Old copies live in sync history, backups, and Drive or WebDAV file
versions, and an old keyring plus the old password still unwraps the same vault
key. If a password may have leaked, the fix is:

**Rotating the vault key**: generate a new key, make it `current`, and
re-encrypt every encrypted note and selection with it. This is a batch job
over the vault, run while unlocked, that touches every encrypted file. The old
key stays in the keyring, wrapped under the new password, so version history
and old backups remain readable. The ciphertext already in old backups was
under the old key and stays readable to whoever has that old key; rotation
protects what comes after.

**As built** (`prepareKeyRotation` in `src/core/encryption.ts`,
`reencryptVault` in `src/core/vault.ts`): Settings → Encryption → *Change vault
key…* asks for the current password (or the recovery key) and a new password,
then shows a new recovery key to save, as setup does. Saving it writes the new
keyring, hands the new keys to the vault's other windows (§6), and starts the
re-encryption. That re-encrypts every encrypted body, and every inline secret,
inside an encrypted body or not, that is under an older key. It writes no
version, because it changes no text. It goes on past a note that will not
decrypt, counting it, and stops if the vault locks; the toast says how many it
changed and how many it couldn't. Until every note is done, Settings →
Encryption says how many are still under an older key and offers *Re-encrypt
now*, which picks the job up where it left off. Files in `.backstage/` are left
alone: the recovery kit's README holds example tokens, not secrets.

The old recovery key stops working: it wraps the old keyring, and the new one
is wrapped only under the new recovery key. Another device holding the old
keys locks when the new keyring reaches it (§6) and opens with the new
password.

### 3.5 More than one vault

Each vault has its own keyring and vault key. Nothing stops you using the same
password for several, but Slate does not link them.

---

## 4. The format in a note

### 4.1 Whole note

~~~markdown
---
tags: [finance, taxes]
keywords: [1099, brokerage]
---
```slate-encrypted
slate-enc:1:note:7f3a9c2e:q3V0Ia…base64…
```
~~~

- The note's **body**, everything after the front matter, is replaced by a
  single fenced block whose info string is `slate-encrypted`, holding one line:
  the token (§4.3).
- What gets encrypted is the body exactly as written, including its first
  heading, inline tags, tasks and links.
- A note without front matter is just the fence.
- Encryption is detected from the body, not from a property. There is no
  `encrypted: true` key to disagree with the content.
- **Stray text.** If anything other than whitespace sits outside the fence (say,
  another program appended a line), Slate treats it as unencrypted text that
  belongs to the body. On unlock it stays where it was, before or after the
  decrypted body, with a warning, and the next save encrypts it with the rest.
- **Examples are not notes.** Only a fence holding a well-formed token counts,
  and not one inside another code block. So a note that *shows* this format,
  like this document, is not mistaken for an encrypted one. The same rule
  applies to inline tokens.

The token is kept on one line so the line-based sync merge (§8.1) can never
splice two ciphertexts together; editors soft-wrap it.

### 4.2 Selection

```markdown
Bank login: `slate-enc:1:inline:7f3a9c2e:Zx9…base64…` — ask first.
```

A selection becomes the same kind of token, kind `inline`, in an inline code
span. Base64 contains no backticks, so the span cannot break. The selection may
span lines: the plaintext may contain newlines, while the token is always one
line.

Rules:

- A selection that overlaps the front matter cannot be encrypted.
- Inside a note that is already encrypted whole, "Encrypt selection" is not
  offered: it would add nothing.
- Inline secrets are meant for secrets, not structure: their contents never
  become tags, links or tasks, locked or unlocked (§5.2).
- As built, whitespace at either end of the selection is left outside the
  span, so selecting to the end of a line does not take the line break with it.

### 4.3 The token

```
slate-enc:<version>:<kind>:<key id>:<base64(nonce ‖ ciphertext ‖ tag)>
```

| Field | Value |
| --- | --- |
| `version` | `1` |
| `kind` | `note` or `inline` |
| `key id` | 8 hex characters, a key in the keyring |
| nonce | 12 random bytes, fresh for every encryption |
| ciphertext ‖ tag | AES-256-GCM output, 16-byte tag appended (as WebCrypto returns it) |

**Associated data** is the UTF-8 string `slate-enc:<version>:<kind>:<key id>`,
the token's prefix without its final colon. Changing the version, kind or key
ID breaks the tag check, so an inline token cannot be passed off as a whole
note or vice versa.

The note's path and front matter are deliberately **not** bound. Binding the
path would make a rename break decryption. Binding the front matter would stop
anyone from editing tags while locked, which is the whole point of leaving it
readable. The cost is that front matter is not tamper-evident (§1.1).

Random 96-bit nonces under one key are safe up to about 2³² encryptions, far
beyond what a vault produces. Key rotation (§3.4) resets the count anyway.

### 4.4 Padding

Before encryption, the plaintext is padded ISO/IEC 7816-4 style: append `0x80`,
then `0x00` bytes until the length is a multiple of the block size (**256**
bytes for `note`, **32** for `inline`). After decryption, strip trailing `0x00`
bytes and then exactly one `0x80`. Anything else is a corrupt block.

This hides the exact length of a short secret: a 9-character password and a
20-character one produce the same token length.

---

## 5. Locked and unlocked

The vault is either **locked** (no keys in memory) or **unlocked** (every key in
the keyring in memory). There is no per-note unlock.

Naming: Slate already calls a `read-only` note "locked" in its code
(`isLocked`). In the interface, encryption uses **Locked** and **Unlocked**
with a padlock, and read-only notes keep the words "read-only". In code,
encryption state is `vaultUnlocked`, not anything with "lock" alone.

### 5.1 Two views of a note's text

The vault keeps storing exactly what is on disk: the ciphertext. On top of it,
for each note with encrypted parts, it derives two views:

| | Locked | Unlocked |
| --- | --- | --- |
| **Structure view**, which `buildEntry` reads for tags, links, tasks, headings, excerpt and events | front matter only (an empty body; inline tokens stay inert code spans) | front matter + decrypted body; inline tokens stay inert |
| **Search view**, which `searchableText` and the search index read | title + front matter | title + front matter + decrypted body + decrypted inline selections |

The decrypted text sits in an in-memory map, keyed by path, built on unlock and
cleared on lock.

### 5.2 Why inline secrets are searchable but not structural

Making a task or a link inside an inline secret "real" would mean every writer
that edits a note from outside it (ticking a task from the Tasks view, renaming
a link target) would have to find its way back into the token and re-encrypt
it. That is a lot of machinery for something nobody needs: a selection is
encrypted because it is a secret, not a to-do. So inline secrets are found by
search and nothing else.

Search results never show an inline secret's plaintext in a snippet. A match
inside one shows as "match in encrypted text".

As built (`searchView` in `src/core/sealed.ts`): each token is replaced in the
search view by what it says once that has been decrypted, and by nothing while
locked, so its base64 never matches a query. Secrets are decrypted in the same
background queue as whole notes, kept in memory by token, and dropped on lock.
A snippet shows "🔒 Match in encrypted text" for a match inside one, and a 🔒
wherever one falls inside the snippet's window. Excerpts in the note list, task
rows and heading text show a 🔒 in place of a token too (`maskSecrets` in
`src/core/markdown.ts`).

### 5.3 Writing to an encrypted note

`editNote` in `src/core/vault.ts` is the choke point every writer goes through:

- **Unlocked:** decrypt the body, run the edit on the plaintext, re-encrypt with
  a fresh nonce under the `current` key, and write.
- **Locked:** a write that would touch the body is refused, the same way
  `isWriteProtected` refuses writes to read-only and imported notes. A write
  that changes only the front matter (the properties form, `setFrontmatterKey`)
  goes ahead, because the front matter is plain text and the token is carried
  over untouched.

The editor never writes its buffer directly. When it saves an encrypted note,
the buffer (plaintext) goes through the same encrypt-on-write step. A pending
debounced save is flushed, encrypted, *before* the vault locks.

As built (`src/core/sealed.ts`, `src/core/vault.ts`): a writer is handed the
note's view (§5.1), never the stored text, and what it hands back is stored
according to what it was handed:

- **Plain note:** stored as returned.
- **Encrypted, unlocked:** encrypted under the current key with a fresh nonce
  and stored; the plaintext is remembered so nothing decrypts it again. Text
  handed back already encrypted (restoring an old version) is stored as it is.
- **Encrypted, locked or undecryptable:** the writer saw front matter only. If
  the body it hands back is empty (ignoring whitespace, since adding a property
  leaves a blank line), the new front matter is stored above the old fence.
  Anything else is refused with `EncryptionError('locked')`.

The editor's save carries a `sealed` flag, so a buffer revived after its note
was deleted elsewhere is still stored encrypted. Plain notes keep hashing
outside the per-path write lock, so encryption costs them nothing.

---

## 6. Unlock, lock, auto-lock

- **Unlock** from the padlock in the sidebar, from opening a locked note, or
  from any action that needs it. It asks for the password, with "Use recovery
  key instead" underneath.
- **Lock** from the padlock or the command palette. Locking flushes pending
  saves, drops every key and all decrypted text, rebuilds the affected entries
  from their locked views, and replaces any open encrypted note with its locked
  panel.
- **Auto-lock** after a period without input (device setting: 5, 15, 30 or 60
  minutes, 4 hours, or never; default 15). Input in any window of the vault
  counts, so a pop-out in use keeps the main window unlocked. The clock keeps
  running while the app is in the background and is checked again when it
  comes back.
- **Stay unlocked on this device** (device setting, default **off**). When on,
  the non-extractable vault keys are stored in IndexedDB `meta` with the time of
  the last input, so a reload doesn't ask for the password. Auto-lock still
  applies: keys whose last input is older than the auto-lock period, or that no
  longer fit the keyring, are discarded at startup instead of restored. Turning
  it off, or locking, deletes them. The setting explains that anyone with
  access to this browser profile can then read the vault.
- **The keyring changed under us.** If a synced keyring no longer holds this
  device's current key (the key was rotated elsewhere), the vault locks and
  says so; unlocking again picks up the new key. Before locking, a window asks
  the vault's other windows for keys that fit, and waits 400 ms for them: in
  the same browser, the window that rotated the key hands it over, and the new
  keyring and the new keys can arrive in either order. Such a lock is not
  broadcast. Each window decides for itself, so one that is merely behind
  cannot lock a window that already holds the new keys.
- **Pop-out windows and other tabs.** They share an origin, so the unlocking
  window hands its `CryptoKey`s to them over the existing BroadcastChannel
  (`CryptoKey`s are structured-cloneable; non-extractable ones stay
  non-extractable). A window that opens later asks for them, so a new tab or
  pop-out starts unlocked if any window is. Lock is broadcast the same way, and
  every window drops its keys. The channel is per vault. A popped-out encrypted
  note shows the same locked panel as the main window, and unlocking from it
  unlocks every window.

All of these settings are per device, kept with the other device-local settings
(not in `SHARED_KEYS`, `src/core/settings.ts`).

---

## 7. AI features

AI settings gain one per-device switch:

> **Send decrypted content to AI** — off by default.
> When on, Ask, Summarise and Transform can read encrypted notes and selections
> while the vault is unlocked, and send their plaintext to the provider
> configured above.

This lives in `ai` in `AppSettings` (`ai.sendDecrypted: boolean`). Like the
rest of `ai` it is device-local, so it has to be turned on separately on each
device. That fits a choice about sending secrets to a third party.

| | Switch off | Switch on, unlocked | Switch on, locked |
| --- | --- | --- | --- |
| Ask (retrieval) | encrypted notes contribute title and front matter only | full plaintext | title and front matter, plus a note saying "N encrypted notes left out — unlock to include them" |
| Summarise / Transform an encrypted note | refused, pointing to the setting | allowed | asks to unlock |
| Inline secrets inside plaintext notes | replaced with `[encrypted]` in what is sent | plaintext | `[encrypted]` |

**Outputs inherit encryption.** A summary, conversation or transform result
built from any decrypted content is saved as an encrypted note. Otherwise asking
"summarise my medical notes" would leave the answer in plain text beside them.

Vision features (OCR, transcription) read attachments, which this spec does not
encrypt (§10), so they are unaffected.

As built (`src/core/aitext.ts`): every AI feature reads a note through one
function, which gives the plaintext of a plain note, the decrypted text of an
encrypted note when the switch is on and the vault unlocked, and otherwise the
front matter only. Ask's sources callout counts the encrypted notes that were
left out, separately for "locked" and "the switch is off". A conversation that
draws on decrypted text is encrypted before the answer starts to stream, and a
summary built from decrypted text is saved encrypted. Transform and "Ask about
this note" on an encrypted note the AI may not read are refused, pointing to
the setting or to unlock.

Inline secrets go through the same function: as what they say where decrypted
content may be sent (which makes the note count as decrypted, so what is made
from it is saved encrypted), and as `[encrypted]` otherwise, never as a token.
Transform refuses a selection that includes a secret, since the rewrite would
come back without it.

---

## 8. Sync, history and the rest of Slate

### 8.1 Sync merge

`engine.ts` merges a note edited on two devices with a line-based three-way
merge (`merge3`). Ciphertext cannot be merged line by line, and a fresh nonce
changes every byte on every save.

- **Unlocked:** decrypt every side that is encrypted, merge the plaintexts, and
  re-encrypt the result if any side was encrypted (sticky, §1). A clean merge
  stays clean, as it does for plaintext notes.
- **Locked, or a side that cannot be decrypted:** if only one side changed, take
  it as is (this is already what `merge3` does). If both changed, keep a
  conflict copy, as for any conflict today. Nothing is lost, and the conflict
  can be merged by hand after unlocking.

Keeping each token on one line (§4.1) is the backstop: even a merge that
somehow ran on ciphertext could not produce a spliced token, only a conflict.

**As built** (`mergeFor` in `src/core/engine.ts`): while unlocked, all three
sides (base, local and remote) are decrypted, and the merge runs on what they
say. The result is encrypted again if the local or the remote side was
encrypted, so a note that one device decrypted while another edited it stays
encrypted. While locked, the merge runs on the stored text, line by line. A
property changed on one side and the body on the other therefore still merge
cleanly, because the front matter is plain and the body is one token line. A
conflict copy of an encrypted note is itself encrypted: while unlocked, its
header and the remote text are encrypted together under the current key. While
locked, the remote text is kept exactly as it came. A note arriving from sync
is decrypted and indexed like any other.

`rebase.ts`, which folds an incoming change into an open editor buffer, only
ever sees an encrypted note while unlocked (the editor shows the locked panel
otherwise), so it decrypts the incoming side first.

### 8.2 Version history

Versions in IndexedDB are stored as they were written, so encrypted notes'
versions are ciphertext. Viewing or diffing one needs the vault unlocked.
Restoring writes the old ciphertext back, still under the key it was made with,
which is why old keys are never removed (§3.4). The next edit re-encrypts it
under the current key.

**As built** (`src/ui/VersionHistory.tsx`): an encrypted version is marked
*Encrypted* in the list, and is shown and diffed decrypted while unlocked.
While locked, the view says so and offers to unlock, and *Restore* is off:
restoring blind would replace the note with a version nobody has read.

### 8.3 Index-derived features

While locked, anything inside an encrypted body is invisible: inline tags,
tasks, due dates, backlinks *from* the note, unresolved links and related-note
signals. Front-matter-derived features (tags, aliases, events and the agenda)
work as usual. Everything comes back on unlock, when the affected entries are
rebuilt from their unlocked structure views.

**Renaming** updates `[[links]]` in other notes through `editNote`. While
unlocked, links inside encrypted notes are updated like any others. While
locked, they cannot even be found, so the rename dialog says that links inside
encrypted notes will be updated only if you unlock first, and offers to unlock.

**As built** (`beforeRename` in `src/ui/encryptionUi.ts`): renaming a note or
file while locked, if any note is encrypted, asks *Unlock first?* with
*Unlock and rename*, *Rename anyway* and *Cancel*. This applies to renames from
the title, the file list and the title-drift prompt. *Cancel* puts the old
title back. A rename right after unlocking decrypts any encrypted note the
background pass hasn't reached yet before it looks for links, so none is
missed. After *Rename anyway* from the title, the toast says that links inside
encrypted notes were left as they were.

### 8.4 Plaintext that already exists

Encrypting a note that was plain text does not erase earlier plain copies:

- **Slate's own version history.** Encrypting a note offers to delete that
  note's earlier local versions. The option is on by default.
- **The sync provider's history.** Google Drive keeps file revisions, and many
  WebDAV servers (e.g. Nextcloud) keep versions. Slate cannot reach those. The
  encrypt dialog says so the first time.

The same applies in reverse: "Remove encryption" writes plain text that then
syncs everywhere. It asks for confirmation.

For a selection, the toast that says it was encrypted offers to delete the
note's local versions that still hold the selected text. Versions saved within
two minutes of each other are merged, so a secret typed and encrypted straight
away usually never reached one.

### 8.5 Share, print, export

- **Print** prints what is on screen, so an unlocked encrypted note prints in
  plaintext. Printing is a deliberate act.
- **Share** of an unlocked encrypted note asks first ("This note is encrypted.
  Share its decrypted text?"). Locked, Share is disabled for it.
- **Inline secrets** are never revealed by copying the surrounding text. Copying
  a line copies the token; the secret has its own Copy button (§9).

Share and Print for whole encrypted notes were built in phase 3, as above.
Printing a note with inline secrets prints their chips, never what they say,
even if one is revealed on screen. Share sends the note's text, tokens and all.

---

## 9. Interface

- **Setup:** Settings → Encryption → "Set up encryption". Choose a password
  (twice, with a strength meter that warns but does not refuse), save the
  recovery key (§3.3), done. Saving the recovery key is confirmed by typing its
  last group, and nothing is written until then: this writes the keyring and
  the recovery kit (§11). Change password and New recovery key are in the same
  tab, with the device's auto-lock and stay-unlocked settings.
- **Commands**, in the command palette and the selection menu: *Encrypt
  selection*, *Encrypt note*, *Remove encryption*, *Lock vault*,
  *Unlock vault*. Any of them before setup starts setup.
- **Locked whole note:** the properties panel works as normal; the body is a
  panel saying "Encrypted" with an Unlock button.
- **Unlocked whole note:** edits like any note, with a small padlock by the
  title to show that it is saved encrypted.
- **Inline secret, locked:** a chip, "🔒 Encrypted".
- **Inline secret, unlocked:** a chip, "🔒 ••••••", with Reveal, Copy and Edit.
  Edit opens a small dialog; saving it re-encrypts just that token. The chip is
  replaced by the plaintext only while Reveal is held or toggled.
- **Source mode** shows the raw tokens, as it shows all markdown.
- **As built** (`src/editor/secrets.ts`): the chip is atomic in live preview and
  rich text alike, so backspacing over it deletes the whole token. Its menu
  also has *Remove encryption*, which puts the plain text back in place. A
  reveal belongs to the editor it was made in and ends when the vault locks.
  *Encrypt selection* is in the command palette, on the rich-text formatting
  bar once encryption is set up, and in the note actions menu (for a phone in
  live preview). A secret inside a table cell shows as a plain "Encrypted" chip
  with no menu; reveal or edit it from outside the table, or in source mode.
- **Note list:** an encrypted note's excerpt reads "Encrypted note" while locked
  and its real excerpt while unlocked.

---

## 10. Out of scope

- **Attachments.** Images and PDFs embedded in an encrypted note are separate
  files and are *not* encrypted. The encrypt dialog says so when the note
  embeds any.
- **Filenames and folder names.** They stay plain, and the title is the
  filename.
- **Per-note passwords, sharing with other people, hardware keys.** These would
  arrive as new wrap types (§2.2) without changing the note format.
- **Encrypting without unlocking** (public-key encryption). The same applies.

---

## 11. Durability: the recovery kit

Written into the vault at setup, and refreshed when a newer Slate ships a newer
kit:

```
.backstage/encryption/
  keyring.json   the wrapped keys (§3.1)
  README.md      this format, in full, and how to decrypt by hand
  decrypt.html   a single offline page: open it in any browser, pick the vault
                 folder or paste a note, type the password or recovery key
  decrypt.py     the same in Python, using only `cryptography` (44 or later)
  test-vectors.json  Appendix A, for checking either of them, or a rewrite
```

The README's first line is a marker, `<!-- slate-recovery-kit N -->`, and the
README is written last. A device writes the kit only when the vault's is older
than its own (or missing), so two devices on different Slate versions never
take turns rewriting it.

Together these mean the notes outlive Slate. A copy of the vault folder, plus
the password or recovery key, is all that is ever needed. `decrypt.html`
inlines its Argon2 WASM, so it needs no network. The Python script needs one
long-established library and could be rewritten from `README.md` in an
afternoon in any language. Its source is `src/core/crypto/kit/decrypt.py`.

**Test vectors** (Appendix A) are generated by an independent Python
implementation, and both Slate's tests and `decrypt.py --self-test` check them.
This is what keeps the implementations honest.

### 11.1 Why `.backstage/`

`.backstage/` is where Slate keeps the vault's own bookkeeping: `config.json`,
`folders.json`, `templates.json` and the device registry. It syncs to every
device and is hidden from the note list, search and the agenda. The keyring is
exactly that kind of file, and the recovery kit is something you read only when
you are outside Slate, browsing the vault folder on disk.

It was `backstage/` when this was written, and plainly visible on disk. As
`.backstage/` it is hidden there by default, like every dot-name, and that is
the one cost of the rename to this design (the reasons for it are in the
README, under *How your notes are stored*). It is met in the kit itself rather
than by putting the kit somewhere else: the Encryption card and `decrypt.html`
both say the folder is hidden and that ⌘⇧. shows it in Finder or a file picker,
and `decrypt.py` looks for the keyring in `.backstage/` and then `backstage/`,
so it works on a copy of the vault from either side of the rename. Kit version
2 is the one with those changes; a device writes it over a version 1 kit.

Two things this needed, both built in phase 2:

- `writeBackstage` wrote JSON only. `writeBackstageText` writes any text file:
  Markdown and JSON as notes, the HTML and Python as attachments, which is how
  sync already treats those extensions.
- The keyring needs the semantic merge from §3.1 rather than the default
  textual one. The sync engine's merge step (`mergeFor` in `engine.ts`) uses
  `mergeKeyringTexts` for `.backstage/encryption/keyring.json`, even when there
  is no common base, as when two devices set up encryption independently.

---

## 12. Performance

**Slate has no on-disk search index.** The index in `src/core/searchindex.ts`
lives in memory, is rebuilt from scratch at every launch, in idle-time slices,
and is only built at all for vaults over 1,000 notes or 4 MB. Smaller vaults
search by reading every note, which takes a millisecond or two. So decrypted
notes being indexed again on each unlock is not a new cost. It is how every
note is already treated at every launch.

What an unlock costs:

| Step | Cost |
| --- | --- |
| Argon2id | about a second, once per unlock, by design |
| Decrypting every encrypted note | AES-GCM is native and fast. Measured in phase 3 (`encryptednotes.test.ts`): unlocking a vault of 1,000 encrypted notes, decrypting all of them and rebuilding their entries took about a third of a second, Argon2id aside |
| Rebuilding their index entries | the same work as a sync that pulled those notes in |
| Adding them to the search index (large vaults only) | `indexNote` per note, the same call an edit makes |

Decryption and re-indexing run in idle-time slices, the same way the index
build does, so the app stays responsive and encrypted notes become searchable
moments after unlock. A search typed in that window sees the notes decrypted so
far, and says so.

Locking is cheaper still: drop the plaintext map and re-index the affected
notes from their locked views.

Memory: one extra copy of the text of encrypted notes, while unlocked.

**Considered and rejected:** saving an encrypted search index so that unlock
needn't rebuild. It would save fractions of a second, at the price of a second
encrypted format to keep durable and an index that can go stale. The index is
built on the rule that it may be loose but never wrong, and a stale cached index
breaks that rule.

---

## 13. Build order

1. **Crypto core** (`src/core/crypto/`), **done**: keyring read, write and
   merge; Argon2id and HKDF; wrap and unwrap; token encode and decode; padding;
   recovery-key encoding; finding and replacing tokens in a note. Tests, the
   Appendix A test vectors, and the recovery kit's `decrypt.py`.
2. **Setup, unlock and lock**, **done**: settings UI, the padlock, auto-lock,
   stay unlocked, cross-window keys, recovery kit files
   (`src/core/encryption.ts`, `src/ui/Encryption*.tsx`, `src/ui/VaultLock.tsx`).
3. **Whole-note encryption**, **done**: structure and search views, `editNote`
   choke point, editor locked panel, note list, search, the AI switch and
   sticky outputs (`src/core/sealed.ts`, `src/core/aitext.ts`). Share and print
   of whole notes, from phase 5, came with it.
4. **Selections**, **done**: inline tokens, chips, the reveal/copy/edit dialog,
   masked snippets (`src/editor/secrets.ts`, `searchView` in
   `src/core/sealed.ts`).
5. **The rest of Slate**, **done**: sync merge and conflict copies
   (`src/core/engine.ts`), version history, the rename dialog's unlock offer,
   pop-outs, key rotation and the re-encryption batch.

Each phase ships on its own. Encryption has been offered in the interface since
phase 3.

---

## Appendix A. Test vectors

[`docs/encryption-vectors.json`](encryption-vectors.json) holds known-answer
vectors for everything in this format:

- a keyring with two keys (one older, one current), each with a password wrap
  at the default Argon2id cost and a recovery wrap;
- the password in composed (NFC) and decomposed (NFD) form, both of which must
  open it;
- the recovery key, its bytes, and both vault keys in hex;
- tokens of both kinds under both keys, at padding boundaries (31 and 32
  bytes), across lines, empty, and with a byte-order mark and CRLF;
- whole notes: with and without front matter, CRLF, stray text around the
  fence, inline selections under both keys, and an example token inside another
  code block that must be left alone;
- tokens that must be refused: a flipped bit, a note token relabelled as
  inline, a swapped key ID, authentic text with no padding marker, and
  authentic, padded text that is not UTF-8.

They are generated by `scripts/encryption-vectors.py`, written in Python
independently of Slate's TypeScript, with every "random" value derived from a
fixed label, so running it again reproduces the file byte for byte. Slate's
tests (`src/core/crypto/vectors.test.ts`) and `decrypt.py --self-test` both
check them.

A failure means an implementation disagrees with the published format. Fix the
implementation. Never regenerate the vectors to match it, or notes already
encrypted stop opening anywhere else.
