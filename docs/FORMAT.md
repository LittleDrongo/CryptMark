# CryptMark file format, version 1

A CryptMark secret is a UTF-8 text file with the `.secret` extension. The
extension selects CryptMark's Markdown view; the bytes below are the encrypted
container. The plugin never changes the file name or extension while editing.

Everything is deterministic: serialising the same bytes produces the same file,
and `parse → serialise` is a fixed point. That keeps git diffs minimal and makes
recovery possible without the plugin.

## Grammar

```
note        = [ marker ] block EOF
marker      = "%% cryptmark %%" LF
block       = "```cryptmark" LF header "payload:" LF payload LF "```" LF
header      = ( field LF )*
field       = key ":" SP value
payload     = base64url-line ( LF base64url-line )*

uninitialised = [ marker ] "```cryptmark" LF "version: 1" LF
                "state: uninitialized" LF [ "created: " timestamp LF ]
                "```" LF
```

Rules:

- Line endings are LF. A CRLF file and a leading UTF-8 BOM are accepted on
  read and normalised to LF without BOM.
- The file ends with exactly one trailing newline after the closing fence.
- The marker is optional on read, but exactly `%% cryptmark %%` may appear
  before the fence (surrounded only by whitespace). It is an Obsidian comment,
  invisible in reading mode, and is what the plugin writes.
- Any other text before or after the block makes the note **read-only** with
  the error `foreign-content`. The plugin never deletes such text.
- The whole file must contain exactly one `cryptmark` code fence.
- Header keys are lower-case ASCII. Unknown keys and duplicate keys are
  rejected, so a newer format must bump `version`.
- `payload:` must be the last header line. Everything after it until the
  closing fence is base64url, ignoring whitespace; the writer wraps it at 76
  characters.

## Fields

| Field | Required | Value |
|---|---|---|
| `version` | yes | integer `1` |
| `cipher` | yes | `AES-256-GCM` |
| `kdf` | yes | `PBKDF2-SHA-256` |
| `iterations` | yes | integer, 100 000 … 2 000 000 |
| `salt` | yes | base64url, exactly 16 bytes |
| `nonce` | yes | base64url, exactly 12 bytes |
| `check` | yes | base64url, exactly 16 bytes |
| `created` | no | ISO-8601 UTC timestamp, normalised to `toISOString()` form |
| `hint` | no | base64url of UTF-8 text, at most 2048 bytes decoded |
| `payload` | yes | base64url ciphertext including the 16-byte GCM tag |

Base64 uses the URL-safe alphabet (`-`, `_`) without padding. The reader also
accepts standard base64 (`+`, `/`) and padding, because users and git tools
sometimes re-wrap or re-encode text; this does not change the decoded bytes.

A note with `state: uninitialized` and no payload is a placeholder created by
"Create encrypted note". It has no password yet and contains no data. Only
`version`, `state` and `created` are allowed there.

## Limits

| Limit | Value |
|---|---|
| Whole file | 8 MiB |
| Hint, decoded | 2048 bytes |
| Iterations | 100 000 … 2 000 000 |
| Plaintext | implicitly bounded by the file limit |

Anything larger produces `too-large` and is not decrypted or written.

## Cryptography

```
master   = PBKDF2-SHA-256(password, salt, iterations, 32 bytes)
encKey   = HKDF-SHA-256(master, salt, info="cryptmark/v1/enc", 32 bytes)
check    = HKDF-SHA-256(master, salt, info="cryptmark/v1/check", 16 bytes)
aad      = UTF-8("cryptmark/v1|AES-256-GCM|PBKDF2-SHA-256|" + iterations)
cipher   = AES-256-GCM(encKey, nonce, aad, UTF-8(plaintext))  // nonce 12 bytes
```

- Salt: random 16 bytes per note, and again on every password change. It is
  reused while the password stays the same; saving generates a fresh nonce.
- Nonce: random 12 bytes per encryption. Random 96-bit nonces are used because
  saves are relatively rare; the probability of collision under one key is
  negligible, and every save is a full re-encryption.
- The check value lets the UI say "wrong password" instead of "corrupt file".
  It is derived from the same master key and adds no new offline attack surface
  beyond the ciphertext.
- The AAD binds the format version, cipher, KDF and iteration count. Changing
  them invalidates the tag. Salt and nonce are already inputs to the KDF and
  GCM and cannot be swapped without breaking decryption.

The password is never stored. The unlocked session keeps the non-extractable
`encKey`; saving calls AES-GCM again with a new nonce, without re-running
PBKDF2.

## Error codes

The parser reports one of these codes; the UI maps them to localised text.

| Code | Meaning |
|---|---|
| `not-encrypted` | No `cryptmark` fence found |
| `unsupported-version` | `version` > 1 |
| `bad-header` | Missing/duplicate/unknown field, missing fence, bad state |
| `bad-field` | A field has an invalid value, base64 or length |
| `corrupt-payload` | Missing/empty payload, unclosed fence, payload shorter than a tag |
| `foreign-content` | Text outside the block |
| `conflict-markers` | Git conflict markers (`<<<<<<<` … `>>>>>>>`) |
| `empty-file` | Whitespace-only file |
| `too-large` | Over the size limit |

## Example

Fake values, correct lengths:

````markdown
%% cryptmark %%
```cryptmark
version: 1
cipher: AES-256-GCM
kdf: PBKDF2-SHA-256
iterations: 600000
salt: AAAAAAAAAAAAAAAAAAAAAA
nonce: AAAAAAAAAAAAAAAA
check: AAAAAAAAAAAAAAAAAAAAAA
created: 2026-12-02T17:00:00.000Z
hint: 0J/R0LrQvtGC0YvQuQ
payload:
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
```
````

## Decrypting without the plugin

Because the format is self-contained, a note can be recovered with ~30 lines of
Node.js. This is also the emergency path if a future version of the plugin
cannot open the note.

```js
import { readFile } from "node:fs/promises";
import { webcrypto as crypto } from "node:crypto";

