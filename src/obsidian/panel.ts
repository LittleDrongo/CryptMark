/**
 * The inline note panel.
 *
 * This is the whole user interface of an encrypted note: the locked state with
 * its password field, the setup form for a new note, the decrypted Markdown
 * with its toolbar, and the inline editor. Nothing here is a modal; the panel
 * lives inside the note's own leaf and is destroyed when Obsidian unloads it.
 */

import {
	Component,
	MarkdownRenderer,
	Menu,
	type App,
	type TFile,
} from "obsidian";
import type { I18n } from "../i18n/index.ts";
import { strengthLabelKey } from "../i18n/index.ts";
import type { CryptMarkSettings } from "../settings.ts";
import { estimatePasswordStrength } from "../core/crypto.ts";
import { describeDocument } from "../core/format.ts";
import { diagnosticsFor, messageForError } from "./error-text.ts";
import {
	normalizeHint,
	type NoteSession,
	type SessionView,
} from "./session.ts";
import {
	button,
	checkboxRow,
	clear,
	copyToClipboard,
	createEl,
	div,
	errorBox,
	formatRemaining,
	icon,
	passwordField,
	span,
	spinner,
	statusText,
} from "./dom.ts";

export const MIN_PASSWORD_LENGTH = 4;

export interface PanelHost {
	app: App;
	settings: CryptMarkSettings;
	i18n: I18n;
	notify(message: string): void;
	openSource(file: TFile): void;
	revealFile(file: TFile): void;
	rerenderNote(path: string): void;
}

interface PasswordFieldRef {
	input: HTMLInputElement;
}

export class NotePanel implements SessionView {
	readonly root: HTMLDivElement;

	private readonly host: PanelHost;
	private readonly session: NoteSession;

	private mode: "preview" | "edit" = "preview";
	private sub: "none" | "change" | "remove" = "none";
	private busy = false;
	private destroyed = false;
	private firstRender = true;

	private unlockPassword = "";
	private unlockRemember: boolean;
	private unlockError: string | null = null;

	private setupPassword = "";
	private setupConfirm = "";
	private setupHint = "";

	private changePassword = "";
	private changeConfirm = "";
	private changeHint = "";

	private editDraft: string | null = null;
	private confirmDiscard = false;
	private localError: string | null = null;
	private focusUnlockAfterRender = false;
	private focusEditorAfterRender = false;
	private autosaveTimer: ReturnType<typeof setTimeout> | null = null;
	private autosaveBlocked = false;

	private unlockField: PasswordFieldRef | null = null;
	private countdownEl: HTMLSpanElement | null = null;
	private countdownTextEl: HTMLSpanElement | null = null;
	private countdownTimer: ReturnType<typeof setInterval> | null = null;
	private renderComponent: Component | null = null;

	constructor(parent: HTMLElement, host: PanelHost, session: NoteSession) {
		this.host = host;
		this.session = session;
		this.unlockRemember = host.settings.rememberPasswords;

		this.root = div(parent, "cryptmark-panel");
		this.root.setAttribute("role", "region");
		this.root.setAttribute(
			"aria-label",
			host.i18n.t("panel.title"),
		);

		const activity = (): void => session.touch();
		for (const type of [
			"pointerdown",
			"keydown",
			"wheel",
			"input",
		] as const) {
			this.root.addEventListener(type, activity, { passive: true });
		}

		this.countdownTimer = setInterval(() => this.updateCountdown(), 1000);
		session.attach(this);

		this.render();
	}

	// ---------------------------------------------------------------- render

	render(): void {
		if (this.destroyed) return;
		this.countdownEl = null;
		this.countdownTextEl = null;
		this.unlockField = null;
		this.renderComponent?.unload();
		this.renderComponent = null;

		if (this.session.state !== "unlocked" && this.mode === "edit") {
			this.session.endEdit(this);
			this.mode = "preview";
			this.editDraft = null;
			this.confirmDiscard = false;
		}

		clear(this.root);
		this.root.dataset.state = this.session.state;
		this.root.dataset.mode = this.mode;

		switch (this.session.state) {
			case "loading":
				this.renderLoading();
				break;
			case "error":
				this.renderError();
				break;
			case "setup":
				this.renderSetup();
				break;
			case "removed":
				this.renderRemoved();
				break;
			case "locked":
				this.renderLocked();
				break;
			case "unlocked":
				this.renderUnlocked();
				break;
		}

		this.restoreFocus();
	}

