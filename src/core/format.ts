/**
 * The on-disk format of a CryptMark note.
 *
 * A note is a normal `.md` file. The whole file is one fenced code block with
 * a stable, human-readable header and a line-wrapped ciphertext:
 *
 *   %% cryptmark %%
 *   ```cryptmark
 *   version: 1
 *   cipher: AES-256-GCM
 *   kdf: PBKDF2-SHA-256
 *   iterations: 600000
 *   salt: ...
 *   nonce: ...
 *   check: ...
 *   created: 2026-12-02T17:00:00.000Z
 *   hint: ...
 *   payload:
 *   <base64url, 76 characters per line>
 *   ```
 *
 * Why this shape:
 *  - it stays a text file, so git diffs, merges, `git gc` and Obsidian Sync
 *    all behave normally;
 *  - the file is never renamed, so links, backlinks and sync never see a
 *    "missing file";
 *  - everything needed to derive the key is in the header, so a note is
 *    self-contained and portable;
 *  - the parser is strict: anything unexpected makes the note read-only
 *    instead of silently re-encrypting a damaged file.
 *
 * The optional `%% cryptmark %%` marker is an Obsidian comment, invisible in
 * reading mode. It lets a person (or a script) recognise the file after a
 * conflict, when the fence itself may be damaged.
 */

import {
	type Bytes,
	base64ToBytes,
	bytesToBase64Url,
	normalizeNewlines,
	utf8Decode,
	utf8Encode,
	wrapLines,
} from "./bytes.ts";
import {
	CHECK_BYTES,
	CIPHER_NAME,
	KDF_NAME,
	MAX_ITERATIONS,
	MIN_ITERATIONS,
	NONCE_BYTES,
	SALT_BYTES,
} from "./crypto.ts";

export const FORMAT_VERSION = 1;
export const CODE_BLOCK_LANGUAGE = "cryptmark";
export const FILE_MARKER = "%% cryptmark %%";
export const PAYLOAD_LINE_WIDTH = 76;
export const MAX_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_HINT_BYTES = 2048;

const KNOWN_HEADER_KEYS = new Set([
	"version",
	"cipher",
	"kdf",
	"iterations",
	"salt",
	"nonce",
	"check",
	"created",
	"hint",
]);

const KNOWN_EMPTY_HEADER_KEYS = new Set(["version", "state", "created"]);

export type FormatErrorCode =
	| "not-encrypted"
	| "unsupported-version"
	| "bad-header"
	| "bad-field"
	| "corrupt-payload"
	| "foreign-content"
	| "conflict-markers"
	| "empty-file"
	| "too-large";

export interface FormatErrorDetails {
	field?: string;
	version?: number;
}

export class CryptmarkFormatError extends Error {
	readonly code: FormatErrorCode;
	readonly details: FormatErrorDetails;

	constructor(
		code: FormatErrorCode,
		message: string,
		details: FormatErrorDetails = {},
	) {
		super(message);
		this.name = "CryptmarkFormatError";
		this.code = code;
		this.details = details;
	}
}

export interface CryptmarkHeader {
	version: number;
	iterations: number;
	salt: Bytes;
	nonce: Bytes;
	check: Bytes;
	createdAt: string | null;
	hint: string | null;
}

export interface EncryptedDocument extends CryptmarkHeader {
	kind: "encrypted";
	ciphertext: Bytes;
	/** Exact text this document was parsed from, used for compare-and-swap. */
	raw: string;
}

export interface EmptyDocument {
	kind: "uninitialized";
	version: number;
	createdAt: string | null;
	raw: string;
}

export type ParsedDocument = EncryptedDocument | EmptyDocument;

export interface SerializeInput {
	iterations: number;
	salt: Bytes;
	nonce: Bytes;
	check: Bytes;
	ciphertext: Bytes;
	hint: string | null;
	createdAt: string | null;
}

function fail(
	code: FormatErrorCode,
	message: string,
	details: FormatErrorDetails = {},
): never {
	throw new CryptmarkFormatError(code, message, details);
}

function decodeField(name: string, value: string): Bytes {
	try {
		return base64ToBytes(value);
	} catch {
		return fail("bad-field", `Invalid base64 in "${name}"`, { field: name });
	}
}

function expectLength(
	name: string,
	bytes: Bytes,
	length: number,
): Bytes {
	if (bytes.length !== length) {
		fail(
			"bad-field",
			`"${name}" must be ${String(length)} bytes, got ${String(bytes.length)}`,
			{ field: name },
		);
	}
	return bytes;
}

function parseCreatedAt(value: string | undefined): string | null {
	if (value === undefined || value === "") return null;
	const time = Date.parse(value);
	if (Number.isNaN(time)) {
		fail("bad-field", `Invalid "created" timestamp`, { field: "created" });
	}
	return new Date(time).toISOString();
}

export function hasConflictMarkers(text: string): boolean {
	const starts = /^<{7}(?:[ \t].*)?$/m.test(text);
	const ends = /^>{7}(?:[ \t].*)?$/m.test(text);
	return starts && ends;
}