const raw = await readFile("note.secret", "utf8");
const password = process.env.PASSWORD;

const block = raw.split("```cryptmark\n")[1].split("\n```")[0];
const header = {};
let payloadText = "";
let inPayload = false;
for (const line of block.split("\n")) {
  if (inPayload) { payloadText += line.trim(); continue; }
  if (line === "payload:") { inPayload = true; continue; }
  const i = line.indexOf(":");
  if (i > 0) header[line.slice(0, i)] = line.slice(i + 1).trim();
}

const b64 = (s) => Uint8Array.from(
  Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64"),
);
const utf8 = new TextEncoder();
const iterations = Number(header.iterations);
const salt = b64(header.salt);
const nonce = b64(header.nonce);

const material = await crypto.subtle.importKey(
  "raw", utf8.encode(password), "PBKDF2", false, ["deriveBits"],
);
const master = new Uint8Array(await crypto.subtle.deriveBits(
  { name: "PBKDF2", hash: "SHA-256", salt, iterations }, material, 256,
));
const hkdfKey = await crypto.subtle.importKey("raw", master, "HKDF", false, ["deriveBits"]);
const encBits = await crypto.subtle.deriveBits(
  { name: "HKDF", hash: "SHA-256", salt, info: utf8.encode("cryptmark/v1/enc") },
  hkdfKey, 256,
);
const key = await crypto.subtle.importKey(
  "raw", encBits, { name: "AES-GCM" }, false, ["decrypt"],
);
const aad = utf8.encode(
  `cryptmark/v1|AES-256-GCM|PBKDF2-SHA-256|${iterations}`,
);
const plaintext = await crypto.subtle.decrypt(
  { name: "AES-GCM", iv: nonce, additionalData: aad, tagLength: 128 },
  key, b64(payloadText),
);
console.log(new TextDecoder().decode(plaintext));
```

## Versioning

`version` is part of the header and of the AAD. A reader that sees a higher
version must refuse to open or write the note (the plugin shows an "update the
plugin" error). Old versions of the plugin must never rewrite a newer note. Any
incompatible change to the header, KDF or cipher must bump `version`.
