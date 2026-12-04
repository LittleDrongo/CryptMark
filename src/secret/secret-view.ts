/**
 * A native Markdown view for `.secret` files.
 *
 * The file on disk is always CryptMark ciphertext. While locked, the view
 * shows a password form inside the note pane and keeps the editor empty. After
 * unlocking, the normal Obsidian Markdown editor/preview works on the
 * decrypted text in memory; every save re-encrypts it with a fresh nonce.
 */

import {
	MarkdownView,
	Platform,
	type App,
	type TFile,
	type ViewStateResult,
	type WorkspaceLeaf,
} from "obsidian";
import {
	CryptmarkFormatError,
	FILE_MARKER,
	normalizePlaintext,
	parseDocument,
	serializeEncrypted,
	type ParsedDocument,
} from "../core/format.ts";
import {
	createNote,
	encryptWithKeys,
	unlockNote,
	type NoteKeys,
} from "../core/crypto.ts";
import { normalizeNewlines } from "../core/bytes.ts";
import type { CryptMarkSettings } from "../settings.ts";
import type { I18n } from "../i18n/index.ts";
import { messageForError } from "../obsidian/error-text.ts";
import {
	button,
	copyToClipboard,
	createEl,
	div,
	errorBox,
	formatRemaining,
	icon,
	passwordField,
	span,
} from "../obsidian/dom.ts";
import { readNote, NoteConflictError } from "../obsidian/write.ts";

export const SECRET_EXTENSION = "secret";
export const SECRET_VIEW_TYPE = "cryptmark-secret";

const MIN_PASSWORD_LENGTH = 4;

export interface SecretHost {
	app: App;
	settings: CryptMarkSettings;
	i18n: I18n;
	notify(message: string): void;
	onSecretStateChanged(): void;
}

type SecretState = "loading" | "locked" | "setup" | "unlocked" | "error";

export class SecretView extends MarkdownView {
	private readonly host: SecretHost;

	private state: SecretState = "loading";
	private raw = "";
	private document: ParsedDocument | null = null;
	private keys: NoteKeys | null = null;
	private plaintext: string | null = null;
	private lastSaved = "";
	private pendingDraft: string | null = null;
	private pendingError: unknown = null;
	private saveError: unknown = null;
	private error: unknown = null;

	private overlay: HTMLDivElement | null = null;
	private lockActionEl: HTMLElement | null = null;
	private changeActionEl: HTMLElement | null = null;
	private saveBanner: HTMLDivElement | null = null;
	private timer: number | null = null;
	private deadline = 0;
	private busy = false;
	private changeOpen = false;

	private passwordDraft = "";
	private lockError: string | null = null;
	private setupPassword = "";
	private setupConfirm = "";
	private setupHint = "";
	private setupError: string | null = null;
	private changePasswordDraft = "";
	private changeConfirmDraft = "";
	private changeHintDraft = "";
	private changeError: string | null = null;
	private focusPassword = false;
	private focusEditor = false;
	private dataValue = "";
	private acceptingPlaintext = false;
	private savingCiphertext: string | null = null;
	private modeSwitchIntercepted = false;
	private pageInset: number | null = null;

	constructor(leaf: WorkspaceLeaf, host: SecretHost) {
		super(leaf);
		this.host = host;

		// TextFileView stores the raw file in `data` after loading, bypassing
		// setViewData. Never let the armored ciphertext become the editor's
		// backing data: decrypting only the editor buffer would otherwise save
		// ciphertext-of-ciphertext.
		Object.defineProperty(this, "data", {
			configurable: true,
			enumerable: true,
			get: () => this.dataValue,
			set: (value: unknown) => {
				if (typeof value !== "string") {
					this.dataValue = "";
					return;
				}
				// The loader and TextFileView.put the raw armored ciphertext
				// into `data`. Never keep it: the editor's backing data must be
				// plaintext. Keep the previous plaintext value instead of
				// blanking it during a save.
				if (value.startsWith(FILE_MARKER) && !this.acceptingPlaintext) {
					return;
				}
				this.dataValue = value;
			},
		});
	}

	override getViewType(): string {
		return SECRET_VIEW_TYPE;
	}

	override canAcceptExtension(extension: string): boolean {
		return extension === SECRET_EXTENSION;
	}

	private get i18n(): I18n {
		return this.host.i18n;
	}

	get isUnlocked(): boolean {
		return this.state === "unlocked";
	}

	touchActivity(): void {
		this.touch();
	}

	// --------------------------------------------------------------- lifecycle

	override async onOpen(): Promise<void> {
		await super.onOpen();
		this.lockActionEl = this.addAction(
			"lock",
			this.i18n.t("secret.lockAndClose"),
			() => {
				void this.lockAndClose();
			},
		);
		this.changeActionEl = this.addAction(
			"key-round",
			this.i18n.t("change.title"),
			() => {
				this.openChangePassword();
			},
		);
		this.updateHeaderVisibility();
		this.interceptModeSwitching();
		const activity = (): void => this.touch();
		this.registerDomEvent(this.contentEl, "keydown", activity, true);
		this.registerDomEvent(this.contentEl, "pointerdown", activity, true);
		this.registerDomEvent(this.contentEl, "input", activity, true);
		this.registerDomEvent(this.contentEl, "wheel", activity, true);

		const activeLeafRef = this.app.workspace.on(
			"active-leaf-change",
			(leaf) => {
				if (
					leaf === this.leaf &&
					this.state === "locked" &&
					!this.busy
				) {
					this.focusPassword = true;
					this.renderLocked();
				}
			},
		);
		this.register(() => this.app.workspace.offref(activeLeafRef));

		const pageObserver = new ResizeObserver(() => {
			if (this.overlay) {
				this.alignOverlayToMarkdownPage(this.overlay);
			}
		});
		pageObserver.observe(this.contentEl);
		this.register(() => pageObserver.disconnect());
	}