/** Fast check used to decide whether a file is worth parsing/forcing preview. */
export function isCryptmarkLike(text: string): boolean {
	const normalised = normalizeNewlines(text).trimStart();
	return (
		normalised.startsWith(FILE_MARKER) ||
		/^`{3,}[ \t]*cryptmark[ \t]*(\r?\n|$)/.test(normalised)
	);
}

interface ExtractedBlock {
	block: string;
	prefix: string;
	suffix: string;
}

function extractBlock(text: string): ExtractedBlock {
	const open = /^(`{3,})cryptmark[ \t]*$/m.exec(text);
	if (!open || open.index === undefined) {
		if (text.includes(FILE_MARKER)) {
			fail(
				"bad-header",
				"Found the CryptMark marker but no opening code fence",
			);
		}
		fail("not-encrypted", "No CryptMark code block found");
	}

	const fenceLength = open[1]?.length ?? 3;
	const afterOpen = text.slice(open.index + open[0].length);
	if (!afterOpen.startsWith("\n")) {
		fail("bad-header", "The opening code fence must be on its own line");
	}

	const closing = new RegExp("^`{" + String(fenceLength) + ",}[ \\t]*$", "m");
	const closeMatch = closing.exec(afterOpen);
	if (!closeMatch || closeMatch.index === undefined) {
		fail("corrupt-payload", "The code block is not closed");
	}

	const bodyStart = 1;
	const block = afterOpen.slice(bodyStart, closeMatch.index).replace(/\n$/, "");
	const suffix = afterOpen
		.slice(closeMatch.index + closeMatch[0].length)
		.trim();
	const prefix = text.slice(0, open.index).trim();

	return { block, prefix, suffix };
}

interface RawHeader {
	values: Map<string, string>;
	payloadLines: string[] | null;
}

function readHeader(block: string): RawHeader {
	const lines = block.split("\n");
	const values = new Map<string, string>();
	let index = 0;

	for (; index < lines.length; index++) {
		const line = lines[index] ?? "";
		if (line.trim() === "") {
			if (values.size === 0) continue;
			fail("bad-header", "Unexpected blank line inside the header");
		}
		if (/^payload:[ \t]*$/.test(line)) {
			return { values, payloadLines: lines.slice(index + 1) };
		}
		const match = /^([a-z][a-z0-9_-]*):[ \t]*(.*)$/.exec(line);
		if (!match) {
			fail("bad-header", `Unrecognised header line: ${line.slice(0, 60)}`);
		}
		const key = match[1] ?? "";
		const value = match[2] ?? "";
		if (values.has(key)) {
			fail("bad-header", `Duplicate header key "${key}"`);
		}
		values.set(key, value);
	}

	return { values, payloadLines: null };
}

function versionOf(values: Map<string, string>): number {
	const raw = values.get("version");
	if (raw === undefined) {
		fail("bad-header", 'Missing "version" field');
	}
	if (!/^[0-9]+$/.test(raw)) {
		fail("bad-field", 'Invalid "version" field', { field: "version" });
	}
	return Number.parseInt(raw, 10);
}

function parseEmptyDocument(
	values: Map<string, string>,
	createdAtRaw: string | undefined,
	raw: string,
): EmptyDocument {
	for (const key of values.keys()) {
		if (!KNOWN_EMPTY_HEADER_KEYS.has(key)) {
			fail("bad-header", `Unexpected field "${key}" in an empty note`);
		}
	}
	return {
		kind: "uninitialized",
		version: FORMAT_VERSION,
		createdAt: parseCreatedAt(createdAtRaw),
		raw,
	};
}