	private restoreFocus(): void {
		if (this.focusUnlockAfterRender && this.unlockField) {
			this.focusUnlockAfterRender = false;
			this.unlockField.input.focus();
			const length = this.unlockField.input.value.length;
			try {
				this.unlockField.input.setSelectionRange(length, length);
			} catch {
				// ignore
			}
			return;
		}
		if (this.focusEditorAfterRender) {
			this.focusEditorAfterRender = false;
			const table = this.root.querySelector<HTMLTextAreaElement>(
				"textarea.cryptmark-editor",
			);
			if (table) {
				table.focus();
				table.setSelectionRange(table.value.length, table.value.length);
			}
			return;
		}
		if (this.firstRender) {
			this.firstRender = false;
			if (!this.root.closest(".workspace-leaf.mod-active")) return;
			const active = document.activeElement;
			const isTyping =
				active instanceof HTMLInputElement ||
				active instanceof HTMLTextAreaElement;
			if (isTyping) return;
			if (this.session.state === "locked") {
				this.unlockField?.input.focus();
			}
		}
	}

	private renderHeading(
		parent: Element,
		iconName: string,
		title: string,
		description?: string,
	): void {
		const heading = div(parent, "cryptmark-heading");
		const iconWrap = div(heading, "cryptmark-heading-icon");
		icon(iconWrap, iconName);
		const text = div(heading, "cryptmark-heading-text");
		const titleEl = createEl("h4", { text: title });
		text.appendChild(titleEl);
		if (description) {
			const desc = createEl("p", {
				cls: "cryptmark-description",
				text: description,
			});
			text.appendChild(desc);
		}
	}

	private renderLoading(): void {
		const card = div(this.root, "cryptmark-card");
		spinner(card, this.host.i18n.t("panel.loading"));
	}

	private renderRemoved(): void {
		const card = div(this.root, "cryptmark-card");
		this.renderHeading(
			card,
			"file-text",
			this.host.i18n.t("remove.success"),
		);
	}

	private renderError(): void {
		const i18n = this.host.i18n;
		const card = div(this.root, "cryptmark-card cryptmark-card-error");
		this.renderHeading(
			card,
			"alert-triangle",
			i18n.t("errors.title"),
			messageForError(i18n, this.session.error),
		);

		const details = createEl("details", { cls: "cryptmark-details" });
		const summary = createEl("summary", {
			text: i18n.t("errors.details"),
		});
		details.appendChild(summary);
		const extra: Record<string, string> = {
			state: this.session.state,
		};
		if (this.session.document) {
			extra["format"] = describeDocument(this.session.document);
		}
		const pre = createEl("pre", {
			cls: "cryptmark-diagnostics",
			text: diagnosticsFor(this.session.path, this.session.error, extra),
		});
		details.appendChild(pre);
		card.appendChild(details);

		const actions = div(card, "cryptmark-actions");
		button(actions, {
			text: i18n.t("common.retry"),
			icon: "refresh-cw",
			onClick: () => {
				void this.session.reload();
			},
		});
		button(actions, {
			text: i18n.t("errors.openSource"),
			icon: "file-text",
			onClick: () => this.host.openSource(this.session.file),
		});
		button(actions, {
			icon: "copy",
			title: i18n.t("errors.copyDiagnostics"),
			onClick: () => {
				void copyToClipboard(pre.textContent ?? "").then((ok) => {
					this.host.notify(
						ok
							? i18n.t("errors.diagnosticsCopied")
							: i18n.t("notices.copyFailed"),
					);
				});
			},
		});
	}

	private renderLocked(): void {
		const i18n = this.host.i18n;
		const card = div(this.root, "cryptmark-card cryptmark-card-locked");

		this.renderHeading(
			card,
			"lock",
			i18n.t("panel.lockedTitle"),
			i18n.t("panel.lockedDescription"),
		);

		this.renderDraftNotice(card);

		const form = createEl("form", { cls: "cryptmark-form" });
		card.appendChild(form);

		const field = passwordField(form, {
			label: i18n.t("panel.passwordLabel"),
			placeholder: i18n.t("panel.passwordPlaceholder"),
			autocomplete: "current-password",
			showLabel: i18n.t("panel.showPassword"),
			hideLabel: i18n.t("panel.hidePassword"),
			value: this.unlockPassword,
			onInput: (value) => {
				this.unlockPassword = value;
				this.unlockError = null;
			},
		});
		this.unlockField = field;
		field.input.dataset.cryptmarkField = "unlock";

		if (this.session.hint) {
			const hint = div(card, "cryptmark-hint");
			icon(hint, "lightbulb");
			span(
				hint,
				"cryptmark-hint-text",
				i18n.t("panel.hint", { hint: this.session.hint }),
			);
		}

		const remember = checkboxRow(
			form,
			i18n.t("panel.remember"),
			this.unlockRemember,
		);
		remember.addEventListener("change", () => {
			this.unlockRemember = remember.checked;
		});

		if (this.unlockError) {
			errorBox(form, this.unlockError);
		}

		const actions = div(form, "cryptmark-actions");
		const unlockButton = button(actions, {
			text: this.busy ? i18n.t("panel.unlocking") : i18n.t("panel.unlock"),
			icon: "unlock",
			cta: true,
			type: "submit",
		});
		unlockButton.disabled = this.busy;
		field.input.disabled = this.busy;
		remember.disabled = this.busy;

		const cachedPassword = this.session.host.getCachedPassword(
			this.session.path,
		);
		if (cachedPassword !== null) {
			button(actions, {
				text: i18n.t("panel.unlockSaved"),
				icon: "key",
				onClick: () => {
					if (this.busy) return;
					void this.unlockWith(cachedPassword);
				},
			});
		}

		form.addEventListener("submit", (event) => {
			event.preventDefault();
			void this.submitUnlock();
		});
	}