	/**
	 * Switching between Editor and Reading recreates the internal Markdown
	 * view. Save before entering reading mode and restore the decrypted text
	 * afterwards so the ciphertext is never shown or lost.
	 */
	override async setState(
		state: unknown,
		result: ViewStateResult,
	): Promise<void> {
		const next = state as { mode?: string } | null;
		const cached = this.plaintext;
		if (next?.mode === "preview" && this.state === "unlocked") {
			await this.save();
		}
		await super.setState(state, result);
		if (cached !== null && this.state === "unlocked") {
			this.data = cached;
			super.setViewData(cached, false);
			this.setEditorText(cached);
			this.previewMode?.rerender(true);
		}
		this.updateHeaderVisibility();
	}

	override async onLoadFile(file: TFile): Promise<void> {
		this.file = file;
		this.stopTimer();
		this.resetSensitive();
		this.resetFormState();
		this.removeOverlay();
		this.hideSaveBanner();
		this.state = "loading";
		this.raw = "";
		this.document = null;
		this.error = null;

		try {
			const raw = normalizeNewlines(
				await this.host.app.vault.read(file),
			);
			this.raw = raw;
			const document = parseDocument(raw);
			this.document = document;
			this.raw = document.raw;
			this.setLastSavedData(this.raw);
			this.clearEditor();
			// Let MarkdownView initialise its inline title and internal state.
			// The raw ciphertext it reads is ignored by setViewData below.
			try {
				await super.onLoadFile(file);
			} catch (error) {
				console.warn("CryptMark: base Markdown load failed", error);
			}
			this.clearEditor();
			if (document.kind === "uninitialized") {
				this.enterSetup();
			} else {
				this.enterLocked();
			}
			this.scheduleDataCleanup();
		} catch (error) {
			this.error = error;
			this.state = "error";
			this.clearEditor();
			this.renderError();
		}
		this.host.onSecretStateChanged();
	}

	override async onUnloadFile(file: TFile): Promise<void> {
		if (this.state === "unlocked") {
			await this.save();
			if (this.saveError !== null) {
				this.host.notify(
					this.i18n.t("secret.saveFailed", {
						message: messageForError(this.i18n, this.saveError),
					}),
				);
			}
		}
		this.stopTimer();
		this.state = "locked";
		this.resetSensitive();
		this.removeOverlay();
		this.hideSaveBanner();
		this.clearEditor();
		await super.onUnloadFile(file);
	}

	override async onClose(): Promise<void> {
		this.stopTimer();
		this.resetSensitive();
		this.removeOverlay();
		this.hideSaveBanner();
		await super.onClose();
	}

	// ------------------------------------------------------------------- state

	private enterLocked(): void {
		this.state = "locked";
		this.lockError = null;
		this.focusPassword = true;
		this.renderLocked();
		this.updateHeaderVisibility();
		this.host.onSecretStateChanged();
	}

	private enterSetup(): void {
		this.state = "setup";
		this.setupError = null;
		this.focusPassword = true;
		this.renderSetup();
		this.updateHeaderVisibility();
		this.host.onSecretStateChanged();
	}

	private enterError(): void {
		this.state = "error";
		this.renderError();
		this.updateHeaderVisibility();
		this.host.onSecretStateChanged();
	}

	private isActiveView(): boolean {
		return this.containerEl.closest(".workspace-leaf.mod-active") !== null;
	}

	/**
	 * The core Editor/Reading toggle asks the leaf for a new "markdown" view.
	 * That would replace CryptMark's view and expose the raw ciphertext, so
	 * keep the same view and switch its mode instead. This also covers the
	 * keyboard shortcut for toggling reading mode.
	 */
	private interceptModeSwitching(): void {
		if (this.modeSwitchIntercepted) return;
		this.modeSwitchIntercepted = true;
		const leaf = this.leaf as unknown as {
			setViewState: (
				state: {
					type?: string;
					state?: Record<string, unknown>;
				},
				...rest: unknown[]
			) => Promise<unknown>;
		};
		const original = leaf.setViewState;
		leaf.setViewState = async (state, ...rest) => {
			const target = state?.state;
			if (
				state?.type === "markdown" &&
				target !== undefined &&
				target["file"] === this.file?.path &&
				(target["mode"] === "preview" || target["mode"] === "source")
			) {
				if (this.state === "unlocked") {
					await this.setState(
						{ ...this.getState(), mode: target["mode"] },
						{ history: false },
					);
				}
				return this;
			}
			return original.call(this.leaf, state, ...rest);
		};
		this.register(() => {
			leaf.setViewState = original;
		});
	}

	/** Hide the mode toggle and the lock action while the secret is locked. */
	private updateHeaderVisibility(): void {
		const actions =
			this.containerEl.querySelector<HTMLElement>(".view-actions");
		if (actions) {
			actions.style.display = this.state === "unlocked" ? "" : "none";
		}
	}

