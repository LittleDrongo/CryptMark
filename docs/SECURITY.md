# Security model

CryptMark encrypts the **content** of a note at rest. It is designed for a
personal vault that is copied around by git, Syncthing, iCloud, Obsidian Sync
or backup software, and for keeping casual readers out of private notes.

It is not a secure messenger, not a password manager, and not protection
against a compromised computer.

## What CryptMark protects

| Scenario | Protected? |
|---|---|
| Someone reads the vault folder, a zip, a backup or a git remote | Yes, content is ciphertext |
| A cloud provider indexes the synced files | Only ciphertext is visible |
| A colleague opens the note in Obsidian without the password | Yes |
| A stolen laptop with Obsidian logged in and the note **locked** | Yes |
| The same laptop while the note is **unlocked** | No |
| Malware, a keylogger or a malicious Obsidian plugin | No |
| Screen recording, screenshots, shoulder surfing | No |

## Primitives

| Purpose | Algorithm | Parameters |
|---|---|---|
| Password stretching | PBKDF2-SHA-256 | 600 000 iterations for new notes (configurable), 16-byte random salt |
| Key separation | HKDF-SHA-256 | salt = note salt, `info = "cryptmark/v1/enc"` / `"cryptmark/v1/check"` |
| Encryption | AES-256-GCM | 96-bit random nonce, 128-bit tag, AAD binds version/cipher/KDF/iterations |
| Randomness | WebCrypto `getRandomValues` | OS CSPRNG |
| Base64 | URL-safe, no padding | storage encoding only |

The full key schedule and byte layout are in [FORMAT.md](FORMAT.md).

## Password handling

- The password is never written to disk, to settings, to IndexedDB or to a log.
- Unlocking derives a non-extractable `CryptoKey`. Saving re-encrypts with that
  key and a fresh nonce, so the plaintext password is not needed after unlock
  and is not kept in the view object.
- The password is held only for the duration of the unlock operation; it is not
  cached after the note is unlocked.
- The plugin never clears the system clipboard automatically.
- Changing a password does not erase old ciphertext from git history, backups
  or file-recovery snapshots. Treat every old ciphertext as readable by anyone
  who has the old password.

## Locking and memory

Locking does the following:

1. removes every rendered/decrypted element from the DOM (`replaceChildren`);
2. drops the plaintext string and the derived `CryptoKey` from the session;
3. clears the autosave timer and the countdown;
4. forgets the cached password (manual/all locks).

What it cannot do:

- JavaScript strings and `CryptoKey` handles live in a garbage-collected heap.
  After dropping the references, the old bytes may remain in process memory
  until overwritten. The same is true for every JavaScript-based editor.
- Obsidian itself may keep a scrollback, an undo history, a rendered preview or
  a crash dump while the note is open. CryptMark removes its own DOM, not
  Obsidian's global caches.
- Browser devtools, extensions and other plugins can read the DOM while the
  note is unlocked.

Auto-lock is a convenience and a privacy speed bump, not a defence against a
hostile local process. For a hostile local process, the only safe state is "the
note was never unlocked on that machine".

### Auto-lock semantics

- The timer is per note session and resets on pointer, keyboard, wheel and
  input events inside the panel.
- When it fires with unsaved editor text, CryptMark saves first. If saving
  fails (file changed on disk, permission error), the note is still hidden:
  the draft is kept in memory, a notice is shown, and the locked panel offers
  "Copy draft" and "Discard draft". The next unlock restores the draft in the
  editor. Hiding without losing the text is the safer trade-off.
- Background tabs throttle `setTimeout`. The "lock when the window is hidden"
  setting covers minimise/background tab immediately; "lock when Obsidian
  loses focus" covers app switching.
- Switching to another note does not itself lock the previous note; its idle
  timer keeps running. Closing the note's leaf destroys the panel, but the
  session (and its plaintext) stays until the timer expires or you lock.

### Panes and sessions

One session per file path is shared by every open pane and by embeds. Unlocking
in one pane unlocks all of them; locking hides all of them. A session is
disposed on file deletion and on plugin unload.

## What is not encrypted

- File names, folder names, file sizes, creation/modification times.
- The optional hint — this is intentional, it is shown on the locked screen and
  clearly labelled "stored unencrypted".
- The existence of the note and the fact that it is a CryptMark note (the
  `%% cryptmark %%` marker and the `cryptmark` fence).
- Git commit metadata, and old ciphertext versions in history.
- Obsidian's file-recovery snapshots and search index, which contain the
  ciphertext, not the plaintext.

## Password quality

There is no password recovery. A forgotten password means a lost note, even
with the hint and with old git versions. Use a long, unique password or a
passphrase, and store it in a password manager.

The UI shows a rough strength estimate (entropy heuristic, common-password list)
but does not enforce strength beyond a minimum length. PBKDF2 at 600 000
iterations makes offline guessing expensive for good passwords; it cannot save
a weak one.

## Attack surface

- No network requests, no telemetry, no external services.
- The bundle depends only on the `obsidian` module provided by the host.
- The parser is strict and never rewrites a file it does not fully understand.
- The recovery tool under `tools/` is a separate Node script, not part of the
  plugin, and only reads the files you pass to it.
- `eval`, dynamic code execution and remote content are not used.

## Recommendations

1. Use a long unique password per note, or one strong passphrase for a group of
   related notes; keep it in a password manager.
2. Keep auto-lock at 1–5 minutes and enable "lock when Obsidian loses focus"
   if people can see your screen.
3. Do not put the vault on a machine you do not trust while notes are unlocked.
4. Remember that git history is permanent: rotate the password and, if needed,
   rewrite history after a leak.
5. Back up the vault. Encryption protects confidentiality, not availability.

## Reporting

Security issues should be reported privately to the maintainer rather than in a
public issue with a proof-of-concept note attached.
