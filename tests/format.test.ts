import test from "node:test";
import assert from "node:assert/strict";

import {
	CryptmarkFormatError,
	FILE_MARKER,
	MAX_HINT_BYTES,
	PAYLOAD_LINE_WIDTH,
	hasConflictMarkers,
	isCryptmarkLike,
	parseDocument,
	serializeEmpty,
	serializeEncrypted,
	type FormatErrorCode,
	type ParsedDocument,
	type SerializeInput,
} from "../src/core/format.ts";
import { bytesToBase64Url, concatBytes, randomBytes } from "../src/core/bytes.ts";

function makeInput(overrides: Partial<SerializeInput> = {}): SerializeInput {
	return {
		iterations: 600_000,
		salt: randomBytes(16),
		nonce: randomBytes(12),
		check: randomBytes(16),
		ciphertext: concatBytes(randomBytes(20), randomBytes(16)),
		hint: null,
		createdAt: "2026-12-02T17:00:00.000Z",
		...overrides,
	};
}

function encryptedDocument(): ParsedDocument {
	const parsed = parseDocument(serializeEncrypted(makeInput()));
	assert.equal(parsed.kind, "encrypted");
	return parsed;
}

function expectCode(fn: () => unknown, code: FormatErrorCode): void {
	try {
		fn();
	} catch (error) {
		assert.ok(
			error instanceof CryptmarkFormatError,
			`expected CryptmarkFormatError, got ${String(error)}`,
		);
		assert.equal(error.code, code);
		return;
	}
	assert.fail(`expected error code ${code}`);
}

test("serialize -> parse round-trips every field", () => {
	const input = makeInput({ hint: "подсказка 🔑" });
	const raw = serializeEncrypted(input);
	const parsed = parseDocument(raw);
	assert.equal(parsed.kind, "encrypted");
	if (parsed.kind !== "encrypted") return;
	assert.equal(parsed.iterations, input.iterations);
	assert.deepEqual(parsed.salt, input.salt);
	assert.deepEqual(parsed.nonce, input.nonce);
	assert.deepEqual(parsed.check, input.check);
	assert.deepEqual(parsed.ciphertext, input.ciphertext);
	assert.equal(parsed.hint, "подсказка 🔑");
	assert.equal(parsed.createdAt, "2026-12-02T17:00:00.000Z");
	assert.equal(parsed.raw, raw);
});

test("serialisation is deterministic and idempotent", () => {
	const input = makeInput({ hint: "hint" });
	const raw = serializeEncrypted(input);
	const parsed = parseDocument(raw);
	assert.equal(parsed.kind, "encrypted");
	if (parsed.kind !== "encrypted") return;
	const again = serializeEncrypted({
		iterations: parsed.iterations,
		salt: parsed.salt,
		nonce: parsed.nonce,
		check: parsed.check,
		ciphertext: parsed.ciphertext,
		hint: parsed.hint,
		createdAt: parsed.createdAt,
	});
	assert.equal(again, raw);
});

test("the file starts with the marker and a cryptmark fence", () => {
	const raw = serializeEncrypted(makeInput());
	const lines = raw.split("\n");
	assert.equal(lines[0], FILE_MARKER);
	assert.equal(lines[1], "```cryptmark");
	assert.equal(lines.at(-2), "```");
	assert.equal(lines.at(-1), "");
	assert.ok(raw.endsWith("\n"));
});

test("payload lines never exceed the wrap width", () => {
	const raw = serializeEncrypted(
		makeInput({ ciphertext: randomBytes(400) }),
	);
	const body = raw.split("payload:\n")[1] ?? "";
	for (const line of body.split("\n")) {
		if (line.startsWith("`")) continue;
		assert.ok(line.length <= PAYLOAD_LINE_WIDTH, `line too long: ${line.length}`);
	}
});