	private renderDraftNotice(parent: Element): void {
		const draft = this.session.pendingDraft ?? this.session.dirtyText;
		if (draft === null) return;
		const i18n = this.host.i18n;
		const box = div(parent, "cryptmark-warning cryptmark-draft");
		icon(box, "alert-triangle");
		const text = span(box, "cryptmark-warning-text");
		if (this.session.pendingDraft !== null) {
			const reason =
				this.session.saveError !== null
					? messageForError(i18n, this.session.saveError)
					: i18n.t("panel.unsaved");
			text.textContent = i18n.t("panel.draftPending", { message: reason });
		} else {
			text.textContent = i18n.t("panel.draftAvailable");
		}

		const actions = div(parent, "cryptmark-actions");
		button(actions, {
			text: i18n.t("panel.copyDraft"),
			icon: "copy",
			onClick: () => {
				void copyToClipboard(draft).then((ok) => {
					this.host.notify(
						ok
							? i18n.t("common.copied")
							: i18n.t("notices.copyFailed"),
					);
				});
			},
		});
		if (this.session.state === "unlocked") {
			if (!this.session.isEditedByOther(this)) {
				button(actions, {
					text: i18n.t("panel.restoreDraft"),
					icon: "pencil",
					cta: true,
					onClick: () => this.enterEdit(),
				});
			}
		}
		if (!this.session.isEditedByOther(this)) {
			button(actions, {
				text: i18n.t("panel.discardDraft"),
				icon: "trash",
				onClick: () => {
					this.session.discardPendingDraft();
				},
			});
		}
	}

	private async submitUnlock(): Promise<void> {
		if (this.busy) return;
		const i18n = this.host.i18n;
		const password = this.unlockPassword;
		if (password.length === 0) {
			this.unlockError = i18n.t("setup.emptyPassword");
			this.render();
			return;
		}
		await this.unlockWith(password);
	}

	private async unlockWith(password: string): Promise<void> {
		if (this.busy) return;
		const i18n = this.host.i18n;
		this.busy = true;
		this.localError = null;
		this.render();

		const outcome = await this.session.unlock(
			password,
			this.unlockRemember,
		);
		this.busy = false;

		if (outcome.status === "ok") {
			this.unlockPassword = "";
			this.unlockError = null;
			this.mode = "preview";
			this.editDraft = null;
		} else if (outcome.status === "wrong-password") {
			this.unlockPassword = "";
			this.unlockError = i18n.t("errors.wrongPassword");
			this.session.host.forgetPassword(this.session.path);
			this.focusUnlockAfterRender = true;
		} else if (outcome.status === "corrupt") {
			this.unlockPassword = "";
			this.unlockError = i18n.t("errors.corruptPayload");
			this.focusUnlockAfterRender = true;
		} else {
			this.unlockError = messageForError(i18n, outcome.error);
			this.focusUnlockAfterRender = true;
		}
		this.render();
	}

