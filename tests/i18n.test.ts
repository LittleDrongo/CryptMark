import test from "node:test";
import assert from "node:assert/strict";

import {
	I18n,
	LANGUAGES,
	MESSAGES,
	detectLanguage,
	strengthLabelKey,
	type Language,
	type Messages,
} from "../src/i18n/index.ts";

function flatten(value: unknown, prefix = ""): Map<string, string> {
	const result = new Map<string, string>();
	if (typeof value !== "object" || value === null) return result;
	for (const [key, child] of Object.entries(value)) {
		const path = prefix === "" ? key : `${prefix}.${key}`;
		if (typeof child === "string") {
			result.set(path, child);
		} else {
			for (const [nestedKey, nestedValue] of flatten(child, path)) {
				result.set(nestedKey, nestedValue);
			}
		}
	}
	return result;
}

function placeholders(value: string): string[] {
	return [...value.matchAll(/\{(\w+)\}/g)]
		.map((match) => match[1] ?? "")
		.sort();
}

const reference = flatten(MESSAGES.en);

test("every locale has exactly the English key set", () => {
	for (const language of LANGUAGES) {
		const messages = flatten(MESSAGES[language]);
		const missing = [...reference.keys()].filter((key) => !messages.has(key));
		const extra = [...messages.keys()].filter((key) => !reference.has(key));
		assert.deepEqual(missing, [], `${language} is missing keys`);
		assert.deepEqual(extra, [], `${language} has extra keys`);
	}
});

test("no translation is empty and placeholders match English", () => {
	for (const language of LANGUAGES) {
		const messages = flatten(MESSAGES[language]);
		for (const [key, value] of messages) {
			assert.ok(value.trim().length > 0, `${language}.${key} is empty`);
			assert.deepEqual(
				placeholders(value),
				placeholders(reference.get(key) ?? ""),
				`${language}.${key} placeholders differ`,
			);
		}
	}
});

test("the interface actually translates", () => {
	const i18n = new I18n("ru");
	assert.equal(i18n.t("panel.unlock"), "Открыть");
	i18n.setLanguage("zh");
	assert.equal(i18n.t("panel.unlock"), "解锁");
	i18n.setLanguage("en");
	assert.equal(i18n.t("panel.unlock"), "Unlock");
});

test("interpolation fills named parameters and leaves unknown ones", () => {
	const i18n = new I18n("en");
	assert.equal(
		i18n.t("setup.tooShort", { count: 4 }),
		"Use at least 4 characters.",
	);
	assert.equal(
		i18n.t("panel.hint", { hint: "my cat" }),
		"Hint: my cat",
	);
	assert.equal(
		i18n.t("notices.lockedAll", { count: 2, extra: 1 }),
		"Locked notes: 2.",
	);
});

test("strength labels map to translated strings", () => {
	const i18n = new I18n("zh");
	for (const score of [1, 2, 3, 4] as const) {
		const key = strengthLabelKey(score);
		assert.notEqual(i18n.t(key), "");
	}
	assert.equal(strengthLabelKey(1), "setup.strength.weak");
	assert.equal(strengthLabelKey(4), "setup.strength.strong");
});

test("detected language is always supported", () => {
	assert.ok(LANGUAGES.includes(detectLanguage()));
});

test("locale objects are structurally complete at runtime too", () => {
	for (const language of LANGUAGES) {
		const messages: Messages = MESSAGES[language];
		assert.equal(typeof messages.panel.unlock, "string");
		assert.equal(typeof messages.errors.wrongPassword, "string");
	}
	const languages: readonly Language[] = LANGUAGES;
	assert.deepEqual([...languages], ["en", "ru", "zh"]);
});
