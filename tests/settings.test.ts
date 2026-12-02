import test from "node:test";
import assert from "node:assert/strict";

import {
	DEFAULT_SETTINGS,
	MAX_AUTO_LOCK_MINUTES,
	normalizeSettings,
	resolveUiLanguage,
} from "../src/settings.ts";

test("missing data produces the documented defaults", () => {
	assert.deepEqual(normalizeSettings(undefined), { ...DEFAULT_SETTINGS });
	assert.deepEqual(normalizeSettings(null), { ...DEFAULT_SETTINGS });
	assert.deepEqual(normalizeSettings({}), { ...DEFAULT_SETTINGS });
});

test("valid stored values are preserved", () => {
	const settings = normalizeSettings({
		language: "ru",
		autoLockMinutes: 10,
		lockOnWindowBlur: true,
		lockOnWindowHidden: false,
		lockOnLeave: true,
		rememberPasswords: true,
		confirmPassword: false,
		defaultFolder: "  Notes/Private  ",
		kdfIterations: 750_000,
	});
	assert.equal(settings.language, "ru");
	assert.equal(settings.autoLockMinutes, 10);
	assert.equal(settings.lockOnWindowBlur, true);
	assert.equal(settings.lockOnWindowHidden, false);
	assert.equal(settings.lockOnLeave, true);
	assert.equal(settings.rememberPasswords, true);
	assert.equal(settings.confirmPassword, false);
	assert.equal(settings.defaultFolder, "Notes/Private");
	assert.equal(settings.kdfIterations, 750_000);
});

test("numeric strings from old data files are accepted", () => {
	const settings = normalizeSettings({
		autoLockMinutes: "15",
		kdfIterations: "300000",
	});
	assert.equal(settings.autoLockMinutes, 15);
	assert.equal(settings.kdfIterations, 300_000);
});

test("out-of-range and nonsense values fall back safely", () => {
	assert.equal(
		normalizeSettings({ autoLockMinutes: -5 }).autoLockMinutes,
		0,
	);
	assert.equal(
		normalizeSettings({ autoLockMinutes: 10_000 }).autoLockMinutes,
		MAX_AUTO_LOCK_MINUTES,
	);
	assert.equal(
		normalizeSettings({ autoLockMinutes: "abc" }).autoLockMinutes,
		DEFAULT_SETTINGS.autoLockMinutes,
	);
	assert.equal(
		normalizeSettings({ kdfIterations: 1 }).kdfIterations,
		100_000,
	);
	assert.equal(
		normalizeSettings({ kdfIterations: 9_000_000 }).kdfIterations,
		2_000_000,
	);
	assert.equal(
		normalizeSettings({ language: "klingon" }).language,
		"auto",
	);
	assert.equal(
		normalizeSettings({ lockOnWindowBlur: "yes" }).lockOnWindowBlur,
		DEFAULT_SETTINGS.lockOnWindowBlur,
	);
});

test("UI language resolution respects an explicit choice", () => {
	assert.equal(resolveUiLanguage(normalizeSettings({ language: "zh" })), "zh");
	assert.equal(resolveUiLanguage(normalizeSettings({ language: "en" })), "en");
});