	private resetSensitive(): void {
		this.keys = null;
		this.plaintext = null;
		this.lastSaved = "";
		this.pendingDraft = null;
		this.pendingError = null;
		this.saveError = null;
		this.passwordDraft = "";
		this.changeOpen = false;
		this.changePasswordDraft = "";
		this.changeConfirmDraft = "";
		this.changeHintDraft = "";
		this.changeError = null;
	}

	private resetFormState(): void {
		this.lockError = null;
		this.setupPassword = "";
		this.setupConfirm = "";
		this.setupHint = "";
		this.setupError = null;
		this.busy = false;
	}

	/** Re-read a locked file so sync/git changes are picked up. */
	private async refreshLocked(): Promise<void> {
		if (this.state !== "locked" || !this.file) return;
		let raw: string;
		try {
			raw = await readNote(this.host.app, this.file);
		} catch (error) {
			this.error = error;
			this.enterError();
			return;
		}
		if (normalizeNewlines(raw) === this.raw) return;
		this.raw = raw;
		try {
			const document = parseDocument(raw);
			this.document = document;
			this.raw = document.raw;
			if (document.kind === "uninitialized") {
				this.enterSetup();
			} else {
				this.enterLocked();
			}
		} catch (error) {
			this.error = error;
			this.enterError();
		}
	}

	async unlock(password: string): Promise<void> {
		if (this.state !== "locked" || this.busy) return;
		this.busy = true;
		this.lockError = null;
		this.renderLocked();

		try {
			await this.refreshLocked();
			if (this.state !== "locked") return;

			const document = this.document;
			if (!document || document.kind !== "encrypted") {
				this.lockError = this.i18n.t("secret.notOurFile");
				return;
			}

			const result = await unlockNote(password, {
				iterations: document.iterations,
				salt: document.salt,
				nonce: document.nonce,
				check: document.check,
				ciphertext: document.ciphertext,
			});

			if (!result.ok) {
				this.passwordDraft = "";
				this.lockError =
					result.reason === "wrong-password"
						? this.i18n.t("secret.wrongPassword")
						: this.i18n.t("errors.corruptPayload");
				this.focusPassword = true;
				return;
			}

			this.keys = result.keys;
			this.plaintext = normalizePlaintext(result.text);
			this.lastSaved = this.plaintext;
			this.document = document;
			this.state = "unlocked";
			this.lockError = null;
			this.passwordDraft = "";

			const pendingError = this.pendingError;
			const display = this.pendingDraft ?? this.plaintext;
			this.pendingDraft = null;
			this.pendingError = null;

			this.removeOverlay();
			this.data = display;
			this.setViewData(display, true);
			this.setEditorText(display);
			this.startTimer();
			this.focusEditor = !Platform.isMobile;
			this.showEditorMode();
			this.focusEditorNow();
			this.refreshEditorSoon(display);
			this.updateHeaderVisibility();

			if (pendingError !== null) {
				this.saveError = pendingError;
				this.showSaveBanner(pendingError);
			} else {
				this.saveError = null;
			}
		} catch (error) {
			this.lockError = messageForError(this.i18n, error);
		} finally {
			this.busy = false;
			if (this.state === "locked") {
				this.renderLocked();
			}
			this.host.onSecretStateChanged();
		}
	}

	async completeSetup(): Promise<void> {
		if (this.state !== "setup" || this.busy) return;
		if (this.setupPassword.length < MIN_PASSWORD_LENGTH) {
			this.setupError = this.i18n.t("secret.tooShort", {
				count: MIN_PASSWORD_LENGTH,
			});
			this.renderSetup();
			return;
		}
		if (
			this.host.settings.confirmPassword &&
			this.setupPassword !== this.setupConfirm
		) {
			this.setupError = this.i18n.t("secret.mismatch");
			this.renderSetup();
			return;
		}

		this.busy = true;
		this.setupError = null;
		this.renderSetup();
		try {
			const empty = this.document;
			if (!empty || empty.kind !== "uninitialized" || !this.file) {
				throw new Error("Secret is not waiting for a password");
			}
			const created = await createNote(
				this.setupPassword,
				"",
				{ iterations: this.host.settings.kdfIterations },
			);
			const raw = serializeEncrypted({
				...created.payload,
				hint: normalizeHint(this.setupHint),
				createdAt: empty.createdAt ?? new Date().toISOString(),
			});
			const parsed = parseDocument(raw);
			if (parsed.kind !== "encrypted") {
				throw new Error("Failed to build the secret");
			}
			const current = await readNote(this.host.app, this.file);
			if (current !== this.raw) {
				throw new NoteConflictError(this.file.path);
			}
			this.setLastSavedData(this.raw);
			this.savingCiphertext = raw;
			try {
				await super.save(false);
			} finally {
				this.savingCiphertext = null;
			}
			this.document = parsed;
			this.raw = parsed.raw;
			this.keys = created.keys;
			this.plaintext = "";
			this.lastSaved = "";
			this.state = "unlocked";
			this.removeOverlay();
			this.clearEditor();
			this.scheduleDataCleanup();
			this.startTimer();
			this.focusEditor = !Platform.isMobile;
			this.showEditorMode();
			this.focusEditorNow();
			this.refreshEditorSoon("");
			this.updateHeaderVisibility();
			this.host.notify(this.i18n.t("secret.created"));
		} catch (error) {
			this.setupError = messageForError(this.i18n, error);
		} finally {
			this.busy = false;
			if (this.state === "setup") {
				this.renderSetup();
			}
			this.host.onSecretStateChanged();
		}
	}