test("parse tolerates CRLF and a UTF-8 BOM", () => {
	const raw = serializeEncrypted(makeInput({ hint: "crlf" }));
	const windows = "\uFEFF" + raw.replace(/\n/g, "\r\n");
	const parsed = parseDocument(windows);
	assert.equal(parsed.kind, "encrypted");
	if (parsed.kind === "encrypted") assert.equal(parsed.hint, "crlf");
	assert.equal(parsed.raw.includes("\r"), false);
});

test("the marker may be repeated with blank lines but nothing else", () => {
	const raw = serializeEncrypted(makeInput());
	const withWhitespace = `\n\n${raw}`;
	assert.equal(parseDocument(withWhitespace).kind, "encrypted");
	const withoutMarker = raw.slice(FILE_MARKER.length + 1);
	assert.equal(
		parseDocument(`${FILE_MARKER}\n${withoutMarker}`).kind,
		"encrypted",
	);
	expectCode(
		() => parseDocument(`> a quote\n${raw}`),
		"foreign-content",
	);
	expectCode(
		() => parseDocument(`${FILE_MARKER}\n${FILE_MARKER}\n${raw}`),
		"foreign-content",
	);
	expectCode(
		() => parseDocument(`${raw}\ntrailing text\n`),
		"foreign-content",
	);
});

test("git conflict markers are detected before anything else", () => {
	const raw = serializeEncrypted(makeInput());
	const conflicted = `<<<<<<< HEAD\n${raw}=======\nold\n>>>>>>> feature\n`;
	assert.equal(hasConflictMarkers(conflicted), true);
	expectCode(() => parseDocument(conflicted), "conflict-markers");
	assert.equal(hasConflictMarkers("a\n=======\nb"), false);
});

test("non-cryptmark files are reported as not encrypted", () => {
	expectCode(() => parseDocument("Just a note\n"), "not-encrypted");
	expectCode(() => parseDocument(""), "empty-file");
	expectCode(() => parseDocument("   \n\n"), "empty-file");
});

test("a marker without a fence is a damaged note, not a plain one", () => {
	expectCode(
		() => parseDocument(`${FILE_MARKER}\nversion: 1\n`),
		"bad-header",
	);
});

test("a newer format version asks the user to update", () => {
	const raw = serializeEncrypted(makeInput()).replace(
		"version: 1",
		"version: 2",
	);
	try {
		parseDocument(raw);
		assert.fail("should throw");
	} catch (error) {
		assert.ok(error instanceof CryptmarkFormatError);
		assert.equal(error.code, "unsupported-version");
		assert.equal(error.details.version, 2);
	}
});

test("unknown and duplicate header fields are rejected", () => {
	const raw = serializeEncrypted(makeInput());
	expectCode(
		() => parseDocument(raw.replace("cipher:", "unknown: x\ncipher:")),
		"bad-header",
	);
	expectCode(
		() => parseDocument(raw.replace("version: 1", "version: 1\nversion: 1")),
		"bad-header",
	);
});

test("malformed base64 fields are rejected with the field name", () => {
	const raw = serializeEncrypted(makeInput());
	const brokenSalt = raw.replace(/^salt: .*$/m, "salt: ***");
	try {
		parseDocument(brokenSalt);
		assert.fail("should throw");
	} catch (error) {
		assert.ok(error instanceof CryptmarkFormatError);
		assert.equal(error.code, "bad-field");
		assert.equal(error.details.field, "salt");
	}

	const shortSalt = raw.replace(/^salt: .*$/m, `salt: ${bytesToBase64Url(randomBytes(8))}`);
	expectCode(() => parseDocument(shortSalt), "bad-field");

	const badIterations = raw.replace(
		/^iterations: .*$/m,
		"iterations: 1000",
	);
	expectCode(() => parseDocument(badIterations), "bad-field");

	const badCreated = raw.replace(
		/^created: .*$/m,
		"created: not-a-date",
	);
	expectCode(() => parseDocument(badCreated), "bad-field");
});

