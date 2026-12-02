import test from "node:test";
import assert from "node:assert/strict";

import {
	CHECK_BYTES,
	DEFAULT_ITERATIONS,
	MIN_ITERATIONS,
	createNote,
	decryptText,
	encryptText,
	encryptWithKeys,
	estimatePasswordStrength,
	unlockNote,
} from "../src/core/crypto.ts";
import { normalizePlaintext } from "../src/core/format.ts";

const FAST = MIN_ITERATIONS;

test("createNote round-trips and derives keys", async () => {
	const text = "# Title\n\nПривет 你好 🌍\n";
	const { payload, keys } = await createNote("correct horse battery", text, {
		iterations: FAST,
	});
	assert.equal(payload.check.length, CHECK_BYTES);
	assert.equal(keys.iterations, FAST);
	assert.equal(keys.salt.length, 16);

	const result = await unlockNote("correct horse battery", payload);
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.equal(result.text, text);
	assert.deepEqual(result.keys.salt, payload.salt);
	assert.deepEqual(result.keys.check, payload.check);
});

test("wrong password is reported as wrong-password, not corruption", async () => {
	const { payload } = await createNote("right", "secret", {
		iterations: FAST,
	});
	const result = await decryptText("wrong", payload);
	assert.deepEqual(result, { ok: false, reason: "wrong-password" });
});

test("tampered ciphertext is reported as corruption", async () => {
	const { payload } = await createNote("pw", "secret", {
		iterations: FAST,
	});
	const tampered = {
		...payload,
		ciphertext: new Uint8Array(payload.ciphertext),
	};
	const last = tampered.ciphertext.length - 1;
	tampered.ciphertext[last] = (tampered.ciphertext[last] ?? 0) ^ 0x01;
	const result = await decryptText("pw", tampered);
	assert.deepEqual(result, { ok: false, reason: "corrupt" });
});

test("tampered check value is rejected", async () => {
	const { payload } = await createNote("pw", "secret", {
		iterations: FAST,
	});
	const badCheck = new Uint8Array(payload.check);
	badCheck[0] = (badCheck[0] ?? 0) ^ 0xff;
	const result = await decryptText("pw", { ...payload, check: badCheck });
	assert.equal(result.ok, false);
});

test("every note gets a fresh salt and nonce", async () => {
	const first = await createNote("pw", "same text", { iterations: FAST });
	const second = await createNote("pw", "same text", { iterations: FAST });
	assert.notDeepEqual(first.payload.salt, second.payload.salt);
	assert.notDeepEqual(first.payload.nonce, second.payload.nonce);
	assert.notDeepEqual(first.payload.ciphertext, second.payload.ciphertext);
});

test("a session key can encrypt again without the password", async () => {
	const { payload, keys } = await createNote("pw", "first", {
		iterations: FAST,
	});
	const second = await encryptWithKeys(keys, "second");
	const combined = {
		...payload,
		nonce: second.nonce,
		ciphertext: second.ciphertext,
	};
	const result = await decryptText("pw", combined);
	assert.deepEqual(result, { ok: true, text: "second" });
});

test("empty password is refused", async () => {
	await assert.rejects(() =>
		createNote("", "text", { iterations: FAST }),
	);
});

test("iteration bounds are enforced", async () => {
	await assert.rejects(() =>
		encryptText("pw", "x", { iterations: 10_000 }),
	);
	await assert.rejects(() =>
		encryptText("pw", "x", { iterations: 99_999 }),
	);
	await assert.rejects(() =>
		encryptText("pw", "x", { iterations: 2_000_001 }),
	);
	await assert.rejects(() =>
		encryptText("pw", "x", { iterations: 1.5 }),
	);
});

test("default iteration count is the documented 600k", () => {
	assert.equal(DEFAULT_ITERATIONS, 600_000);
});

test("large note payloads round-trip", async () => {
	const text = "line\n".repeat(40_000);
	const { payload } = await createNote("pw", text, { iterations: FAST });
	const result = await decryptText("pw", payload);
	assert.equal(result.ok, true);
	if (result.ok) assert.equal(result.text.length, text.length);
});

test("CRLF plaintext is normalised by the caller, not by crypto", async () => {
	assert.equal(normalizePlaintext("a\r\nb"), "a\nb");
});

test("password strength estimates are ordered", () => {
	assert.equal(estimatePasswordStrength(""), 0);
	assert.equal(estimatePasswordStrength("123456"), 1);
	assert.ok(estimatePasswordStrength("short") <= 2);
	assert.ok(
		estimatePasswordStrength("correct horse battery staple") >= 3,
	);
	assert.equal(
		estimatePasswordStrength("Tr0ub4dor&3x!#zQ9"),
		4,
	);
});