	// ---------------------------------------------------------- change password

	canChangePassword(): boolean {
		return (
			this.state === "unlocked" &&
			!this.busy &&
			this.document?.kind === "encrypted" &&
			this.file !== null
		);
	}

	openChangePassword(): void {
		if (!this.canChangePassword() || this.changeOpen) return;
		this.changeOpen = true;
		this.changePasswordDraft = "";
		this.changeConfirmDraft = "";
		this.changeHintDraft =
			this.document?.kind === "encrypted"
				? (this.document.hint ?? "")
				: "";
		this.changeError = null;
		this.renderChangePassword();
	}

	private closeChangePassword(focusEditor = true): void {
		this.changeOpen = false;
		this.changePasswordDraft = "";
		this.changeConfirmDraft = "";
		this.changeError = null;
		this.removeOverlay();
		if (focusEditor) this.focusEditorNow();
	}

	private renderChangePassword(): void {
		if (!this.changeOpen || this.state !== "unlocked") return;
		const i18n = this.i18n;
		const overlay = this.ensureOverlay();
		this.contentEl.classList.add("cryptmark-change-mode");
		const card = div(overlay, "cryptmark-overlay-card");
		card.setAttribute("aria-label", i18n.t("change.title"));

		this.renderHeading(
			card,
			"key-round",
			i18n.t("change.title"),
			i18n.t("change.description"),
		);

		const form = createEl("form", { cls: "cryptmark-form" });
		card.appendChild(form);

		const password = passwordField(form, {
			label: "",
			placeholder: i18n.t("change.newPassword"),
			autocomplete: "new-password",
			showLabel: i18n.t("panel.showPassword"),
			hideLabel: i18n.t("panel.hidePassword"),
			value: this.changePasswordDraft,
			onInput: (value) => {
				this.changePasswordDraft = value;
			},
		});
		password.input.disabled = this.busy;

		const confirm = passwordField(form, {
			label: "",
			placeholder: i18n.t("change.confirm"),
			autocomplete: "new-password",
			showLabel: i18n.t("panel.showPassword"),
			hideLabel: i18n.t("panel.hidePassword"),
			value: this.changeConfirmDraft,
			onInput: (value) => {
				this.changeConfirmDraft = value;
			},
		});
		confirm.input.disabled = this.busy;

		const hint = createEl("input", {
			cls: "cryptmark-input",
			attr: {
				type: "text",
				placeholder: i18n.t("change.hint"),
				maxlength: "200",
			},
		});
		hint.value = this.changeHintDraft;
		hint.disabled = this.busy;
		hint.addEventListener("input", () => {
			this.changeHintDraft = hint.value;
		});
		form.appendChild(hint);

		if (this.changeError) {
			errorBox(form, this.changeError);
		}

		const actions = div(form, "cryptmark-actions");
		const submit = button(actions, {
			text: this.busy
				? i18n.t("common.saving")
				: i18n.t("change.submit"),
			icon: "key-round",
			cta: true,
			type: "submit",
		});
		submit.disabled = this.busy;
		button(actions, {
			text: i18n.t("common.cancel"),
			onClick: () => this.closeChangePassword(),
		});

		form.addEventListener("submit", (event) => {
			event.preventDefault();
			void this.completeChangePassword();
		});
		overlay.addEventListener("keydown", (event) => {
			if (event.key === "Escape") {
				event.preventDefault();
				this.closeChangePassword();
			}
		});

		window.requestAnimationFrame(() => {
			password.input.focus();
		});
	}

	private async completeChangePassword(): Promise<void> {
		if (
			!this.changeOpen ||
			this.busy ||
			this.state !== "unlocked" ||
			!this.file ||
			this.document?.kind !== "encrypted"
		) {
			return;
		}
		const i18n = this.i18n;

		if (this.changePasswordDraft.length < MIN_PASSWORD_LENGTH) {
			this.changeError = i18n.t("secret.tooShort", {
				count: MIN_PASSWORD_LENGTH,
			});
			this.renderChangePassword();
			return;
		}
		if (this.changePasswordDraft !== this.changeConfirmDraft) {
			this.changeError = i18n.t("secret.mismatch");
			this.renderChangePassword();
			return;
		}

		this.busy = true;
		this.changeError = null;
		this.renderChangePassword();
		try {
			const text = normalizePlaintext(this.getViewData());
			const current = await readNote(this.host.app, this.file);
			if (current !== this.raw) {
				throw new NoteConflictError(this.file.path);
			}

			const created = await createNote(
				this.changePasswordDraft,
				text,
				{ iterations: this.host.settings.kdfIterations },
			);
			const raw = serializeEncrypted({
				...created.payload,
				hint: normalizeHint(this.changeHintDraft),
				createdAt: this.document.createdAt,
			});
			const parsed = parseDocument(raw);
			if (parsed.kind !== "encrypted") {
				throw new Error("Failed to build the secret");
			}

			this.setLastSavedData(this.raw);
			this.savingCiphertext = raw;
			try {
				await super.save(false);
			} finally {
				this.savingCiphertext = null;
			}

			this.keys = created.keys;
			this.document = parsed;
			this.raw = parsed.raw;
			this.plaintext = text;
			this.lastSaved = text;
			this.data = text;
			this.changeOpen = false;
			this.changePasswordDraft = "";
			this.changeConfirmDraft = "";
			this.changeHintDraft = "";
			this.removeOverlay();
			this.touch();
			this.host.notify(i18n.t("change.success"));
		} catch (error) {
			this.changeError = messageForError(this.i18n, error);
			this.renderChangePassword();
		} finally {
			this.busy = false;
			if (this.changeOpen) this.renderChangePassword();
			this.host.onSecretStateChanged();
		}
	}