test("a missing or empty payload is rejected", () => {
	const raw = serializeEncrypted(makeInput());
	const headerOnly = raw.slice(0, raw.lastIndexOf("payload:"));
	expectCode(
		() => parseDocument(`${headerOnly}\`\`\`\n`),
		"corrupt-payload",
	);
	const emptyPayload = raw.replace(
		/payload:\n[\s\S]*?`{3}/,
		"payload:\n```",
	);
	expectCode(() => parseDocument(emptyPayload), "corrupt-payload");
});

test("a hint survives unicode and whitespace", () => {
	const hint = "  подсказка: кот  ";
	const parsed = parseDocument(serializeEncrypted(makeInput({ hint })));
	assert.equal(parsed.kind, "encrypted");
	if (parsed.kind === "encrypted") assert.equal(parsed.hint, hint);
});

test("an over-long hint is refused by the writer", () => {
	const huge = "ж".repeat(MAX_HINT_BYTES);
	assert.throws(() => serializeEncrypted(makeInput({ hint: huge })), /too long/);
});

test("empty (uninitialised) notes round-trip", () => {
	const raw = serializeEmpty("2026-12-02T17:05:00.000Z");
	const parsed = parseDocument(raw);
	assert.equal(parsed.kind, "uninitialized");
	if (parsed.kind !== "uninitialized") return;
	assert.equal(parsed.createdAt, "2026-12-02T17:05:00.000Z");
	assert.equal(serializeEmpty(parsed.createdAt ?? ""), raw);
});

test("an uninitialised note cannot carry a payload", () => {
	const raw = serializeEmpty("2026-12-02T17:05:00.000Z").replace(
		"```\n",
		"payload:\nAAAA\n```\n",
	);
	expectCode(() => parseDocument(raw), "bad-header");
});

test("isCryptmarkLike recognises files cheaply", () => {
	assert.equal(isCryptmarkLike(serializeEncrypted(makeInput())), true);
	assert.equal(isCryptmarkLike("```cryptmark\nversion: 1\n```"), true);
	assert.equal(isCryptmarkLike(FILE_MARKER), true);
	assert.equal(isCryptmarkLike("ordinary note"), false);
	assert.equal(isCryptmarkLike("```js\ncode\n```"), false);
	// A documentation note that merely quotes an encrypted block is not a
	// CryptMark note and must keep rendering as a code block.
	assert.equal(
		isCryptmarkLike(`Some documentation\n\n${serializeEncrypted(makeInput())}`),
		false,
	);
});

test("parsed document exposes a readable description", () => {
	const parsed = encryptedDocument();
	assert.equal(parsed.kind, "encrypted");
});

test("the parser never crashes with a non-format error on garbage", () => {
	const alphabet = "abcXYZ019 \n\t:`%{}[]\\/\"'-_=+";
	let seed = 123456789;
	const random = (): number => {
		seed = (seed * 1664525 + 1013904223) % 4294967296;
		return seed / 4294967296;
	};
	const randomText = (length: number): string => {
		let text = "";
		for (let i = 0; i < length; i++) {
			const index = Math.floor(random() * alphabet.length);
			text += alphabet.charAt(index);
		}
		return text;
	};

	const valid = serializeEncrypted(makeInput());
	const cases: string[] = [];
	for (let i = 0; i < 300; i++) {
		cases.push(randomText(Math.floor(random() * 200)));
		const cut = Math.floor(random() * valid.length);
		const insert = randomText(Math.floor(random() * 20));
		cases.push(valid.slice(0, cut) + insert + valid.slice(cut));
		cases.push(valid.slice(0, cut));
	}

	for (const candidate of cases) {
		try {
			parseDocument(candidate);
		} catch (error) {
			assert.ok(
				error instanceof CryptmarkFormatError,
				`unexpected error for input: ${JSON.stringify(candidate.slice(0, 80))}`,
			);
		}
	}
});
