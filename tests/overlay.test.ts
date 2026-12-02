import test from "node:test";
import assert from "node:assert/strict";
import type { MarkdownView } from "obsidian";

import { installDom, pause } from "./helpers/dom.ts";
import { harness, readPlaintext } from "./helpers/fake-note.ts";
import { I18n } from "../src/i18n/index.ts";

installDom();
const { EncryptOverlay } = await import("../src/obsidian/encrypt-overlay.ts");

test("encrypting the current note replaces it in place and reports the password", async () => {
	const h = harness("# Plain note\n\nBody\n");
	const container = document.createElement("div");
	document.body.appendChild(container);
	const view = { containerEl: container } as unknown as MarkdownView;
	const encrypted: Array<{ path: string; password: string }> = [];
	const notices: string[] = [];

	EncryptOverlay.open(
		{
			app: h.app,
			settings: h.settings,
			i18n: new I18n("en"),
			notify: (message) => notices.push(message),
			onEncrypted: (file, password) => {
				encrypted.push({ path: file.path, password });
			},
		},
		view,
		h.file,
		"# Plain note\n\nBody\n",
		"# Plain note\n\nBody\n",
	);

	const overlay = container.querySelector<HTMLElement>(".cryptmark-overlay");
	assert.ok(overlay, "overlay is mounted inside the note pane");

	const inputs = overlay.querySelectorAll<HTMLInputElement>(
		"input[type=password]",
	);
	assert.equal(inputs.length, 2);
	const password = inputs[0];
	const confirmation = inputs[1];
	assert.ok(password && confirmation);
	password.value = "overlay password";
	password.dispatchEvent(new Event("input", { bubbles: true }));
	confirmation.value = "overlay password";
	confirmation.dispatchEvent(new Event("input", { bubbles: true }));

	const form = overlay.querySelector("form");
	assert.ok(form);
	form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
	await pause(250);

	assert.equal(encrypted.length, 1);
	assert.equal(encrypted[0]?.password, "overlay password");
	assert.equal(await readPlaintext(h, "overlay password"), "# Plain note\n\nBody\n");
	assert.equal(container.querySelector(".cryptmark-overlay"), null);
	assert.ok(notices.length > 0);
	container.remove();
});

test("the overlay refuses to overwrite a note changed meanwhile", async () => {
	const h = harness("# Plain note\n");
	const container = document.createElement("div");
	document.body.appendChild(container);
	const view = { containerEl: container } as unknown as MarkdownView;
	const encrypted: string[] = [];

	EncryptOverlay.open(
		{
			app: h.app,
			settings: h.settings,
			i18n: new I18n("en"),
			notify: () => undefined,
			onEncrypted: (file) => encrypted.push(file.path),
		},
		view,
		h.file,
		"# Plain note\n",
		"# Plain note\n",
	);

	// Another device / git writes the file while the overlay is open.
	h.vault.files.set(h.file.path, "# Changed externally\n");

	const overlay = container.querySelector<HTMLElement>(".cryptmark-overlay");
	assert.ok(overlay);
	const inputs = overlay.querySelectorAll<HTMLInputElement>(
		"input[type=password]",
	);
	const password = inputs[0];
	const confirmation = inputs[1];
	assert.ok(password && confirmation);
	password.value = "some password";
	password.dispatchEvent(new Event("input", { bubbles: true }));
	confirmation.value = "some password";
	confirmation.dispatchEvent(new Event("input", { bubbles: true }));
	overlay
		.querySelector("form")
		?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
	await pause(200);

	assert.equal(encrypted.length, 0);
	assert.equal(h.vault.files.get(h.file.path), "# Changed externally\n");
	assert.ok(overlay.querySelector(".cryptmark-error"), "shows the error inline");
	container.remove();
});