	private renderSetup(): void {
		const i18n = this.host.i18n;
		const card = div(this.root, "cryptmark-card cryptmark-card-setup");
		const fromCreate = this.session.document?.kind === "uninitialized";

		this.renderHeading(
			card,
			"key",
			i18n.t("setup.title"),
			i18n.t(
				fromCreate ? "setup.createDescription" : "setup.encryptDescription",
			),
		);

		const form = createEl("form", { cls: "cryptmark-form" });
		card.appendChild(form);

		const password = passwordField(form, {
			label: i18n.t("setup.password"),
			placeholder: i18n.t("setup.passwordPlaceholder"),
			autocomplete: "new-password",
			showLabel: i18n.t("panel.showPassword"),
			hideLabel: i18n.t("panel.hidePassword"),
			value: this.setupPassword,
			onInput: (value) => {
				this.setupPassword = value;
				updateStrength();
			},
		});

		const strength = div(form, "cryptmark-strength");
		const strengthBars = div(strength, "cryptmark-strength-bars");
		const bars: HTMLSpanElement[] = [];
		for (let i = 0; i < 4; i++) {
			bars.push(span(strengthBars, "cryptmark-strength-bar"));
		}
		const strengthLabel = span(strength, "cryptmark-strength-label");
		const updateStrength = (): void => {
			const score = estimatePasswordStrength(this.setupPassword);
			strengthBars.dataset.score = String(score);
			for (let i = 0; i < bars.length; i++) {
				bars[i]?.classList.toggle("is-on", i < score);
			}
			if (score === 0) {
				strengthLabel.textContent = "";
			} else {
				const clamped = Math.min(4, Math.max(1, score)) as 1 | 2 | 3 | 4;
				strengthLabel.textContent = i18n.t("setup.estimate", {
					label: i18n.t(strengthLabelKey(clamped)),
				});
			}
		};
		updateStrength();

		let confirmInput: HTMLInputElement | null = null;
		if (this.host.settings.confirmPassword) {
			const confirmField = passwordField(form, {
				label: i18n.t("setup.confirm"),
				placeholder: i18n.t("setup.confirmPlaceholder"),
				autocomplete: "new-password",
				showLabel: i18n.t("panel.showPassword"),
				hideLabel: i18n.t("panel.hidePassword"),
				value: this.setupConfirm,
				onInput: (value) => {
					this.setupConfirm = value;
				},
			});
			confirmInput = confirmField.input;
		}

		const hintWrap = div(form, "cryptmark-field");
		const hintLabel = createEl("label", {
			cls: "cryptmark-label",
			text: i18n.t("setup.hint"),
		});
		hintWrap.appendChild(hintLabel);
		const hintInput = createEl("input", {
			cls: "cryptmark-input",
			attr: {
				type: "text",
				placeholder: i18n.t("setup.hintPlaceholder"),
				maxlength: "200",
			},
		});
		hintInput.value = this.setupHint;
		hintInput.addEventListener("input", () => {
			this.setupHint = hintInput.value;
		});
		hintWrap.appendChild(hintInput);
		span(
			hintWrap,
			"cryptmark-field-note",
			i18n.t("setup.hintDescription"),
		);

		if (this.localError) {
			errorBox(form, this.localError);
		}

		const warning = div(form, "cryptmark-warning");
		icon(warning, "shield");
		span(warning, "cryptmark-warning-text", i18n.t("setup.warning"));

		const actions = div(form, "cryptmark-actions");
		const submit = button(actions, {
			text: i18n.t("setup.submitCreate"),
			icon: "lock",
			cta: true,
			type: "submit",
		});
		submit.disabled = this.busy;
		password.input.disabled = this.busy;
		if (confirmInput) confirmInput.disabled = this.busy;
		hintInput.disabled = this.busy;

		form.addEventListener("submit", (event) => {
			event.preventDefault();
			void this.submitSetup();
		});
	}

	private async submitSetup(): Promise<void> {
		if (this.busy) return;
		const i18n = this.host.i18n;
		if (this.setupPassword.length < MIN_PASSWORD_LENGTH) {
			this.localError = i18n.t("setup.tooShort", {
				count: MIN_PASSWORD_LENGTH,
			});
			this.render();
			return;
		}
		if (
			this.host.settings.confirmPassword &&
			this.setupPassword !== this.setupConfirm
		) {
			this.localError = i18n.t("setup.mismatch");
			this.render();
			return;
		}

		this.busy = true;
		this.localError = null;
		this.render();
		try {
			await this.session.completeSetup(
				this.setupPassword,
				this.setupHint,
				"",
			);
			this.mode = "edit";
			this.editDraft = "";
			this.setupPassword = "";
			this.setupConfirm = "";
			this.setupHint = "";
			this.focusEditorAfterRender = true;
		} catch (error) {
			this.localError = messageForError(i18n, error);
			this.session.setDirty(null);
		} finally {
			this.busy = false;
			this.render();
		}
	}