export function parseDocument(rawInput: string): ParsedDocument {
	if (typeof rawInput !== "string") {
		fail("not-encrypted", "File content is not text");
	}
	if (rawInput.length > MAX_FILE_BYTES) {
		fail("too-large", "File is larger than the supported limit");
	}

	const text = normalizeNewlines(rawInput);
	if (text.trim().length === 0) {
		fail("empty-file", "File is empty");
	}
	if (hasConflictMarkers(text)) {
		fail(
			"conflict-markers",
			"File contains git merge conflict markers",
		);
	}

	const { block, prefix, suffix } = extractBlock(text);
	if (prefix !== "" && prefix !== FILE_MARKER) {
		fail(
			"foreign-content",
			"File contains text before the encrypted block",
		);
	}
	if (suffix !== "") {
		fail(
			"foreign-content",
			"File contains text after the encrypted block",
		);
	}

	const { values, payloadLines } = readHeader(block);
	const version = versionOf(values);

	if (version > FORMAT_VERSION) {
		fail(
			"unsupported-version",
			`Note format version ${String(version)} is newer than this plugin supports`,
			{ version },
		);
	}
	if (version < FORMAT_VERSION) {
		fail("bad-header", `Unsupported note format version ${String(version)}`);
	}

	const state = values.get("state");
	if (state !== undefined) {
		if (state !== "uninitialized") {
			fail("bad-field", 'Unknown "state" value', { field: "state" });
		}
		if (payloadLines !== null) {
			fail("bad-header", "An empty note must not contain a payload");
		}
		return parseEmptyDocument(values, values.get("created"), text);
	}

	if (payloadLines === null) {
		fail("corrupt-payload", "Missing payload");
	}

	for (const key of values.keys()) {
		if (!KNOWN_HEADER_KEYS.has(key)) {
			fail("bad-header", `Unknown header field "${key}"`);
		}
	}

	if (values.get("cipher") !== CIPHER_NAME) {
		fail("bad-header", "Unsupported cipher", { field: "cipher" });
	}
	if (values.get("kdf") !== KDF_NAME) {
		fail("bad-header", "Unsupported key derivation function", {
			field: "kdf",
		});
	}

	const iterationsRaw = values.get("iterations");
	if (iterationsRaw === undefined || !/^[0-9]+$/.test(iterationsRaw)) {
		fail("bad-field", "Invalid iteration count", { field: "iterations" });
	}
	const iterations = Number.parseInt(iterationsRaw, 10);
	if (iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) {
		fail(
			"bad-field",
			"Iteration count is outside the supported range",
			{ field: "iterations" },
		);
	}

	const saltRaw = values.get("salt");
	const nonceRaw = values.get("nonce");
	const checkRaw = values.get("check");
	if (saltRaw === undefined) {
		fail("bad-field", 'Missing "salt"', { field: "salt" });
	}
	if (nonceRaw === undefined) {
		fail("bad-field", 'Missing "nonce"', { field: "nonce" });
	}
	if (checkRaw === undefined) {
		fail("bad-field", 'Missing "check"', { field: "check" });
	}

	const salt = expectLength("salt", decodeField("salt", saltRaw), SALT_BYTES);
	const nonce = expectLength(
		"nonce",
		decodeField("nonce", nonceRaw),
		NONCE_BYTES,
	);
	const check = expectLength(
		"check",
		decodeField("check", checkRaw),
		CHECK_BYTES,
	);

	const payloadText = payloadLines.join("").replace(/\s+/g, "");
	if (payloadText.length === 0) {
		fail("corrupt-payload", "Payload is empty");
	}
	const ciphertext = decodeField("payload", payloadText);
	if (ciphertext.length < 16) {
		fail("corrupt-payload", "Payload is shorter than the authentication tag");
	}

	let hint: string | null = null;
	const hintRaw = values.get("hint");
	if (hintRaw !== undefined && hintRaw !== "") {
		const hintBytes = decodeField("hint", hintRaw);
		if (hintBytes.length > MAX_HINT_BYTES) {
			fail("bad-field", "Hint is too long", { field: "hint" });
		}
		try {
			hint = utf8Decode(hintBytes);
		} catch {
			fail("bad-field", "Hint is not valid UTF-8", { field: "hint" });
		}
	}

	return {
		kind: "encrypted",
		version,
		iterations,
		salt,
		nonce,
		check,
		ciphertext,
		createdAt: parseCreatedAt(values.get("created")),
		hint,
		raw: text,
	};
}

export function serializeEncrypted(input: SerializeInput): string {
	const lines: string[] = [
		FILE_MARKER,
		"```cryptmark",
		`version: ${String(FORMAT_VERSION)}`,
		`cipher: ${CIPHER_NAME}`,
		`kdf: ${KDF_NAME}`,
		`iterations: ${String(input.iterations)}`,
		`salt: ${bytesToBase64Url(input.salt)}`,
		`nonce: ${bytesToBase64Url(input.nonce)}`,
		`check: ${bytesToBase64Url(input.check)}`,
	];
	if (input.createdAt !== null) {
		lines.push(`created: ${input.createdAt}`);
	}
	if (input.hint !== null && input.hint !== "") {
		const hintBytes = utf8Encode(input.hint);
		if (hintBytes.length > MAX_HINT_BYTES) {
			throw new Error("Hint is too long");
		}
		lines.push(`hint: ${bytesToBase64Url(hintBytes)}`);
	}
	lines.push("payload:");
	lines.push(
		...wrapLines(
			bytesToBase64Url(input.ciphertext),
			PAYLOAD_LINE_WIDTH,
		),
	);
	lines.push("```", "");
	return lines.join("\n");
}

export function serializeEmpty(createdAt: string): string {
	return [
		FILE_MARKER,
		"```cryptmark",
		`version: ${String(FORMAT_VERSION)}`,
		"state: uninitialized",
		`created: ${createdAt}`,
		"```",
		"",
	].join("\n");
}

/** Human-readable one-line summary for diagnostics. */
export function describeDocument(document: ParsedDocument): string {
	if (document.kind === "uninitialized") {
		return `uninitialized version=${String(document.version)}`;
	}
	return [
		`version=${String(document.version)}`,
		`iterations=${String(document.iterations)}`,
		`ciphertext=${String(document.ciphertext.length)}B`,
		`hint=${document.hint === null ? "no" : "yes"}`,
		`created=${document.createdAt ?? "unknown"}`,
	].join(" ");
}

/** Normalises the text a user edits before encrypting. */
export function normalizePlaintext(text: string): string {
	return normalizeNewlines(text);
}
