/**
 * Inline "encrypt the current note" overlay.
 *
 * It is deliberately not a Modal: it is mounted over the note's own leaf, so
 * the password field appears in the same window as the note, matching the way
 * unlocking works. The original text is never written to disk unencrypted and
 * the write is a compare-and-swap.
 */

import type { App, MarkdownView, TFile } from "obsidian";
import type { I18n } from "../i18n/index.ts";
import type { CryptMarkSettings } from "../settings.ts";
import { createNote } from "../core/crypto.ts";
import {
	normalizePlaintext,
	parseDocument,
	serializeEncrypted,
} from "../core/format.ts";
import { messageForError } from "./error-text.ts";
import { normalizeHint } from "./session.ts";
import { replaceNoteContent } from "./write.ts";
import { MIN_PASSWORD_LENGTH } from "./panel.ts";
import {
	button,
	clear,
	createEl,
	div,
	errorBox,
	icon,
	passwordField,
} from "./dom.ts";

export interface OverlayHost {
	app: App;
	settings: CryptMarkSettings;
	i18n: I18n;
	notify(message: string): void;
	onEncrypted(file: TFile, password: string): void;
}

export class EncryptOverlay {
	private readonly host: OverlayHost;
	private readonly view: MarkdownView;
	private readonly file: TFile;
	private readonly plaintext: string;
	private readonly expectedRaw: string;

	private readonly root: HTMLDivElement;
	private password = "";
	private confirm = "";
	private hint = "";
	private busy = false;
	private error: string | null = null;
	private closed = false;

	private constructor(
		host: OverlayHost,
		view: MarkdownView,
		file: TFile,
		plaintext: string,
		expectedRaw: string,
	) {
		this.host = host;
		this.view = view;
		this.file = file;
		this.plaintext = plaintext;
		this.expectedRaw = expectedRaw;

		this.root = div(view.containerEl, "cryptmark-overlay");
		view.containerEl.classList.add("cryptmark-overlay-host");
		this.root.setAttribute("role", "dialog");
		this.root.setAttribute("aria-modal", "true");
		this.root.setAttribute(
			"aria-label",
			host.i18n.t("overlay.title"),
		);
		this.root.addEventListener("keydown", (event) => {
			if (event.key === "Escape") {
				event.preventDefault();
				this.close();
			}
		});
		this.root.addEventListener("pointerdown", (event) => {
			if (event.target === this.root) this.close();
		});
		this.render();
	}

	static open(
		host: OverlayHost,
		view: MarkdownView,
		file: TFile,
		plaintext: string,
		expectedRaw: string,
	): EncryptOverlay {
		return new EncryptOverlay(host, view, file, plaintext, expectedRaw);
	}

	private render(): void {
		const i18n = this.host.i18n;
		clear(this.root);

		const card = div(this.root, "cryptmark-overlay-card");
		card.setAttribute("role", "document");

		const heading = div(card, "cryptmark-heading");
		const iconWrap = div(heading, "cryptmark-heading-icon");
		icon(iconWrap, "lock");
		const headingText = div(heading, "cryptmark-heading-text");
		headingText.appendChild(
			createEl("h3", { text: i18n.t("overlay.title") }),
		);
		headingText.appendChild(
			createEl("p", {
				cls: "cryptmark-description",
				text: i18n.t("overlay.description"),
			}),
		);

		const form = createEl("form", { cls: "cryptmark-form" });
		card.appendChild(form);

		const password = passwordField(form, {
			label: i18n.t("setup.password"),
			placeholder: i18n.t("setup.passwordPlaceholder"),
			autocomplete: "new-password",
			showLabel: i18n.t("panel.showPassword"),
			hideLabel: i18n.t("panel.hidePassword"),
			value: this.password,
			onInput: (value) => {
				this.password = value;
			},
		});

		let confirmInput: HTMLInputElement | null = null;
		if (this.host.settings.confirmPassword) {
			const confirmField = passwordField(form, {
				label: i18n.t("setup.confirm"),
				placeholder: i18n.t("setup.confirmPlaceholder"),
				autocomplete: "new-password",
				showLabel: i18n.t("panel.showPassword"),
				hideLabel: i18n.t("panel.hidePassword"),
				value: this.confirm,
				onInput: (value) => {
					this.confirm = value;
				},
			});
			confirmInput = confirmField.input;
		}

		const hintWrap = div(form, "cryptmark-field");
		hintWrap.appendChild(
			createEl("label", {
				cls: "cryptmark-label",
				text: i18n.t("setup.hint"),
			}),
		);
		const hintInput = createEl("input", {
			cls: "cryptmark-input",
			attr: {
				type: "text",
				placeholder: i18n.t("setup.hintPlaceholder"),
				maxlength: "200",
			},
		});
		hintInput.value = this.hint;
		hintInput.addEventListener("input", () => {
			this.hint = hintInput.value;
		});
		hintWrap.appendChild(hintInput);

		if (this.error) errorBox(form, this.error);

		const actions = div(form, "cryptmark-actions");
		const submit = button(actions, {
			text: i18n.t("setup.submitEncrypt"),
			icon: "lock",
			cta: true,
			type: "submit",
		});
		submit.disabled = this.busy;
		password.input.disabled = this.busy;
		if (confirmInput) confirmInput.disabled = this.busy;
		hintInput.disabled = this.busy;

		button(actions, {
			text: i18n.t("common.cancel"),
			onClick: () => this.close(),
		});

		form.addEventListener("submit", (event) => {
			event.preventDefault();
			void this.submit();
		});

		requestAnimationFrame(() => password.input.focus());
	}

	private async submit(): Promise<void> {
		if (this.busy) return;
		const i18n = this.host.i18n;
		if (this.password.length < MIN_PASSWORD_LENGTH) {
			this.error = i18n.t("setup.tooShort", {
				count: MIN_PASSWORD_LENGTH,
			});
			this.render();
			return;
		}
		if (
			this.host.settings.confirmPassword &&
			this.password !== this.confirm
		) {
			this.error = i18n.t("setup.mismatch");
			this.render();
			return;
		}

		this.busy = true;
		this.error = null;
		this.render();
		try {
			const created = await createNote(
				this.password,
				normalizePlaintext(this.plaintext),
				{ iterations: this.host.settings.kdfIterations },
			);
			const raw = serializeEncrypted({
				...created.payload,
				hint: normalizeHint(this.hint),
				createdAt: new Date().toISOString(),
			});
			// Refuse to write something the reader would reject (for example
			// a note that base64-inflates past the size limit).
			const parsed = parseDocument(raw);
			if (parsed.kind !== "encrypted") {
				throw new Error("Failed to build the encrypted note");
			}
			await replaceNoteContent(
				this.host.app,
				this.file,
				this.expectedRaw,
				raw,
			);
			const password = this.password;
			this.close();
			this.host.notify(i18n.t("notices.encrypted"));
			this.host.onEncrypted(this.file, password);
		} catch (error) {
			this.error = messageForError(i18n, error);
			this.busy = false;
			this.render();
		}
	}

	private close(): void {
		if (this.closed) return;
		this.closed = true;
		this.root.remove();
		this.view.containerEl.classList.remove("cryptmark-overlay-host");
	}
}