	// -------------------------------------------------------------------- data

	/**
	 * Always take the plaintext from the editor. Obsidian's TextFileView may
	 * keep the raw file contents in `this.data` during loading; encrypting that
	 * would save ciphertext-of-ciphertext.
	 */
	override getViewData(): string {
		if (this.savingCiphertext !== null) {
			return this.savingCiphertext;
		}
		try {
			const value = this.editor?.getValue();
			if (typeof value === "string") return value;
		} catch {
			// Editor is not ready.
		}
		return this.data ?? "";
	}

	/**
	 * Never pass the ciphertext that the loader read into the Markdown view.
	 * The loader may call this after `onLoadFile` has already shown the lock
	 * screen; replacing the editor with the raw file would leak ciphertext into
	 * the preview and break saving.
	 */
	override setViewData(data: string, clear: boolean): void {
		if (data === this.raw || data.startsWith(FILE_MARKER)) {
			return;
		}
		this.acceptingPlaintext = true;
		try {
			super.setViewData(data, clear);
			this.data = data;
		} finally {
			this.acceptingPlaintext = false;
		}
	}

	// -------------------------------------------------------------------- save

	override async save(clear = false): Promise<void> {
		if (
			this.state !== "unlocked" ||
			this.busy ||
			!this.keys ||
			!this.file ||
			!this.document ||
			this.document.kind !== "encrypted"
		) {
			return;
		}

		let text: string;
		try {
			text = normalizePlaintext(this.getViewData());
		} catch {
			return;
		}
		if (text === this.lastSaved) return;

		this.busy = true;
		try {
			// Compare-and-swap before handing the write to Obsidian's own save
			// pipeline: an external sync must never be overwritten silently.
			const current = await readNote(this.host.app, this.file);
			if (current !== this.raw) {
				throw new NoteConflictError(this.file.path);
			}

			const keys = this.keys;
			const document = this.document;
			const { nonce, ciphertext } = await encryptWithKeys(keys, text);
			const raw = serializeEncrypted({
				iterations: keys.iterations,
				salt: keys.salt,
				nonce,
				check: keys.check,
				ciphertext,
				hint: document.hint,
				createdAt: document.createdAt,
			});
			const parsed = parseDocument(raw);
			if (parsed.kind !== "encrypted") {
				throw new Error("Failed to build the secret");
			}
			this.setLastSavedData(this.raw);
			this.savingCiphertext = raw;
			try {
				await super.save(clear);
			} finally {
				this.savingCiphertext = null;
			}

			this.raw = parsed.raw;
			this.document = parsed;
			this.plaintext = text;
			this.lastSaved = text;
			this.data = text;
			this.saveError = null;
			this.pendingDraft = null;
			this.pendingError = null;
			this.hideSaveBanner();
		} catch (error) {
			if (this.saveError === null) {
				this.host.notify(
					this.i18n.t("secret.saveFailed", {
						message: messageForError(this.i18n, error),
					}),
				);
			}
			this.saveError = error;
			this.showSaveBanner(error);
		} finally {
			this.busy = false;
		}
	}

	// -------------------------------------------------------------------- lock

	async lock(_reason: "manual" | "idle" | "blur" | "hidden" | "all" = "manual"): Promise<boolean> {
		if (this.state !== "unlocked") return false;
		if (this.busy) return false;

		let text = "";
		try {
			text = normalizePlaintext(this.getViewData());
		} catch {
			// Editor is already going away.
		}

		if (text !== this.lastSaved) {
			await this.save();
		}

		if (this.saveError !== null) {
			this.pendingDraft = text;
			this.pendingError = this.saveError;
		} else {
			this.pendingDraft = null;
			this.pendingError = null;
		}

		this.stopTimer();
		this.keys = null;
		this.plaintext = null;
		this.lastSaved = "";
		this.state = "locked";
		this.passwordDraft = "";
		this.saveError = null;
		this.changeOpen = false;
		this.changePasswordDraft = "";
		this.changeConfirmDraft = "";
		this.changeHintDraft = "";
		this.changeError = null;
		this.clearEditor();
		this.renderLocked();
		this.updateHeaderVisibility();
		this.host.onSecretStateChanged();

		if (this.pendingDraft !== null) {
			this.host.notify(
				this.i18n.t("secret.draftPending", {
					message: messageForError(
						this.i18n,
						this.pendingError,
					),
				}),
			);
		}
		return true;
	}

