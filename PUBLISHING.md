# Publishing CryptMark to the Obsidian community catalog

The plugin is built and committed. Publishing it to the official catalog needs
the **account owner's** GitHub and Obsidian accounts; it cannot be completed
from a checkout alone.

## What is ready

| Item | Status |
|---|---|
| Public source tree with README and MIT LICENSE | ready |
| `manifest.json` with unique id `cryptmark`, version `1.0.3` | ready |
| `npm run build` production bundle | ready |
| Release ZIP with `main.js`, `manifest.json`, `styles.css` | `release/CryptMark-1.0.3.zip` |
| Plugin tested in a real Obsidian vault | yes |

`main.js` is a build artifact and is gitignored, but it **must** be attached to
the GitHub release.

## What only the account owner can do

1. Create a **public** GitHub repository, for example
   `https://github.com/<user>/obsidian-cryptmark`.
2. Push this repository's `master` branch.
3. Create a GitHub release with tag **`1.0.3`** and attach:
   - `main.js`
   - `manifest.json`
   - `styles.css`
4. Sign in at <https://community.obsidian.md> with the Obsidian account.
5. Link the GitHub account in the profile.
6. Add the plugin to the directory and submit it for review.

The directory reads `manifest.json` from the default branch and downloads the
release assets from the tag matching `version`.

## Commands for the GitHub part

After installing GitHub CLI (`winget install GitHub.cli`) and signing in
(`gh auth login`):

```bash
git remote add origin https://github.com/<user>/obsidian-cryptmark.git
git push -u origin master

gh release create 1.0.3 \
  --repo <user>/obsidian-cryptmark \
  --title "CryptMark 1.0.3" \
  --notes "First public release: .secret files with native Markdown editing, inline password prompt and automatic locking." \
  main.js manifest.json styles.css
```

Alternatively create the release in the GitHub web UI and upload the three
files manually.

## Before submitting

- Author is set to `Drongo` in `manifest.json`.
- Optionally add `authorUrl` to the manifest and GitHub profile.
- Check the plugin description: starts with an action verb, ends with a
  period, no marketing language.
- Make sure the working tree is committed and `manifest.json` is at `HEAD`.

## Review risks

- The plugin subclasses `MarkdownView` to keep Obsidian's native editor for
  `.secret` files. Reviewers may ask questions about this approach.
- It reads `TextFileView.lastSavedData` to make Obsidian's own save pipeline
  write ciphertext. That field is not in the public typings; if the reviewer
  objects, the save path can be reworked.
- `.secret` is also used by other plugins. CryptMark shows an error for
  foreign files and never overwrites them.

Review feedback is normal; fix it and publish a new patch release
(`1.0.3`, …) with the same process.
