/**
 * Localisation. English defines the contract; RU and ZH are checked against
 * it structurally at compile time (and by tests at runtime).
 */

import { en } from "./en.ts";
import { ru } from "./ru.ts";
import { zh } from "./zh.ts";

export type Language = "en" | "ru" | "zh";
export type LanguageSetting = "auto" | Language;

export type Messages = Wide<typeof en>;

type Wide<T> = T extends string ? string : { [K in keyof T]: Wide<T[K]> };

type Leaves<T> = {
	[K in keyof T & string]: T[K] extends string
		? K
		: `${K}.${Leaves<T[K]>}`;
}[keyof T & string];

export type MessageKey = Leaves<Messages>;

export const LANGUAGES: readonly Language[] = ["en", "ru", "zh"];

export const MESSAGES: Record<Language, Messages> = { en, ru, zh };

function lookup(messages: Messages, key: string): string | undefined {
	let value: unknown = messages;
	for (const part of key.split(".")) {
		if (typeof value !== "object" || value === null) return undefined;
		value = (value as Record<string, unknown>)[part];
	}
	return typeof value === "string" ? value : undefined;
}

function interpolate(
	template: string,
	params: Record<string, string | number> | undefined,
): string {
	if (!params) return template;
	return template.replace(/\{(\w+)\}/g, (match, name: string) => {
		const value = params[name];
		return value === undefined ? match : String(value);
	});
}

export class I18n {
	language: Language;
	private messages: Messages;

	constructor(language: Language = "en") {
		this.language = language;
		this.messages = MESSAGES[language];
	}

	setLanguage(language: Language): void {
		this.language = language;
		this.messages = MESSAGES[language];
	}

	t(
		key: MessageKey,
		params?: Record<string, string | number>,
	): string {
		const value =
			lookup(this.messages, key) ?? lookup(MESSAGES.en, key) ?? key;
		return interpolate(value, params);
	}
}

/** Maps a 1..4 strength score to its localised label. */
export function strengthLabelKey(
	strength: 1 | 2 | 3 | 4,
): MessageKey {
	switch (strength) {
		case 1:
			return "setup.strength.weak";
		case 2:
			return "setup.strength.fair";
		case 3:
			return "setup.strength.good";
		case 4:
			return "setup.strength.strong";
	}
}

export function isLanguage(value: unknown): value is Language {
	return (
		typeof value === "string" &&
		(LANGUAGES as readonly string[]).includes(value)
	);
}

export function isLanguageSetting(value: unknown): value is LanguageSetting {
	return value === "auto" || isLanguage(value);
}

/**
 * Obsidian stores its UI language in localStorage. `navigator.language` and
 * moment are fallbacks for older versions and unusual setups.
 */
export function detectLanguage(): Language {
	let candidates: string[] = [];
	try {
		if (typeof window !== "undefined") {
			const stored = window.localStorage.getItem("language");
			if (stored) candidates.push(stored);
			const moment = (
				window as unknown as {
					moment?: { locale?: () => string };
				}
			).moment;
			const locale = moment?.locale?.();
			if (locale) candidates.push(locale);
		}
	} catch {
		// localStorage can throw in restricted contexts; fall through.
	}
	try {
		if (typeof navigator !== "undefined" && navigator.language) {
			candidates.push(navigator.language);
		}
	} catch {
		// ignore
	}

	for (const candidate of candidates) {
		if (/^ru\b/i.test(candidate)) return "ru";
		if (/^zh\b/i.test(candidate)) return "zh";
		if (/^en\b/i.test(candidate)) return "en";
	}
	return "en";
}

export function resolveLanguage(setting: LanguageSetting): Language {
	return setting === "auto" ? detectLanguage() : setting;
}

/** Endonym shown in the language dropdown. */
export function languageName(language: Language): string {
	switch (language) {
		case "ru":
			return "Русский";
		case "zh":
			return "中文";
		case "en":
			return "English";
	}
}

export { en, ru, zh };