	private async lockAndClose(): Promise<void> {
		if (this.state === "unlocked") {
			const locked = await this.lock("manual");
			if (!locked) return;
		}
		if (this.pendingDraft !== null) {
			this.host.notify(
				this.i18n.t("secret.draftPending", {
					message: messageForError(this.i18n, this.pendingError),
				}),
			);
			return;
		}
		this.stopTimer();
		this.removeOverlay();
		this.clearEditor();
		this.leaf.detach();
	}

	// ------------------------------------------------------------------ timer

	private startTimer(): void {
		this.stopTimer();
		const minutes = this.host.settings.autoLockMinutes;
		if (this.state !== "unlocked" || minutes <= 0) return;
		const ms = minutes * 60_000;
		this.deadline = Date.now() + ms;
		this.timer = window.setTimeout(() => {
			this.timer = null;
			void this.lock("idle");
		}, ms);
	}

	private stopTimer(): void {
		if (this.timer !== null) {
			window.clearTimeout(this.timer);
			this.timer = null;
		}
		this.deadline = 0;
	}

	private touch(): void {
		if (this.state !== "unlocked") return;
		const minutes = this.host.settings.autoLockMinutes;
		if (minutes <= 0) return;
		const next = Date.now() + minutes * 60_000;
		if (next - this.deadline < 1000) return;
		this.deadline = next;
		if (this.timer !== null) window.clearTimeout(this.timer);
		this.timer = window.setTimeout(() => {
			this.timer = null;
			void this.lock("idle");
		}, minutes * 60_000);
	}

	remainingMs(): number | null {
		if (this.state !== "unlocked") return null;
		const minutes = this.host.settings.autoLockMinutes;
		if (minutes <= 0) return null;
		return Math.max(0, this.deadline - Date.now());
	}

	// ------------------------------------------------------------------- editor

	private clearEditor(): void {
		try {
			this.data = "";
			this.setViewData("", true);
			this.setEditorText("");
			this.previewMode?.rerender(true);
		} catch {
			// The view may be in the middle of being torn down.
		}
	}

	/**
	 * In preview mode `setViewData` does not always replace the hidden source
	 * editor buffer. Write it explicitly so switching to edit mode never shows
	 * the ciphertext that was loaded before unlocking.
	 */
	private setEditorText(text: string): void {
		try {
			this.editor?.setValue(text);
		} catch {
			// Editor is not created yet or the view is closing.
		}
	}

	/**
	 * TextFileView keeps the last data it wrote to disk. Because the custom
	 * loader never calls the base implementation, this field is otherwise
	 * `null`, and TextFileView.save silently refuses to write anything.
	 */
	private setLastSavedData(value: string | null): void {
		(this as unknown as { lastSavedData: string | null }).lastSavedData =
			value;
	}

	/**
	 * Open a decrypted secret in Obsidian's normal source editor. The user can
	 * still switch to reading view with the usual toggle.
	 */
	private showEditorMode(): void {
		try {
			const state = this.getState();
			if (state["mode"] === "source") return;
			void this.setState(
				{ ...state, mode: "source" },
				{ history: false },
			);
		} catch {
			// Keep the current mode if switching is not possible.
		}
	}

	/**
	 * TextFileView keeps the raw file contents in `data` after loading. If the
	 * view was still locked when that happened, clear it once the load has
	 * settled so no ciphertext is rendered behind the password form.
	 */
	private scheduleDataCleanup(): void {
		window.setTimeout(() => {
			if (this.state !== "unlocked" || this.getViewData() === "") {
				this.data = "";
			}
		}, 0);
	}

	/** Recalculate the editor after an overlay was removed (especially on mobile). */
	private refreshEditorSoon(expectedText: string): void {
		window.setTimeout(() => {
			try {
				if (this.state !== "unlocked") return;
				const current = this.editor?.getValue();
				if (current === "" || current.startsWith(FILE_MARKER)) {
					this.setEditorText(expectedText);
				}
				this.editor?.refresh();
			} catch {
				// Editor is not ready or the view is closing.
			}
		}, 80);
	}

	private focusEditorNow(): void {
		if (!this.focusEditor) return;
		this.focusEditor = false;
		window.requestAnimationFrame(() => {
			try {
				this.editor?.focus();
			} catch {
				// ignore
			}
		});
	}

	// ----------------------------------------------------------------- overlay

	private ensureOverlay(): HTMLDivElement {
		this.removeOverlay();
		this.contentEl.classList.add("cryptmark-overlay-host");
		const overlay = div(this.contentEl, "cryptmark-overlay cryptmark-secret-overlay");
		this.overlay = overlay;
		this.alignOverlayToMarkdownPage(overlay);
		this.scheduleOverlayAlignment(overlay);
		return overlay;
	}

	private scheduleOverlayAlignment(overlay: HTMLDivElement): void {
		const align = (): void => {
			if (this.overlay === overlay) {
				this.alignOverlayToMarkdownPage(overlay);
			}
		};
		window.requestAnimationFrame(align);
		window.setTimeout(align, 100);
		window.setTimeout(align, 350);
	}

