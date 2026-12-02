import type { App, TFile } from "obsidian";

import { NoteSession, type SessionHost } from "../../src/obsidian/session.ts";
import { serializeEmpty, parseDocument } from "../../src/core/format.ts";
import type { CryptMarkSettings } from "../../src/settings.ts";
import { DEFAULT_SETTINGS } from "../../src/settings.ts";
import { I18n } from "../../src/i18n/index.ts";

export const PATH = "Notes/secret.md";

interface FakeFile {
	path: string;
	extension: string;
}

export class FakeVault {
	readonly files = new Map<string, string>();

	getAbstractFileByPath(path: string): FakeFile | null {
		return this.files.has(path) ? { path, extension: "md" } : null;
	}

	async read(file: TFile): Promise<string> {
		const value = this.files.get(file.path);
		if (value === undefined) throw new Error("File not found");
		return value;
	}

	async process(
		file: TFile,
		fn: (data: string) => string,
	): Promise<string> {
		const current = await this.read(file);
		const next = fn(current);
		if (next !== current) this.files.set(file.path, next);
		return next;
	}

	async modify(file: TFile, data: string): Promise<void> {
		this.files.set(file.path, data);
	}
}

export interface Harness {
	app: App;
	vault: FakeVault;
	file: TFile;
	settings: CryptMarkSettings;
	cache: Map<string, string>;
	host: SessionHost;
}

export function harness(initial = serializeEmpty("2026-12-02T18:00:00.000Z")): Harness {
	const vault = new FakeVault();
	vault.files.set(PATH, initial);
	const file = { path: PATH, extension: "md" } as unknown as TFile;
	const cache = new Map<string, string>();
	const settings: CryptMarkSettings = {
		...DEFAULT_SETTINGS,
		autoLockMinutes: 0,
		kdfIterations: 100_000,
	};
	const host: SessionHost = {
		app: { vault } as unknown as App,
		settings,
		i18n: new I18n("en"),
		onSessionChanged: () => undefined,
		getCachedPassword: (path) => cache.get(path) ?? null,
		cachePassword: (path, password) => {
			cache.set(path, password);
		},
		forgetPassword: (path) => {
			cache.delete(path);
		},
		onNoteRerenderRequested: () => undefined,
		notify: () => undefined,
	};
	return { app: host.app, vault, file, settings, cache, host };
}

export async function open(h: Harness): Promise<NoteSession> {
	const session = new NoteSession(h.host, h.file);
	await session.ready;
	return session;
}

export function currentRaw(h: Harness): string {
	const raw = h.vault.files.get(PATH);
	if (raw === undefined) throw new Error("fake note missing");
	return raw;
}

/** Decrypts whatever is currently stored, the way a fresh Obsidian start would. */
export async function readPlaintext(h: Harness, password: string): Promise<string> {
	const parsed = parseDocument(currentRaw(h));
	if (parsed.kind !== "encrypted") throw new Error("not encrypted");
	const session = new NoteSession(h.host, h.file);
	await session.ready;
	const outcome = await session.unlock(password, false);
	if (outcome.status !== "ok") {
		session.dispose();
		throw new Error(`unlock failed: ${outcome.status}`);
	}
	const text = session.plaintext ?? "";
	session.dispose();
	return text;
}
