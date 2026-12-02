import test from "node:test";
import assert from "node:assert/strict";

import { installDom, pause } from "./helpers/dom.ts";
import {
	harness,
	open,
	readPlaintext,
	type Harness,
} from "./helpers/fake-note.ts";
import type { PanelHost } from "../src/obsidian/panel.ts";
import type { NoteSession } from "../src/obsidian/session.ts";
import { I18n } from "../src/i18n/index.ts";

installDom();
const { NotePanel } = await import("../src/obsidian/panel.ts");

interface Mounted {
	panel: InstanceType<typeof NotePanel>;
	session: NoteSession;
	notices: string[];
	i18n: I18n;
	parent: HTMLElement;
}

async function mount(
	h: Harness,
	session: NoteSession,
	i18n = new I18n("en"),
): Promise<Mounted> {
	const notices: string[] = [];
	const host: PanelHost = {
		app: h.app,
		settings: h.settings,
		i18n,
		notify: (message) => notices.push(message),
		openSource: () => undefined,
		revealFile: () => undefined,
		rerenderNote: () => undefined,
	};
	const parent = document.createElement("div");
	document.body.appendChild(parent);
	const panel = new NotePanel(parent, host, session);
	await pause(0);
	return { panel, session, notices, i18n, parent };
}

function submitForm(root: HTMLElement, password: string): void {
	const input = root.querySelector<HTMLInputElement>("input.cryptmark-input");
	assert.ok(input, "password input exists");
	input.value = password;
	input.dispatchEvent(new Event("input", { bubbles: true }));
	const form = root.querySelector("form");
	assert.ok(form, "form exists");
	form.dispatchEvent(
		new Event("submit", { bubbles: true, cancelable: true }),
	);
}

function clickLabel(root: HTMLElement, label: string): void {
	const button = root.querySelector<HTMLButtonElement>(
		`button[aria-label="${label}"]`,
	);
	assert.ok(button, `button "${label}" exists`);
	button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
}

async function cleanup(mounted: Mounted): Promise<void> {
	mounted.panel.destroy();
	// Give the panel's "save draft on close" a chance to finish first.
	await pause(100);
	mounted.session.dispose();
	mounted.parent.remove();
}

function clickText(root: HTMLElement, text: string): void {
	const buttons = [...root.querySelectorAll("button")];
	const target = buttons.find((button) =>
		(button.textContent ?? "").includes(text),
	);
	assert.ok(target, `button containing "${text}" exists`);
	target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
}

test("the locked panel asks for the password in place and unlocks", async () => {
	const h = harness();
	const seed = await open(h);
	await seed.completeSetup("pw", "a hint", "Hello **world**");
	await seed.lock("manual");
	seed.dispose();

	const session = await open(h);
	const mounted = await mount(h, session);
	const { panel } = mounted;

	assert.equal(panel.root.dataset.state, "locked");
	assert.match(panel.root.textContent ?? "", /This note is encrypted/);
	assert.match(panel.root.textContent ?? "", /Hint: a hint/);
	const input = panel.root.querySelector("input.cryptmark-input");
	assert.ok(input, "no password input in the note pane");

	submitForm(panel.root, "wrong");
	await pause(120);
	assert.equal(panel.root.dataset.state, "locked");
	assert.match(panel.root.textContent ?? "", /Wrong password/);

	submitForm(panel.root, "pw");
	await pause(150);
	assert.equal(panel.root.dataset.state, "unlocked");
	assert.match(panel.root.textContent ?? "", /Hello \*\*world\*\*/);

	clickLabel(panel.root, "Edit");
	const textarea = panel.root.querySelector<HTMLTextAreaElement>(
		"textarea.cryptmark-editor",
	);
	assert.ok(textarea, "inline editor did not open");
	textarea.value = "Edited inline";
	textarea.dispatchEvent(new Event("input", { bubbles: true }));
	await pause(10);
	clickLabel(panel.root, "Save");
	await pause(150);
	assert.equal(panel.root.dataset.state, "unlocked");
	assert.equal(await readPlaintext(h, "pw"), "Edited inline");

	clickLabel(panel.root, "Lock now");
	await pause(120);
	assert.equal(panel.root.dataset.state, "locked");
	assert.equal(session.plaintext, null);
	assert.doesNotMatch(panel.root.textContent ?? "", /Edited inline/);

	await cleanup(mounted);
});