	/**
	 * Align the form with the actual Markdown page (the inline title or the
	 * editor content), not with a fixed pixel offset. On wide windows
	 * Obsidian centres the page, so a fixed padding would drift away from the
	 * text column.
	 */
	private alignOverlayToMarkdownPage(overlay: HTMLDivElement): void {
		if (!overlay.isConnected) return;
		const page =
			this.containerEl.querySelector<HTMLElement>(".inline-title") ??
			this.containerEl.querySelector<HTMLElement>(
				".markdown-source-view .cm-content",
			) ??
			this.containerEl.querySelector<HTMLElement>(
				".markdown-preview-view",
			);
		if (!page) return;

		const overlayRect = overlay.getBoundingClientRect();
		const pageRect = page.getBoundingClientRect();

		// During a mode/layout change the title can briefly have a zero-width
		// or off-screen rect. Do not collapse the form to the window edge;
		// keep the last known good inset until the page is measurable again.
		if (
			pageRect.width <= 0 ||
			pageRect.left < overlayRect.left
		) {
			if (this.pageInset !== null) {
				overlay.style.paddingLeft = `${this.pageInset}px`;
				overlay.style.paddingRight = `${this.pageInset}px`;
			}
			return;
		}
		const left = pageRect.left - overlayRect.left;
		this.pageInset = left;
		overlay.style.paddingLeft = `${left}px`;
		overlay.style.paddingRight = `${left}px`;
	}

	private removeOverlay(): void {
		this.overlay?.remove();
		this.overlay = null;
		this.contentEl.classList.remove(
			"cryptmark-overlay-host",
			"cryptmark-change-mode",
		);
	}

	private renderHeading(
		parent: Element,
		iconName: string,
		title: string,
		description: string,
	): void {
		const heading = div(parent, "cryptmark-heading");
		const iconWrap = div(heading, "cryptmark-heading-icon");
		icon(iconWrap, iconName);
		const text = div(heading, "cryptmark-heading-text");
		text.appendChild(createEl("h3", { text: title }));
		text.appendChild(
			createEl("p", {
				cls: "cryptmark-description",
				text: description,
			}),
		);
	}

	private renderLocked(): void {
		if (this.state !== "locked") return;
		const i18n = this.i18n;
		const overlay = this.ensureOverlay();
		const card = div(overlay, "cryptmark-overlay-card");
		card.setAttribute("aria-label", i18n.t("secret.lockedTitle"));

		if (this.pendingDraft !== null) {
			const warning = div(card, "cryptmark-warning");
			icon(warning, "alert-triangle");
			span(
				warning,
				"cryptmark-warning-text",
				i18n.t("secret.draftPending", {
					message: messageForError(
						i18n,
						this.pendingError ?? this.saveError,
					),
				}),
			);
			const draftActions = div(card, "cryptmark-actions");
			button(draftActions, {
				text: i18n.t("secret.copyText"),
				icon: "copy",
				onClick: () => {
					void copyToClipboard(this.pendingDraft ?? "").then((ok) => {
						this.host.notify(
							ok
								? i18n.t("common.copied")
								: i18n.t("notices.copyFailed"),
						);
					});
				},
			});
			button(draftActions, {
				text: i18n.t("secret.discardDraft"),
				icon: "trash",
				onClick: () => {
					this.pendingDraft = null;
					this.pendingError = null;
					this.renderLocked();
				},
			});
		}

		const form = createEl("form", { cls: "cryptmark-form" });
		card.appendChild(form);

		const row = div(form, "cryptmark-password-row");
		const field = passwordField(row, {
			label: "",
			placeholder: i18n.t("secret.password"),
			autocomplete: "current-password",
			showLabel: i18n.t("panel.showPassword"),
			hideLabel: i18n.t("panel.hidePassword"),
			value: this.passwordDraft,
			onInput: (value) => {
				this.passwordDraft = value;
				this.lockError = null;
			},
		});
		field.input.disabled = this.busy;
		this.keepPasswordFocus(field.input);

		const actions = div(
			row,
			"cryptmark-actions cryptmark-password-actions",
		);
		const unlock = button(actions, {
			text: this.busy ? i18n.t("secret.unlocking") : i18n.t("secret.unlock"),
			icon: "unlock",
			cta: true,
			type: "submit",
		});
		unlock.disabled = this.busy;

		if (this.lockError) {
			errorBox(form, this.lockError);
		}

		if (this.document?.kind === "encrypted" && this.document.hint) {
			const hint = div(form, "cryptmark-hint");
			icon(hint, "lightbulb");
			span(
				hint,
				"cryptmark-hint-text",
				i18n.t("panel.hint", { hint: this.document.hint }),
			);
		}

		form.addEventListener("submit", (event) => {
			event.preventDefault();
			void this.unlock(this.passwordDraft);
		});

		overlay.addEventListener("pointerdown", (event) => {
			if (event.target === overlay) {
				event.preventDefault();
				field.input.focus();
			}
		});

		if (!this.busy && (this.focusPassword || this.isActiveView())) {
			this.focusPassword = false;
			window.requestAnimationFrame(() => {
				field.input.focus();
			});
		}
	}

	/**
	 * Keep the caret in the password field while the lock screen is active.
	 * Focus may still leave the note (file explorer, another tab).
	 */
	private keepPasswordFocus(input: HTMLInputElement): void {
		input.addEventListener("blur", (event) => {
			if (this.state !== "locked" || this.busy) return;
			const next = event.relatedTarget as Node | null;
			if (next && !this.containerEl.contains(next)) return;
			window.requestAnimationFrame(() => {
				if (this.state === "locked" && !this.busy) {
					input.focus();
				}
			});
		});
	}

