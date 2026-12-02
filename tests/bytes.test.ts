import test from "node:test";
import assert from "node:assert/strict";

import {
	base64ToBytes,
	bytesToBase64,
	bytesToBase64Url,
	concatBytes,
	equalBytes,
	normalizeNewlines,
	utf8Decode,
	utf8Encode,
	wrapLines,
} from "../src/core/bytes.ts";

test("base64url matches known vectors", () => {
	assert.equal(bytesToBase64Url(utf8Encode("hello")), "aGVsbG8");
	assert.equal(bytesToBase64Url(utf8Encode("")), "");
	assert.equal(bytesToBase64Url(new Uint8Array([0xfb, 0xff])), "-_8");
	assert.equal(bytesToBase64(new Uint8Array([0xfb, 0xff])), "+/8=");
});

test("base64url round-trips every length up to 300 bytes", () => {
	for (let length = 0; length <= 300; length++) {
		const bytes = new Uint8Array(length);
		for (let i = 0; i < length; i++) bytes[i] = (i * 37 + length) & 0xff;
		const encoded = bytesToBase64Url(bytes);
		assert.doesNotMatch(encoded, /[+/=]/, "url alphabet only");
		assert.deepEqual(base64ToBytes(encoded), bytes, `length ${length}`);
	}
});

test("base64 decoder tolerates whitespace, padding and standard alphabet", () => {
	const bytes = utf8Encode("a notes");
	const standard = bytesToBase64(bytes);
	assert.match(standard, /=$/);
	assert.deepEqual(base64ToBytes(standard), bytes);
	assert.deepEqual(base64ToBytes(`  ${standard.slice(0, 4)}\n${standard.slice(4)} `), bytes);
});

test("base64 decoder rejects malformed input", () => {
	assert.throws(() => base64ToBytes("a"));
	assert.throws(() => base64ToBytes("ab$d"));
	assert.throws(() => base64ToBytes("abc=d"));
});

test("utf8 handles unicode and rejects broken sequences", () => {
	const text = "Привет, мир! 你好 🌍";
	assert.equal(utf8Decode(utf8Encode(text)), text);
	assert.throws(() => utf8Decode(new Uint8Array([0xff, 0xfe])));
});

test("normalizeNewlines strips one BOM and normalises line endings", () => {
	assert.equal(normalizeNewlines("\uFEFFa\r\nb\rc\nd"), "a\nb\nc\nd");
	assert.equal(normalizeNewlines("\uFEFF\uFEFFx"), "\uFEFFx");
});

test("concatBytes and equalBytes behave", () => {
	const joined = concatBytes(new Uint8Array([1]), new Uint8Array([2, 3]));
	assert.deepEqual(joined, new Uint8Array([1, 2, 3]));
	assert.equal(equalBytes(new Uint8Array([1, 2]), new Uint8Array([1, 2])), true);
	assert.equal(equalBytes(new Uint8Array([1, 2]), new Uint8Array([1, 3])), false);
	assert.equal(equalBytes(new Uint8Array([1]), new Uint8Array([1, 0])), false);
});

test("wrapLines wraps without losing characters", () => {
	assert.deepEqual(wrapLines("abcdefg", 3), ["abc", "def", "g"]);
	assert.equal(wrapLines("", 3).length, 0);
	assert.deepEqual(wrapLines("123456", 3), ["123", "456"]);
	assert.throws(() => wrapLines("x", 0));
});
