import test from "node:test";
import assert from "node:assert/strict";

import { NoteConflictError } from "../src/obsidian/write.ts";
import {
	CryptmarkFormatError,
	parseDocument,
	serializeEmpty,
} from "../src/core/format.ts";
import { PATH, currentRaw, harness, open } from "./helpers/fake-note.ts";

test("a new note goes setup -> encrypted -> unlocked", async () => {
	const h = harness(serializeEmpty("2026-12-02T18:00:00.000Z"));
	const session = await open(h);
	assert.equal(session.state, "setup");

	await session.completeSetup("correct horse", "my hint", "Hello");
	assert.equal(session.state, "unlocked");
	assert.equal(session.plaintext, "Hello");

	const parsed = parseDocument(currentRaw(h));
	assert.equal(parsed.kind, "encrypted");
	if (parsed.kind !== "encrypted") return;
	assert.equal(parsed.hint, "my hint");
	assert.equal(parsed.createdAt, "2026-12-02T18:00:00.000Z");
	assert.equal(parsed.iterations, 100_000);
	session.dispose();
});

test("saving keeps the salt but uses a fresh nonce, and a new session decrypts", async () => {
	const h = harness(serializeEmpty("2026-12-02T18:00:00.000Z"));
	const session = await open(h);
	await session.completeSetup("correct horse", "", "first");

	const before = parseDocument(currentRaw(h));
	await session.save("second version");
	const after = parseDocument(currentRaw(h));
	assert.equal(before.kind, "encrypted");
	assert.equal(after.kind, "encrypted");
	if (before.kind !== "encrypted" || after.kind !== "encrypted") return;
	assert.deepEqual(after.salt, before.salt);
	assert.notDeepEqual(after.nonce, before.nonce);
	assert.notDeepEqual(after.ciphertext, before.ciphertext);

	await session.lock("manual");
	assert.equal(session.plaintext, null);
	assert.equal(session.state, "locked");

	const reopened = await open(h);
	assert.equal(reopened.state, "locked");
	assert.equal((await reopened.unlock("wrong", false)).status, "wrong-password");
	assert.equal((await reopened.unlock("correct horse", false)).status, "ok");
	assert.equal(reopened.plaintext, "second version");
	reopened.dispose();
});

test("remembering a password calls the cache; manual lock forgets it", async () => {
	const h = harness();
	const session = await open(h);
	await session.completeSetup("pw", "", "");
	await session.lock("manual");
	assert.equal((await session.unlock("pw", true)).status, "ok");
	assert.equal(h.cache.get(PATH), "pw");
	await session.lock("manual");
	assert.equal(h.cache.has(PATH), false);
	session.dispose();
});

test("auto-lock keeps a remembered password available", async () => {
	const h = harness();
	const session = await open(h);
	await session.completeSetup("pw", "", "");
	await session.lock("manual");
	assert.equal((await session.unlock("pw", true)).status, "ok");
	await session.lock("idle");
	assert.equal(h.cache.get(PATH), "pw");
	assert.equal(session.state, "locked");
	session.dispose();
});

test("changing the password invalidates the old one and keeps the content", async () => {
	const h = harness();
	const session = await open(h);
	await session.completeSetup("old password", "hint A", "body text");
	await session.changePassword("new password", "hint B");
	await session.lock("manual");

	const reopened = await open(h);
	assert.equal((await reopened.unlock("old password", false)).status, "wrong-password");
	assert.equal((await reopened.unlock("new password", false)).status, "ok");
	assert.equal(reopened.plaintext, "body text");
	const parsed = parseDocument(currentRaw(h));
	assert.equal(parsed.kind, "encrypted");
	if (parsed.kind === "encrypted") assert.equal(parsed.hint, "hint B");
	reopened.dispose();
});

test("a file changed on disk is never overwritten", async () => {
	const h = harness();
	const session = await open(h);
	await session.completeSetup("pw", "", "mine");

	// Simulate a git pull / sync writing a different encrypted note.
	const external = serializeEmpty("2026-12-03T09:00:00.000Z");
	h.vault.files.set(PATH, external);

	await assert.rejects(() => session.save("my edit"), NoteConflictError);
	assert.equal(currentRaw(h), external);
	assert.equal(session.state, "unlocked");
	assert.notEqual(session.plaintext, null);
	session.dispose();
});