	private renderSetup(): void {
		if (this.state !== "setup") return;
		const i18n = this.i18n;
		const overlay = this.ensureOverlay();
		const card = div(overlay, "cryptmark-overlay-card");
		card.setAttribute("aria-label", i18n.t("secret.setupTitle"));

		const form = createEl("form", { cls: "cryptmark-form" });
		card.appendChild(form);

		const password = passwordField(form, {
			label: "",
			placeholder: i18n.t("secret.password"),
			autocomplete: "new-password",
			showLabel: i18n.t("panel.showPassword"),
			hideLabel: i18n.t("panel.hidePassword"),
			value: this.setupPassword,
			onInput: (value) => {
				this.setupPassword = value;
			},
		});
		password.input.disabled = this.busy;

		if (this.host.settings.confirmPassword) {
			const confirm = passwordField(form, {
				label: "",
				placeholder: i18n.t("secret.confirm"),
				autocomplete: "new-password",
				showLabel: i18n.t("panel.showPassword"),
				hideLabel: i18n.t("panel.hidePassword"),
				value: this.setupConfirm,
				onInput: (value) => {
					this.setupConfirm = value;
				},
			});
			confirm.input.disabled = this.busy;
		}

		const hintInput = createEl("input", {
			cls: "cryptmark-input",
			attr: {
				type: "text",
				placeholder: i18n.t("secret.hint"),
				maxlength: "200",
			},
		});
		hintInput.value = this.setupHint;
		hintInput.addEventListener("input", () => {
			this.setupHint = hintInput.value;
		});
		hintInput.disabled = this.busy;
		form.appendChild(hintInput);

		if (this.setupError) {
			errorBox(form, this.setupError);
		}

		const actions = div(form, "cryptmark-actions");
		const submit = button(actions, {
			text: i18n.t("secret.create"),
			icon: "lock",
			cta: true,
			type: "submit",
		});
		submit.disabled = this.busy;

		form.addEventListener("submit", (event) => {
			event.preventDefault();
			void this.completeSetup();
		});

		if (!this.busy && (this.focusPassword || this.isActiveView())) {
			this.focusPassword = false;
			window.requestAnimationFrame(() => {
				password.input.focus();
			});
		}
	}

	private renderError(): void {
		const i18n = this.i18n;
		const overlay = this.ensureOverlay();
		const card = div(overlay, "cryptmark-overlay-card");

		this.renderHeading(
			card,
			"alert-triangle",
			i18n.t("secret.errorTitle"),
			messageForError(i18n, this.error),
		);

		if (
			this.error instanceof CryptmarkFormatError &&
			this.error.code === "not-encrypted"
		) {
			span(card, "cryptmark-field-note", i18n.t("secret.notOurFile"));
		}

		const actions = div(card, "cryptmark-actions");
		button(actions, {
			text: i18n.t("common.retry"),
			icon: "refresh-cw",
			onClick: () => {
				if (this.file) void this.onLoadFile(this.file);
			},
		});
		button(actions, {
			text: i18n.t("secret.close"),
			onClick: () => {
				this.leaf.detach();
			},
		});
	}

	private showSaveBanner(error: unknown): void {
		this.hideSaveBanner();
		if (this.state !== "unlocked") return;
		const i18n = this.i18n;
		const banner = div(this.contentEl, "cryptmark-save-error");
		const text = span(
			banner,
			"cryptmark-error-text",
			i18n.t("secret.saveFailed", {
				message: messageForError(i18n, error),
			}),
		);
		text.setAttribute("role", "alert");
		const actions = div(banner, "cryptmark-actions");
		button(actions, {
			text: i18n.t("secret.copyText"),
			icon: "copy",
			onClick: () => {
				void copyToClipboard(this.getViewData()).then((ok) => {
					this.host.notify(
						ok ? i18n.t("common.copied") : i18n.t("notices.copyFailed"),
					);
				});
			},
		});
		button(actions, {
			text: i18n.t("secret.reloadFromDisk"),
			icon: "refresh-cw",
			onClick: () => {
				if (this.file) void this.onLoadFile(this.file);
			},
		});
		this.saveBanner = banner;
	}

	private hideSaveBanner(): void {
		this.saveBanner?.remove();
		this.saveBanner = null;
	}

	// ------------------------------------------------------------------- public

	async lockNow(): Promise<void> {
		await this.lock("manual");
	}

	refreshUi(): void {
		if (this.lockActionEl) {
			const label = this.i18n.t("secret.lockAndClose");
			this.lockActionEl.setAttribute("aria-label", label);
			this.lockActionEl.title = label;
		}
		if (this.changeActionEl) {
			const label = this.i18n.t("change.title");
			this.changeActionEl.setAttribute("aria-label", label);
			this.changeActionEl.title = label;
		}
		this.updateHeaderVisibility();
		if (this.changeOpen) this.renderChangePassword();
		if (this.state === "unlocked") this.startTimer();
		else if (this.state === "locked") this.renderLocked();
		else if (this.state === "setup") this.renderSetup();
		else if (this.state === "error") this.renderError();
	}

	remaining(): string | null {
		const ms = this.remainingMs();
		return ms === null ? null : formatRemaining(ms);
	}
}

export function normalizeHint(hint: string): string | null {
	const trimmed = hint.trim().slice(0, 200);
	return trimmed === "" ? null : trimmed;
}