	private renderChangePassword(): void {
		const i18n = this.host.i18n;
		const card = div(this.root, "cryptmark-card cryptmark-card-sub");
		this.renderHeading(
			card,
			"key",
			i18n.t("change.title"),
			i18n.t("change.description"),
		);

		const form = createEl("form", { cls: "cryptmark-form" });
		card.appendChild(form);

		const password = passwordField(form, {
			label: i18n.t("change.newPassword"),
			placeholder: i18n.t("setup.passwordPlaceholder"),
			autocomplete: "new-password",
			showLabel: i18n.t("panel.showPassword"),
			hideLabel: i18n.t("panel.hidePassword"),
			value: this.changePassword,
			onInput: (value) => {
				this.changePassword = value;
			},
		});

		let confirmInput: HTMLInputElement | null = null;
		if (this.host.settings.confirmPassword) {
			const confirmField = passwordField(form, {
				label: i18n.t("change.confirm"),
				placeholder: i18n.t("setup.confirmPlaceholder"),
				autocomplete: "new-password",
				showLabel: i18n.t("panel.showPassword"),
				hideLabel: i18n.t("panel.hidePassword"),
				value: this.changeConfirm,
				onInput: (value) => {
					this.changeConfirm = value;
				},
			});
			confirmInput = confirmField.input;
		}

		const hintWrap = div(form, "cryptmark-field");
		const hintLabel = createEl("label", {
			cls: "cryptmark-label",
			text: i18n.t("change.hint"),
		});
		hintWrap.appendChild(hintLabel);
		const hintInput = createEl("input", {
			cls: "cryptmark-input",
			attr: { type: "text", maxlength: "200" },
		});
		hintInput.value = this.changeHint || (this.session.hint ?? "");
		hintInput.addEventListener("input", () => {
			this.changeHint = hintInput.value;
		});
		hintWrap.appendChild(hintInput);

		if (this.localError) {
			errorBox(form, this.localError);
		}

		const actions = div(form, "cryptmark-actions");
		const submit = button(actions, {
			text: i18n.t("change.submit"),
			icon: "check",
			cta: true,
			type: "submit",
		});
		submit.disabled = this.busy;
		password.input.disabled = this.busy;
		if (confirmInput) confirmInput.disabled = this.busy;
		hintInput.disabled = this.busy;

		button(actions, {
			text: i18n.t("common.cancel"),
			onClick: () => this.closeSub(),
		});

		form.addEventListener("submit", (event) => {
			event.preventDefault();
			void this.submitChangePassword();
		});
	}

	private async submitChangePassword(): Promise<void> {
		if (this.busy) return;
		const i18n = this.host.i18n;
		if (this.changePassword.length < MIN_PASSWORD_LENGTH) {
			this.localError = i18n.t("setup.tooShort", {
				count: MIN_PASSWORD_LENGTH,
			});
			this.render();
			return;
		}
		if (
			this.host.settings.confirmPassword &&
			this.changePassword !== this.changeConfirm
		) {
			this.localError = i18n.t("setup.mismatch");
			this.render();
			return;
		}

		this.busy = true;
		this.localError = null;
		this.render();
		try {
			const hint =
				this.changeHint !== ""
					? this.changeHint
					: (this.session.hint ?? "");
			await this.session.changePassword(this.changePassword, hint);
			this.changePassword = "";
			this.changeConfirm = "";
			this.changeHint = "";
			this.sub = "none";
			this.host.notify(i18n.t("change.success"));
		} catch (error) {
			this.localError = messageForError(i18n, error);
		} finally {
			this.busy = false;
			this.render();
		}
	}

	private renderRemoveEncryption(): void {
		const i18n = this.host.i18n;
		const card = div(this.root, "cryptmark-card cryptmark-card-sub");
		this.renderHeading(
			card,
			"alert-triangle",
			i18n.t("remove.title"),
			i18n.t("remove.description"),
		);
		if (this.localError) errorBox(card, this.localError);

		const actions = div(card, "cryptmark-actions");
		const submit = button(actions, {
			text: i18n.t("remove.confirm"),
			cls: "mod-warning",
			cta: true,
		});
		submit.disabled = this.busy;
		submit.addEventListener("click", () => {
			void this.submitRemoveEncryption();
		});
		button(actions, {
			text: i18n.t("common.cancel"),
			onClick: () => this.closeSub(),
		});
	}

	private async submitRemoveEncryption(): Promise<void> {
		if (this.busy) return;
		const i18n = this.host.i18n;
		this.busy = true;
		this.localError = null;
		this.render();
		try {
			await this.session.removeEncryption();
			this.host.notify(i18n.t("remove.success"));
		} catch (error) {
			this.localError = messageForError(i18n, error);
			this.busy = false;
			this.render();
		}
	}

	private closeSub(): void {
		this.sub = "none";
		this.localError = null;
		this.changePassword = "";
		this.changeConfirm = "";
		this.changeHint = "";
		this.render();
	}

	private renderUnlocked(): void {
		if (this.sub === "change") {
			this.renderChangePassword();
			return;
		}
		if (this.sub === "remove") {
			this.renderRemoveEncryption();
			return;
		}
		if (this.mode === "edit") {
			this.renderEditor();
			return;
		}
		this.renderPreview();
	}

