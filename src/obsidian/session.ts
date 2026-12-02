/**
 * One `NoteSession` per file path. It owns the in-memory plaintext and the
 * derived key, so every open pane of the same note shares one unlock state,
 * and closing a pane cannot leave another pane showing stale data.
 *
 * Nothing is written to disk except ciphertext (and only after a
 * compare-and-swap check). Locking wipes the plaintext and the key.
 */

import type { App, TFile } from "obsidian";
import {
	CryptmarkFormatError,
	normalizePlaintext,
	parseDocument,
	serializeEncrypted,
	type EncryptedDocument,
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
import {
	NoteConflictError,
	NoteMissingError,
	readNote,
	replaceNoteContent,
} from "./write.ts";
import { messageForError } from "./error-text.ts";

export type SessionState =
	| "loading"
	| "locked"
	| "unlocked"
	| "setup"
	| "error"
	| "removed";

export type LockReason = "manual" | "idle" | "blur" | "hidden" | "all";

export interface SessionView {
	render(): void;
	refresh?(): void;
}

export interface SessionHost {
	app: App;
	settings: CryptMarkSettings;
	i18n: I18n;
	onSessionChanged(session: NoteSession): void;
	getCachedPassword(path: string): string | null;
	cachePassword(path: string, password: string): void;
	forgetPassword(path: string): void;
	onNoteRerenderRequested(path: string): void;
	notify(message: string): void;
}

export interface UnlockOutcome {
	status: "ok" | "wrong-password" | "corrupt" | "error";
	error?: unknown;
}

const MAX_HINT_CHARS = 200;

export function normalizeHint(hint: string): string | null {
	const trimmed = hint.trim().slice(0, MAX_HINT_CHARS);
	return trimmed === "" ? null : trimmed;
}

export function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export class NoteSession {
	readonly host: SessionHost;
	file: TFile;

	state: SessionState = "loading";
	document: ParsedDocument | null = null;
	raw = "";
	plaintext: string | null = null;
	error: unknown = null;
	saveError: unknown = null;
	dirtyText: string | null = null;
	/** A draft that could not be written and is kept in memory, not on screen. */
	pendingDraft: string | null = null;
	busy = false;

	readonly ready: Promise<void>;

	private keys: NoteKeys | null = null;
	private views = new Set<SessionView>();
	private timer: ReturnType<typeof setTimeout> | null = null;
	private deadline = 0;
	private failedAttempts = 0;
	private disposed = false;
	private writeChain: Promise<void> = Promise.resolve();
	private pendingLock: LockReason | null = null;
	private editingOwner: object | null = null;

	constructor(host: SessionHost, file: TFile) {
		this.host = host;
		this.file = file;
		this.ready = this.load();
	}

	get path(): string {
		return this.file.path;
	}

	get hint(): string | null {
		if (this.document?.kind === "encrypted") return this.document.hint;
		return null;
	}

	get createdAt(): string | null {
		return this.document?.createdAt ?? null;
	}

	get isUnlocked(): boolean {
		return this.state === "unlocked" && this.plaintext !== null;
	}

	get hasPendingDraft(): boolean {
		return this.pendingDraft !== null || this.dirtyText !== null;
	}

	get autoLockMinutes(): number {
		return this.host.settings.autoLockMinutes;
	}

	attach(view: SessionView): void {
		this.views.add(view);
	}

	detach(view: SessionView): void {
		this.views.delete(view);
	}

	/** Re-renders every open pane, e.g. after a language change. */
	refreshViews(): void {
		for (const view of [...this.views]) {
			try {
				if (view.refresh) {
					view.refresh();
				} else {
					view.render();
				}
			} catch (error) {
				console.error("CryptMark: panel refresh failed", error);
			}
		}
		this.host.onSessionChanged(this);
	}

	private emit(): void {
		if (this.disposed) return;
		for (const view of [...this.views]) {
			try {
				view.render();
			} catch (error) {
				console.error("CryptMark: panel render failed", error);
			}
		}
		this.host.onSessionChanged(this);
	}

	private async load(): Promise<void> {
		this.state = "loading";
		this.error = null;
		try {
			const raw = await readNote(this.host.app, this.file);
			const document = parseDocument(raw);
			this.document = document;
			this.raw = document.raw;
			this.state = document.kind === "uninitialized" ? "setup" : "locked";
		} catch (error) {
			this.error = error;
			this.document = null;
			this.state = "error";
		}
		this.emit();
	}

	async reload(): Promise<void> {
		this.stopTimer();
		if (this.dirtyText !== null) {
			this.pendingDraft = this.dirtyText;
		}
		this.keys = null;
		this.plaintext = null;
		this.dirtyText = null;
		this.saveError = null;
		this.editingOwner = null;
		await this.load();
	}

	/**
	 * Re-reads a locked note so a git pull or sync cannot leave an old
	 * ciphertext (and old hint) in memory.
	 */
	private async refreshLocked(): Promise<boolean> {
		if (this.state !== "locked") return false;
		let raw: string;
		try {
			raw = await readNote(this.host.app, this.file);
		} catch (error) {
			this.error = error;
			this.state = "error";
			this.emit();
			return true;
		}
		if (normalizeNewlines(raw) === this.raw) return false;

		try {
			const document = parseDocument(raw);
			this.document = document;
			this.raw = document.raw;
			if (document.kind !== "encrypted") {
				this.state = "setup";
			}
		} catch (error) {
			this.error = error;
			this.state = "error";
		}
		this.emit();
		return true;
	}

	async unlock(password: string, remember: boolean): Promise<UnlockOutcome> {
		if (this.state !== "locked" || this.busy) {
			return { status: "error" };
		}
		this.busy = true;
		try {
			await this.refreshLocked();
			if (this.state !== "locked") {
				return { status: "error", ...(this.error ? { error: this.error } : {}) };
			}
			const document = this.document;
			if (!document || document.kind !== "encrypted") {
				return { status: "error" };
			}

			const result = await unlockNote(password, {
				iterations: document.iterations,
				salt: document.salt,
				nonce: document.nonce,
				check: document.check,
				ciphertext: document.ciphertext,
			});

			if (!result.ok) {
				this.failedAttempts++;
				if (this.failedAttempts >= 3) {
					// Slow down guessing without punishing a first typo.
					await delay(500);
				}
				return {
					status:
						result.reason === "wrong-password"
							? "wrong-password"
							: "corrupt",
				};
			}

			this.failedAttempts = 0;
			this.keys = result.keys;
			this.plaintext = normalizePlaintext(result.text);
			this.document = document;
			this.state = "unlocked";
			this.error = null;
			this.saveError = null;
			if (this.pendingDraft !== null) {
				// A previous lock could not save this text. Restore it as a
				// draft so the user can see, copy or retry it.
				this.dirtyText = this.pendingDraft;
				this.pendingDraft = null;
			}
			if (remember) {
				this.host.cachePassword(this.path, password);
			}
			if (this.pendingLock !== null) {
				const reason = this.pendingLock;
				this.pendingLock = null;
				await this.lock(reason);
			} else {
				this.startTimer();
			}
			return { status: "ok" };
		} catch (error) {
			this.error = error;
			return { status: "error", error };
		} finally {
			this.busy = false;
			if (this.state !== "unlocked") {
				this.pendingLock = null;
			}
			this.emit();
		}
	}

	/**
	 * Encrypts the first content of a newly created note. `plaintext` is what
	 * the user will see once the note is set up; for a brand-new note it is
	 * empty and the panel switches straight to editing.
	 */
	async completeSetup(
		password: string,
		hint: string,
		plaintext: string,
	): Promise<void> {
		if (this.state !== "setup" || this.busy) return;
		this.busy = true;
		try {
			await this.enqueueWrite(async () => {
				const empty = this.document;
				if (!empty || empty.kind !== "uninitialized") {
					throw new Error("Note is not waiting for a password");
				}
				const normalized = normalizePlaintext(plaintext);
				const created = await createNote(password, normalized, {
					iterations: this.host.settings.kdfIterations,
				});
				const raw = serializeEncrypted({
					...created.payload,
					hint: normalizeHint(hint),
					createdAt: empty.createdAt ?? new Date().toISOString(),
				});
				// Validate before writing: the parser is the authority on what
				// this plugin can open again (size limits included).
				const document = parseDocument(raw);
				if (document.kind !== "encrypted") {
					throw new Error("Failed to build the encrypted note");
				}
				await replaceNoteContent(
					this.host.app,
					this.file,
					this.raw,
					raw,
				);
				this.document = document;
				this.raw = document.raw;
				this.plaintext = normalized;
				this.keys = created.keys;
				this.state = "unlocked";
				this.error = null;
				this.startTimer();
			});
			if (this.pendingLock !== null) {
				const reason = this.pendingLock;
				this.pendingLock = null;
				await this.lock(reason);
			}
		} catch (error) {
			this.saveError = error;
			throw error;
		} finally {
			this.busy = false;
			this.pendingLock = null;
			this.emit();
		}
	}

	async save(text: string, options: { silent?: boolean } = {}): Promise<void> {
		if (this.state !== "unlocked" || !this.keys) {
			throw new Error("Note is locked");
		}
		const normalized = normalizePlaintext(text);
		await this.enqueueWrite(async () => {
			const keys = this.keys;
			const document = this.document;
			if (!keys || !document || document.kind !== "encrypted") {
				throw new Error("Note is locked");
			}
			const { nonce, ciphertext } = await encryptWithKeys(
				keys,
				normalized,
			);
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
				throw new Error("Failed to build the encrypted note");
			}
			await replaceNoteContent(this.host.app, this.file, this.raw, raw);
			this.document = parsed;
			this.raw = parsed.raw;
			this.plaintext = normalized;
			// Only clear the draft that was actually written. Text typed while
			// the write was in flight stays dirty and will be saved next.
			if (this.dirtyText === normalized) {
				this.dirtyText = null;
			}
			this.pendingDraft = null;
			this.saveError = null;
		});
		if (!options.silent) {
			this.emit();
		}
	}

	async changePassword(newPassword: string, hint: string): Promise<void> {
		if (this.state !== "unlocked" || !this.plaintext) {
			throw new Error("Note is locked");
		}
		const text = this.plaintext;
		await this.enqueueWrite(async () => {
			const document = this.document;
			if (!document || document.kind !== "encrypted") {
				throw new Error("Note is locked");
			}
			const created = await createNote(newPassword, text, {
				iterations: this.host.settings.kdfIterations,
			});
			const raw = serializeEncrypted({
				...created.payload,
				hint: normalizeHint(hint),
				createdAt: document.createdAt,
			});
			const parsed = parseDocument(raw);
			if (parsed.kind !== "encrypted") {
				throw new Error("Failed to build the encrypted note");
			}
			await replaceNoteContent(this.host.app, this.file, this.raw, raw);
			this.document = parsed;
			this.raw = parsed.raw;
			this.keys = created.keys;
			this.saveError = null;
		});
		this.host.forgetPassword(this.path);
		this.emit();
	}

	async removeEncryption(): Promise<void> {
		if (this.state !== "unlocked" || this.plaintext === null) {
			throw new Error("Note is locked");
		}
		const text = this.plaintext;
		await this.enqueueWrite(async () => {
			const next = text.endsWith("\n") ? text : `${text}\n`;
			await replaceNoteContent(
				this.host.app,
				this.file,
				this.raw,
				next,
			);
			this.raw = next;
			this.state = "removed";
			this.plaintext = null;
			this.keys = null;
			this.dirtyText = null;
			this.stopTimer();
		});
		this.host.forgetPassword(this.path);
		this.emit();
		this.host.onNoteRerenderRequested(this.path);
	}

	setDirty(text: string | null): void {
		this.dirtyText = text === null ? null : normalizePlaintext(text);
	}

	/**
	 * Only one pane may have the inline editor open for a note. Without this,
	 * two panes would silently overwrite each other's drafts.
	 */
	beginEdit(owner: object): boolean {
		if (this.editingOwner !== null && this.editingOwner !== owner) {
			return false;
		}
		this.editingOwner = owner;
		return true;
	}

	endEdit(owner: object): void {
		if (this.editingOwner === owner) {
			this.editingOwner = null;
		}
	}

	isEditedByOther(owner: object): boolean {
		return this.editingOwner !== null && this.editingOwner !== owner;
	}

	/**
	 * Saves the current draft without changing state. Used on window blur and
	 * before the app is hidden, so a short autosave debounce cannot lose text.
	 */
	async flushDraft(): Promise<void> {
		if (this.state !== "unlocked" || this.dirtyText === null) return;
		try {
			await this.save(this.dirtyText);
		} catch (error) {
			this.saveError = error;
			this.emit();
		}
	}

	discardPendingDraft(): void {
		this.pendingDraft = null;
		this.dirtyText = null;
		this.saveError = null;
		this.emit();
	}

	/** Called when a lock is requested while an unlock is still running. */
	requestLock(reason: LockReason): void {
		if (this.state === "unlocked") {
			void this.lock(reason);
			return;
		}
		if (this.busy) this.pendingLock = reason;
	}

	async lock(reason: LockReason = "manual"): Promise<boolean> {
		if (this.state !== "unlocked") return false;

		let failure: unknown = null;
		if (this.dirtyText !== null) {
			const draft = this.dirtyText;
			try {
				await this.save(draft, { silent: true });
			} catch (error) {
				failure = error;
				// Keep the text in memory even though it could not be written.
				this.pendingDraft = draft;
			}
		}
		if (this.dirtyText !== null && failure === null) {
			// Keystrokes arrived while the save was in flight: hide the note
			// anyway, but keep the newer draft for the next unlock.
			this.pendingDraft = this.dirtyText;
		}

		if (reason === "manual" || reason === "all") {
			this.host.forgetPassword(this.path);
		}

		this.editingOwner = null;
		this.saveError = failure;
		this.wipeSensitive(failure === null);
		this.state = "locked";
		this.deadline = 0;
		this.stopTimer();
		this.emit();

		if (failure !== null) {
			this.host.notify(
				this.host.i18n.t("notices.lockSaveFailed", {
					message: messageForError(this.host.i18n, failure),
				}),
			);
		}
		return true;
	}

	private wipeSensitive(clearError: boolean): void {
		this.plaintext = null;
		this.keys = null;
		this.dirtyText = null;
		if (clearError) this.saveError = null;
	}

	stopTimer(): void {
		if (this.timer !== null) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		this.deadline = 0;
	}

	startTimer(): void {
		this.stopTimer();
		const minutes = this.autoLockMinutes;
		if (this.state !== "unlocked" || minutes <= 0) return;
		const ms = minutes * 60_000;
		this.deadline = Date.now() + ms;
		this.timer = setTimeout(() => {
			this.timer = null;
			void this.handleIdle();
		}, ms);
	}

	private async handleIdle(): Promise<void> {
		if (this.state !== "unlocked") return;
		await this.lock("idle");
	}

	touch(): void {
		if (this.state !== "unlocked") return;
		if (this.autoLockMinutes <= 0) return;
		const ms = this.autoLockMinutes * 60_000;
		const next = Date.now() + ms;
		if (next - this.deadline < 1000) return;
		this.deadline = next;
		if (this.timer !== null) clearTimeout(this.timer);
		this.timer = setTimeout(() => {
			this.timer = null;
			void this.handleIdle();
		}, ms);
	}

	/** Milliseconds until auto-lock, or null when auto-lock is disabled. */
	remainingMs(): number | null {
		if (this.state !== "unlocked" || this.autoLockMinutes <= 0) return null;
		return Math.max(0, this.deadline - Date.now());
	}

	dispose(): void {
		this.stopTimer();
		this.pendingDraft = null;
		this.pendingLock = null;
		this.editingOwner = null;
		this.wipeSensitive(true);
		this.document = null;
		this.raw = "";
		// Render an error state first, so a panel that outlives the file (for
		// example a deleted note) cannot keep showing decrypted text.
		this.state = "error";
		this.error = new NoteMissingError(this.path);
		this.emit();
		this.disposed = true;
		this.views.clear();
	}

	private enqueueWrite<T>(operation: () => Promise<T>): Promise<T> {
		const run = this.writeChain.then(operation, operation);
		this.writeChain = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}
}

export { NoteConflictError, NoteMissingError, CryptmarkFormatError };
export type { EncryptedDocument };
