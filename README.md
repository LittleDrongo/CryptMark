# CryptMark

Encrypted `.secret` notes with Obsidian's native Markdown editor and an inline
password prompt.

![Locked secret](docs/images/locked.png)

![Unlocked editor](docs/images/editor.png)

## Features

- **`.secret` files** with a SECRET badge in the file explorer.
- **Native editor**: after unlocking, edit with Obsidian's normal Markdown
  source/reading view, autosave and `Ctrl/Cmd+S`.
- **Inline password form**: password + optional hint + **Open** button right in
  the note. Focus stays in the password field.
- **Change password** from the note header; the old password stops working.
- **Locking**: automatic after **1 minute of global inactivity**; optional
  immediate lock when switching tabs or when Obsidian loses focus.
- **Git/sync friendly**: only ciphertext on disk; writes use compare-and-swap.
- Languages: English, Русский, 中文.

## Install

Copy `main.js`, `manifest.json`, `styles.css` to
`<vault>/.obsidian/plugins/cryptmark/`, then enable **CryptMark** in
**Settings → Community plugins**.

Build: `npm install && npm run build`.

## Use

- Create: ribbon lock icon, command **“Create secret”**, or right-click a
  folder → **“Create secret”**.
- Set a password, then edit normally.
- Close: header **“Close and lock”**.
- Change password: header **“Change password”**.
- Lock all: command **“Lock all secrets”**.

Settings: language, idle timeout, lock on tab switch/focus/window hidden,
password confirmation, KDF iterations, default folder.

## Details

- [File format](docs/FORMAT.md)
- [Security](docs/SECURITY.md)
- [Publishing](PUBLISHING.md)

CryptMark only opens its own `.secret` format. Foreign `.secret` files are
rejected and never overwritten. A forgotten password cannot be recovered.

MIT · [LICENSE](LICENSE)