	private renderToolbar(parent: Element): void {
		const i18n = this.host.i18n;
		const toolbar = div(parent, "cryptmark-toolbar");

		const info = div(toolbar, "cryptmark-toolbar-info");
		const badge = span(info, "cryptmark-badge");
		icon(badge, "unlock");
		span(badge, "cryptmark-badge-text", i18n.t("panel.unlocked"));

		this.countdownEl = span(info, "cryptmark-countdown");
		icon(this.countdownEl, "timer");
		this.countdownTextEl = span(this.countdownEl, "cryptmark-countdown-text");
		this.updateCountdown();

		const actions = div(toolbar, "cryptmark-toolbar-actions");
		button(actions, {
			icon: "pencil",
			title: i18n.t("common.edit"),
			onClick: () => this.enterEdit(),
		});
		button(actions, {
			icon: "lock",
			title: i18n.t("panel.lockNow"),
			onClick: () => {
				void this.session.lock("manual");
			},
		});
		button(actions, {
			icon: "more-horizontal",
			title: i18n.t("panel.menu"),
			onClick: (event) => this.showMenu(event),
		});
	}

	private showMenu(event: MouseEvent): void {
		const i18n = this.host.i18n;
		const menu = new Menu();
		menu.addItem((item) =>
			item
				.setTitle(i18n.t("panel.copyText"))
				.setIcon("copy")
				.onClick(() => {
					void this.copyPlaintext();
				}),
		);
		menu.addItem((item) =>
			item
				.setTitle(i18n.t("panel.changePassword"))
				.setIcon("key")
				.onClick(() => {
					this.sub = "change";
					this.localError = null;
					this.render();
				}),
		);
		menu.addSeparator();
		menu.addItem((item) =>
			item
				.setTitle(i18n.t("panel.openSource"))
				.setIcon("file-text")
				.onClick(() => this.host.openSource(this.session.file)),
		);
		menu.addItem((item) =>
			item
				.setTitle(i18n.t("panel.revealFile"))
				.setIcon("folder-open")
				.onClick(() => this.host.revealFile(this.session.file)),
		);
		menu.addSeparator();
		menu.addItem((item) =>
			item
				.setTitle(i18n.t("panel.removeEncryption"))
				.setIcon("unlock")
				.onClick(() => {
					this.sub = "remove";
					this.localError = null;
					this.render();
				}),
		);
		menu.showAtMouseEvent(event);
	}

	private renderPreview(): void {
		const i18n = this.host.i18n;
		this.renderToolbar(this.root);
		this.renderDraftNotice(this.root);

		if (this.session.saveError) {
			errorBox(
				this.root,
				messageForError(i18n, this.session.saveError),
			);
		}
		if (this.localError) {
			errorBox(this.root, this.localError);
		}

		const body = div(this.root, "cryptmark-body");
		const content = this.session.plaintext ?? "";
		if (content.trim() === "") {
			const empty = div(body, "cryptmark-empty");
			icon(empty, "file-text");
			span(empty, "cryptmark-empty-text", i18n.t("panel.empty"));
			button(empty, {
				text: i18n.t("common.edit"),
				icon: "pencil",
				cta: true,
				onClick: () => this.enterEdit(),
			});
			return;
		}

		const rendered = div(body, "cryptmark-content markdown-rendered");
		this.renderMarkdown(rendered, content);
	}

	private renderMarkdown(target: HTMLElement, markdown: string): void {
		this.renderComponent?.unload();
		const component = new Component();
		component.load();
		this.renderComponent = component;
		void MarkdownRenderer.render(
			this.host.app,
			markdown,
			target,
			this.session.path,
			component,
		).catch((error: unknown) => {
			console.error("CryptMark: markdown render failed", error);
		});
	}