test("a new note is set up with an inline form and autosaves the draft", async () => {
	const h = harness();
	const session = await open(h);
	const mounted = await mount(h, session);
	const { panel } = mounted;

	assert.equal(session.state, "setup");
	assert.match(panel.root.textContent ?? "", /Set a password/);

	const inputs = panel.root.querySelectorAll<HTMLInputElement>(
		"input[type=password].cryptmark-input",
	);
	assert.equal(inputs.length, 2, "password + confirmation");
	const password = inputs[0];
	const confirmation = inputs[1];
	const hint = panel.root.querySelector<HTMLInputElement>(
		"input[type=text].cryptmark-input",
	);
	assert.ok(password && confirmation && hint);
	password.value = "long enough password";
	password.dispatchEvent(new Event("input", { bubbles: true }));
	confirmation.value = "long enough password";
	confirmation.dispatchEvent(new Event("input", { bubbles: true }));
	hint.value = "my hint";
	hint.dispatchEvent(new Event("input", { bubbles: true }));

	const form = panel.root.querySelector("form");
	assert.ok(form);
	form.dispatchEvent(
		new Event("submit", { bubbles: true, cancelable: true }),
	);
	await pause(150);

	assert.equal(session.state, "unlocked");
	const textarea = panel.root.querySelector<HTMLTextAreaElement>(
		"textarea.cryptmark-editor",
	);
	assert.ok(textarea, "a new note should open in the editor");

	textarea.value = "Autosaved draft";
	textarea.dispatchEvent(new Event("input", { bubbles: true }));
	// The panel autosaves two seconds after the last keystroke.
	await pause(4300);
	assert.equal(await readPlaintext(h, "long enough password"), "Autosaved draft");

	await cleanup(mounted);
});

test("inactivity hides the note without data loss", async () => {
	const h = harness();
	h.settings.autoLockMinutes = 0.01; // 600 ms, for the test only

	const seed = await open(h);
	await seed.completeSetup("pw", "", "very secret text");
	await seed.lock("manual");
	seed.dispose();

	const session = await open(h);
	const mounted = await mount(h, session);
	assert.equal(session.state, "locked");

	submitForm(mounted.panel.root, "pw");
	await pause(150);
	assert.equal(session.state, "unlocked");
	assert.match(mounted.panel.root.textContent ?? "", /very secret text/);

	await pause(900);
	assert.equal(session.state, "locked");
	assert.equal(session.plaintext, null);
	assert.doesNotMatch(mounted.panel.root.textContent ?? "", /very secret text/);
	assert.match(mounted.panel.root.textContent ?? "", /This note is encrypted/);

	await cleanup(mounted);
});

test("switching the interface language re-renders the panel", async () => {
	const h = harness();
	const seed = await open(h);
	await seed.completeSetup("pw", "", "text");
	await seed.lock("manual");
	seed.dispose();

	const session = await open(h);
	const mounted = await mount(h, session);
	assert.match(mounted.panel.root.textContent ?? "", /This note is encrypted/);

	mounted.i18n.setLanguage("ru");
	mounted.panel.refresh();
	assert.match(mounted.panel.root.textContent ?? "", /Эта заметка зашифрована/);

	mounted.i18n.setLanguage("zh");
	mounted.panel.refresh();
	assert.match(mounted.panel.root.textContent ?? "", /此笔记已加密/);

	await cleanup(mounted);
});

test("a conflicted save offers recovery and keeps the draft", async () => {
	const h = harness();
	const seed = await open(h);
	await seed.completeSetup("pw", "", "saved text");
	await seed.lock("manual");
	seed.dispose();

	const session = await open(h);
	const mounted = await mount(h, session);
	submitForm(mounted.panel.root, "pw");
	await pause(150);
	assert.equal(session.state, "unlocked");

	clickLabel(mounted.panel.root, "Edit");
	const textarea = mounted.panel.root.querySelector<HTMLTextAreaElement>(
		"textarea.cryptmark-editor",
	);
	assert.ok(textarea);
	textarea.value = "my draft";
	textarea.dispatchEvent(new Event("input", { bubbles: true }));

	// Another valid version of the note appears on disk while editing.
	const other = harness();
	const writer = await open(other);
	await writer.completeSetup("pw", "", "external text");
	const external = other.vault.files.get(writer.path) ?? "";
	writer.dispose();
	h.vault.files.set(h.file.path, external);

	clickLabel(mounted.panel.root, "Save");
	await pause(150);
	assert.ok(
		mounted.panel.root.querySelector(".cryptmark-error"),
		"save conflict is shown",
	);
	assert.match(mounted.panel.root.textContent ?? "", /Copy draft/);
	assert.match(mounted.panel.root.textContent ?? "", /Reload from disk/);

	clickText(mounted.panel.root, "Reload from disk");
	await pause(150);
	assert.equal(session.state, "locked");
	assert.equal(session.pendingDraft, "my draft");
	assert.match(mounted.panel.root.textContent ?? "", /unsaved draft/i);

	submitForm(mounted.panel.root, "pw");
	await pause(150);
	assert.equal(session.state, "unlocked");
	assert.equal(session.dirtyText, "my draft");
	assert.match(mounted.panel.root.textContent ?? "", /Restore draft/);

	clickText(mounted.panel.root, "Restore draft");
	const restored = mounted.panel.root.querySelector<HTMLTextAreaElement>(
		"textarea.cryptmark-editor",
	);
	assert.ok(restored, "draft is restored into the editor");
	assert.equal(restored.value, "my draft");

	await cleanup(mounted);
});
