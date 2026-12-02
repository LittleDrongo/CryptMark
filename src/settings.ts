import type { Language, LanguageSetting } from "./i18n/index.ts";
import { isLanguageSetting, resolveLanguage } from "./i18n/index.ts";

export interface CryptMarkSettings {
	language: LanguageSetting;
	autoLockMinutes: number;
	lockOnWindowBlur: boolean;
	lockOnWindowHidden: boolean;
	lockOnLeave: boolean;
	rememberPasswords: boolean;
	confirmPassword: boolean;
	defaultFolder: string;
	kdfIterations: number;
}

export const DEFAULT_SETTINGS: Readonly<CryptMarkSettings> = Object.freeze({
	language: "auto" as LanguageSetting,
	autoLockMinutes: 1,
	lockOnWindowBlur: false,
	lockOnWindowHidden: true,
	lockOnLeave: false,
	rememberPasswords: false,
	confirmPassword: true,
	defaultFolder: "",
	kdfIterations: 600_000,
});

export const MIN_AUTO_LOCK_MINUTES = 0;
export const MAX_AUTO_LOCK_MINUTES = 240;

/** Accepts whatever `loadData()` returns and produces a valid settings object. */
export function normalizeSettings(input: unknown): CryptMarkSettings {
	const raw =
		typeof input === "object" && input !== null
			? (input as Record<string, unknown>)
			: {};

	const language: LanguageSetting = isLanguageSetting(raw.language)
		? raw.language
		: DEFAULT_SETTINGS.language;

	const autoLockMinutes = clampNumber(
		raw.autoLockMinutes,
		MIN_AUTO_LOCK_MINUTES,
		MAX_AUTO_LOCK_MINUTES,
		DEFAULT_SETTINGS.autoLockMinutes,
	);

	const kdfIterations = clampNumber(
		raw.kdfIterations,
		100_000,
		2_000_000,
		DEFAULT_SETTINGS.kdfIterations,
	);

	return {
		language,
		autoLockMinutes,
		lockOnWindowBlur:
			typeof raw.lockOnWindowBlur === "boolean"
				? raw.lockOnWindowBlur
				: DEFAULT_SETTINGS.lockOnWindowBlur,
		lockOnWindowHidden:
			typeof raw.lockOnWindowHidden === "boolean"
				? raw.lockOnWindowHidden
				: DEFAULT_SETTINGS.lockOnWindowHidden,
		lockOnLeave:
			typeof raw.lockOnLeave === "boolean"
				? raw.lockOnLeave
				: DEFAULT_SETTINGS.lockOnLeave,
		rememberPasswords:
			typeof raw.rememberPasswords === "boolean"
				? raw.rememberPasswords
				: DEFAULT_SETTINGS.rememberPasswords,
		confirmPassword:
			typeof raw.confirmPassword === "boolean"
				? raw.confirmPassword
				: DEFAULT_SETTINGS.confirmPassword,
		defaultFolder:
			typeof raw.defaultFolder === "string"
				? raw.defaultFolder.trim()
				: DEFAULT_SETTINGS.defaultFolder,
		kdfIterations: Math.round(kdfIterations),
	};
}

function clampNumber(
	value: unknown,
	min: number,
	max: number,
	fallback: number,
): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		if (typeof value === "string" && value.trim() !== "") {
			const parsed = Number(value);
			if (Number.isFinite(parsed)) return clampNumber(parsed, min, max, fallback);
		}
		return fallback;
	}
	return Math.min(max, Math.max(min, value));
}

export function resolveUiLanguage(
	settings: CryptMarkSettings,
): Language {
	return resolveLanguage(settings.language);
}