	private renderEditor(): void {
		const i18n = this.host.i18n;
		const toolbar = div(this.root, "cryptmark-toolbar cryptmark-toolbar-editor");
		const info = div(toolbar, "cryptmark-toolbar-info");
		const badge = span(info, "cryptmark-badge cryptmark-badge-editing");
		icon(badge, "pencil");
		span(badge, "cryptmark-badge-text", i18n.t("panel.editing"));

		const dirty = this.session.dirtyText !== null;
		if (dirty) {
			statusText(info, i18n.t("panel.unsaved"), "is-dirty");
		}

		const actions = div(toolbar, "cryptmark-toolbar-actions");
		const save = button(actions, {
			icon: "save",
			title: i18n.t("common.save"),
			cta: true,
			onClick: () => {
				void this.saveDraft();
			},
		});
		save.disabled = this.busy;
		const cancel = button(actions, {
			text: i18n.t("common.cancel"),
			onClick: () => this.requestCancelEdit(),
		});
		cancel.disabled = this.busy;

		if (this.confirmDiscard) {
			const banner = div(this.root, "cryptmark-confirm");
			span(
				banner,
				"cryptmark-confirm-text",
				i18n.t("panel.discardPrompt"),
			);
			const row = div(banner, "cryptmark-actions");
			button(row, {
				text: i18n.t("panel.discardChanges"),
				cls: "mod-warning",
				onClick: () => this.discardDraft(),
			});
			button(row, {
				text: i18n.t("panel.keepEditing"),
				cta: true,
				onClick: () => {
					this.confirmDiscard = false;
					this.render();
				},
			});
		}

		if (this.localError) errorBox(this.root, this.localError);
		if (this.session.saveError) {
			errorBox(this.root, messageForError(i18n, this.session.saveError));
			const recovery = div(this.root, "cryptmark-actions");
			button(recovery, {
				text: i18n.t("panel.copyDraft"),
				icon: "copy",
				onClick: () => this.copyDraft(),
			});
			button(recovery, {
				text: i18n.t("panel.reloadFromDisk"),
				icon: "refresh-cw",
				onClick: () => {
					void this.reloadFromDisk();
				},
			});
		}

		const wrapper = div(this.root, "cryptmark-editor-wrapper");
		const textarea = createEl("textarea", {
			cls: "cryptmark-editor",
			attr: {
				spellcheck: "false",
				placeholder: i18n.t("panel.editorPlaceholder"),
			},
		});
		textarea.value = this.editDraft ?? this.session.plaintext ?? "";
		textarea.rows = 18;
		textarea.disabled = this.busy;
		textarea.addEventListener("input", () => {
			this.editDraft = textarea.value;
			const baseline = this.session.plaintext ?? "";
			this.session.setDirty(textarea.value === baseline ? null : textarea.value);
			this.autosaveBlocked = false;
			this.updateDirtyIndicator();
			this.scheduleAutosave();
		});
		textarea.addEventListener("keydown", (event) => {
			const meta = event.metaKey || event.ctrlKey;
			if (meta && event.key.toLowerCase() === "s") {
				event.preventDefault();
				void this.saveDraft();
			} else if (event.key === "Escape") {
				event.preventDefault();
				this.requestCancelEdit();
			} else if (event.key === "Tab") {
				event.preventDefault();
				const start = textarea.selectionStart;
				const end = textarea.selectionEnd;
				const value = textarea.value;
				textarea.value = `${value.slice(0, start)}  ${value.slice(end)}`;
				textarea.selectionStart = start + 2;
				textarea.selectionEnd = start + 2;
				this.editDraft = textarea.value;
				this.session.setDirty(
					textarea.value === (this.session.plaintext ?? "")
						? null
						: textarea.value,
				);
				this.updateDirtyIndicator();
				this.scheduleAutosave();
			}
		});
		wrapper.appendChild(textarea);

		const helper = div(this.root, "cryptmark-editor-help");
		span(
			helper,
			"",
			i18n.t("panel.editorHint"),
		);
	}

	private updateDirtyIndicator(): void {
		const dirtyEl = this.root.querySelector<HTMLElement>(
			".cryptmark-status-text.is-dirty",
		);
		const dirty = this.session.dirtyText !== null;
		if (dirtyEl) {
			dirtyEl.classList.toggle("is-hidden", !dirty);
		} else if (dirty) {
			const info = this.root.querySelector<HTMLElement>(
				".cryptmark-toolbar-info",
			);
			if (info) {
				statusText(info, this.host.i18n.t("panel.unsaved"), "is-dirty");
			}
		}
	}

	private enterEdit(): void {
		if (!this.session.beginEdit(this)) {
			this.host.notify(this.host.i18n.t("panel.otherPaneEditing"));
			return;
		}
		this.sub = "none";
		this.mode = "edit";
		this.confirmDiscard = false;
		const draft =
			this.session.dirtyText ?? this.session.plaintext ?? "";
		this.editDraft = draft;
		this.session.setDirty(
			draft === (this.session.plaintext ?? "") ? null : draft,
		);
		this.focusEditorAfterRender = true;
		this.render();
	}

	private copyDraft(): void {
		const i18n = this.host.i18n;
		const draft =
			this.editDraft ??
			this.session.dirtyText ??
			this.session.pendingDraft ??
			"";
		void copyToClipboard(draft).then((ok) => {
			this.host.notify(
				ok ? i18n.t("common.copied") : i18n.t("notices.copyFailed"),
			);
		});
	}

