/**
 * Compare-and-swap writes.
 *
 * Every write checks that the file on disk is still exactly what the plugin
 * last read. If git, Obsidian Sync or another editor changed it in the
 * meantime, the write is refused instead of overwriting newer content. This is
 * the main safety net against the "it broke my note" class of bugs.
 */

import type { App, TFile } from "obsidian";
import { normalizeNewlines } from "../core/bytes.ts";

export class NoteConflictError extends Error {
	readonly path: string;

	constructor(path: string) {
		super(`Note changed on disk: ${path}`);
		this.name = "NoteConflictError";
		this.path = path;
	}
}

export class NoteMissingError extends Error {
	readonly path: string;

	constructor(path: string) {
		super(`Note no longer exists: ${path}`);
		this.name = "NoteMissingError";
		this.path = path;
	}
}

function exists(app: App, path: string): boolean {
	return app.vault.getAbstractFileByPath(path) !== null;
}

export async function readNote(app: App, file: TFile): Promise<string> {
	if (!exists(app, file.path)) {
		throw new NoteMissingError(file.path);
	}
	const data = await app.vault.read(file);
	return normalizeNewlines(data);
}

/**
 * Replaces `file` with `nextRaw` only when its current content equals
 * `expectedRaw` (after newline normalisation).
 */
export async function replaceNoteContent(
	app: App,
	file: TFile,
	expectedRaw: string,
	nextRaw: string,
): Promise<void> {
	if (!exists(app, file.path)) {
		throw new NoteMissingError(file.path);
	}

	let conflict = false;
	try {
		await app.vault.process(file, (current) => {
			if (normalizeNewlines(current) !== expectedRaw) {
				conflict = true;
				return current;
			}
			return nextRaw;
		});
	} catch (error) {
		if (!exists(app, file.path)) {
			throw new NoteMissingError(file.path);
		}
		throw error;
	}

	if (conflict) {
		throw new NoteConflictError(file.path);
	}
}
