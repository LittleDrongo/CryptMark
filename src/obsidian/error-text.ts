import type { I18n, MessageKey } from "../i18n/index.ts";
import { CryptmarkFormatError } from "../core/format.ts";
import { NoteConflictError, NoteMissingError } from "./write.ts";

const FORMAT_ERROR_KEYS: Record<string, MessageKey> = {
	"not-encrypted": "errors.notEncrypted",
	"unsupported-version": "errors.unsupportedVersion",
	"bad-header": "errors.badHeader",
	"bad-field": "errors.badField",
	"corrupt-payload": "errors.corruptPayload",
	"foreign-content": "errors.foreignContent",
	"conflict-markers": "errors.conflictMarkers",
	"empty-file": "errors.emptyFile",
	"too-large": "errors.tooLarge",
};

export function messageForError(i18n: I18n, error: unknown): string {
	if (error instanceof NoteConflictError) {
		return i18n.t("errors.fileChanged");
	}
	if (error instanceof NoteMissingError) {
		return i18n.t("errors.fileMissing");
	}
	if (error instanceof CryptmarkFormatError) {
		const key = FORMAT_ERROR_KEYS[error.code];
		if (key) {
			if (error.code === "unsupported-version") {
				return i18n.t(key, { version: error.details.version ?? "?" });
			}
			if (error.code === "bad-field") {
				return i18n.t(key, { field: error.details.field ?? "?" });
			}
			return i18n.t(key);
		}
	}
	if (error instanceof Error && error.message) {
		return error.message;
	}
	return String(error);
}

/**
 * A longer, copyable diagnostic report. Contains no decrypted text and no
 * password; only the file path, the error and the format metadata.
 */
export function diagnosticsFor(
	path: string,
	error: unknown,
	extra: Record<string, string> = {},
): string {
	const lines = [
		"CryptMark diagnostics",
		`file: ${path}`,
		`error: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
	];
	if (error instanceof CryptmarkFormatError) {
		lines.push(`code: ${error.code}`);
		if (error.details.field) lines.push(`field: ${error.details.field}`);
		if (error.details.version !== undefined) {
			lines.push(`version: ${String(error.details.version)}`);
		}
	}
	for (const [key, value] of Object.entries(extra)) {
		lines.push(`${key}: ${value}`);
	}
	return lines.join("\n");
}