	private async reloadFromDisk(): Promise<void> {
		this.clearAutosave();
		this.session.endEdit(this);
		this.mode = "preview";
		this.editDraft = null;
		await this.session.reload();
	}

	private scheduleAutosave(): void {
		this.clearAutosave();
		this.autosaveTimer = setTimeout(() => {
			this.autosaveTimer = null;
			void this.autosave();
		}, 2000);
	}

	private clearAutosave(): void {
		if (this.autosaveTimer !== null) {
			clearTimeout(this.autosaveTimer);
			this.autosaveTimer = null;
		}
	}

	/**
	 * Obsidian notes save themselves; encrypted drafts should too. Autosave
	 * stays silent (no re-render) so the caret does not jump while typing.
	 */
	private async autosave(): Promise<void> {
		if (this.busy || this.destroyed || this.mode !== "edit") return;
		if (this.session.dirtyText === null) return;
		const draft = this.editDraft ?? this.session.dirtyText;
		try {
			await this.session.save(draft, { silent: true });
			if (this.editDraft !== null && this.editDraft !== draft) {
				this.session.setDirty(
					this.editDraft === (this.session.plaintext ?? "")
						? null
						: this.editDraft,
				);
			}
			this.updateDirtyIndicator();
		} catch (error) {
			if (this.autosaveBlocked) return;
			this.autosaveBlocked = true;
			this.session.saveError = error;
			this.host.notify(
				`${this.host.i18n.t("notices.saveFailed")} ${messageForError(
					this.host.i18n,
					error,
				)}`,
			);
		}
	}

	private requestCancelEdit(): void {
		this.clearAutosave();
		if (this.session.dirtyText !== null) {
			this.confirmDiscard = true;
			this.render();
			return;
		}
		this.discardDraft();
	}

	private discardDraft(): void {
		this.clearAutosave();
		this.editDraft = null;
		this.confirmDiscard = false;
		this.mode = "preview";
		this.localError = null;
		this.session.endEdit(this);
		this.session.discardPendingDraft();
	}

	private async saveDraft(): Promise<void> {
		if (this.busy) return;
		this.clearAutosave();
		const draft = this.editDraft ?? "";
		if (draft === (this.session.plaintext ?? "")) {
			this.discardDraft();
			return;
		}
		this.busy = true;
		this.localError = null;
		this.render();
		try {
			await this.session.save(draft);
			this.session.endEdit(this);
			this.mode = "preview";
			this.editDraft = null;
		} catch (error) {
			this.session.saveError = error;
			this.localError = null;
		} finally {
			this.busy = false;
			this.render();
		}
	}

	private async copyPlaintext(): Promise<void> {
		const i18n = this.host.i18n;
		const ok = await copyToClipboard(this.session.plaintext ?? "");
		this.host.notify(
			ok ? i18n.t("common.copied") : i18n.t("notices.copyFailed"),
		);
	}

	private updateCountdown(): void {
		const el = this.countdownEl;
		const textEl = this.countdownTextEl;
		if (!el || !textEl) return;
		const remaining = this.session.remainingMs();
		if (remaining === null) {
			el.classList.add("is-hidden");
			textEl.textContent = "";
			el.removeAttribute("title");
			return;
		}
		el.classList.remove("is-hidden");
		const time = formatRemaining(remaining);
		textEl.textContent = time;
		el.title = this.host.i18n.t("panel.autoLockIn", { time });
		el.dataset.remaining = String(Math.ceil(remaining / 1000));
	}

	/** Called by the plugin when the language or settings change. */
	refresh(): void {
		if (this.session.state === "locked") {
			this.unlockRemember = this.host.settings.rememberPasswords;
		}
		this.render();
	}

	destroy(): void {
		if (this.destroyed) return;
		this.destroyed = true;
		this.clearAutosave();
		if (this.countdownTimer !== null) {
			clearInterval(this.countdownTimer);
			this.countdownTimer = null;
		}
		this.renderComponent?.unload();
		this.renderComponent = null;
		this.session.detach(this);
		if (
			this.mode === "edit" &&
			this.session.dirtyText !== null &&
			this.session.state === "unlocked"
		) {
			const draft = this.session.dirtyText;
			void this.session
				.save(draft)
				.then(() => {
					this.session.endEdit(this);
				})
				.catch((error: unknown) => {
					console.error("CryptMark: failed to save draft on close", error);
					this.session.setDirty(draft);
					this.session.saveError = error;
					this.session.endEdit(this);
					this.host.notify(
						`${this.host.i18n.t("notices.saveFailed")} ${messageForError(
							this.host.i18n,
							error,
						)}`,
					);
				});
		} else {
			this.session.endEdit(this);
		}
		this.root.remove();
	}
}

export { normalizeHint };