test("setup refuses to overwrite a file changed after it was opened", async () => {
	const h = harness();
	const session = await open(h);
	h.vault.files.set(PATH, "someone else wrote this\n");
	await assert.rejects(
		() => session.completeSetup("pw", "", "hello"),
		NoteConflictError,
	);
	assert.equal(currentRaw(h), "someone else wrote this\n");
	session.dispose();
});

test("locking discards decrypted state but does not touch the file", async () => {
	const h = harness();
	const session = await open(h);
	await session.completeSetup("pw", "", "secret");
	const before = currentRaw(h);
	await session.lock("manual");
	assert.equal(currentRaw(h), before);
	assert.equal(session.plaintext, null);
	assert.equal(session.state, "locked");
	session.dispose();
});

test("removing encryption writes plain text in place", async () => {
	const h = harness();
	const session = await open(h);
	await session.completeSetup("pw", "", "# Plain\n\ntext");
	await session.removeEncryption();
	assert.equal(currentRaw(h), "# Plain\n\ntext\n");
	assert.equal(session.state, "removed");
	assert.equal(session.plaintext, null);
	session.dispose();
});

test("a removed or unreadable file surfaces an error state", async () => {
	const h = harness();
	const session = await open(h);
	h.vault.files.delete(PATH);
	await session.reload();
	assert.equal(session.state, "error");
	session.dispose();
});

test("an oversized save is refused before anything is written", async () => {
	const h = harness();
	const session = await open(h);
	await session.completeSetup("pw", "", "small note");
	const before = currentRaw(h);

	const huge = "a".repeat(6_500_000);
	try {
		await session.save(huge);
		assert.fail("expected the save to be refused");
	} catch (error) {
		assert.ok(error instanceof CryptmarkFormatError);
		assert.equal(error.code, "too-large");
	}

	assert.equal(currentRaw(h), before);
	assert.equal(session.plaintext, "small note");
	assert.equal(session.state, "unlocked");
	session.dispose();
});

test("a failed save while locking hides the note but keeps the draft", async () => {
	const h = harness();
	const session = await open(h);
	await session.completeSetup("pw", "", "saved text");

	// A different, valid note appears on disk (git pull / sync / another app).
	const other = harness();
	const writer = await open(other);
	await writer.completeSetup("pw", "", "external text");
	const external = currentRaw(other);
	writer.dispose();
	h.vault.files.set(PATH, external);

	session.setDirty("my unsaved draft");
	const locked = await session.lock("idle");
	assert.equal(locked, true);
	assert.equal(session.state, "locked");
	assert.equal(session.plaintext, null);
	assert.equal(session.dirtyText, null);
	assert.equal(session.pendingDraft, "my unsaved draft");
	assert.ok(session.saveError instanceof NoteConflictError);
	assert.equal(currentRaw(h), external);

	// The draft comes back after unlocking, on top of the external version.
	const outcome = await session.unlock("pw", false);
	assert.equal(outcome.status, "ok");
	assert.equal(session.state, "unlocked");
	assert.equal(session.plaintext, "external text");
	assert.equal(session.dirtyText, "my unsaved draft");
	assert.equal(session.pendingDraft, null);
	session.dispose();
});

test("a lock requested during an unlock is applied as soon as it finishes", async () => {
	const h = harness();
	const session = await open(h);
	await session.completeSetup("pw", "", "secret");
	await session.lock("manual");

	// Simulate the window being hidden while PBKDF2 is still running.
	session.busy = true;
	session.requestLock("hidden");
	session.busy = false;

	const outcome = await session.unlock("pw", false);
	assert.equal(outcome.status, "ok");
	assert.equal(session.state, "locked");
	assert.equal(session.plaintext, null);
	session.dispose();
});

test("only one pane can hold the editor lease at a time", async () => {
	const h = harness();
	const session = await open(h);
	await session.completeSetup("pw", "", "");
	const first = {};
	const second = {};
	assert.equal(session.beginEdit(first), true);
	assert.equal(session.beginEdit(second), false);
	assert.equal(session.isEditedByOther(second), true);
	session.endEdit(first);
	assert.equal(session.beginEdit(second), true);
	session.dispose();
});
