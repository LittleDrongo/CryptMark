import { PluginSettingTab, Setting } from "obsidian";
import type CryptMarkPlugin from "../main.ts";
import type { MessageKey } from "../i18n/index.ts";
import {
	LANGUAGES,
	detectLanguage,
	isLanguageSetting,
	languageName,
} from "../i18n/index.ts";
import {
	MAX_AUTO_LOCK_MINUTES,
	MIN_AUTO_LOCK_MINUTES,
} from "../settings.ts";
import { clear, createEl } from "./dom.ts";

export class CryptMarkSettingTab extends PluginSettingTab {
	private readonly pluginRef: CryptMarkPlugin;

	constructor(plugin: CryptMarkPlugin) {
		super(plugin.app, plugin);
		this.pluginRef = plugin;
	}

	override display(): void {
		const plugin = this.pluginRef;
		const t = (
			key: MessageKey,
			params?: Record<string, string | number>,
		): string => plugin.i18n.t(key, params);

		const { containerEl } = this;
		clear(containerEl);
		containerEl.appendChild(createEl("h2", { text: t("settings.title") }));

		new Setting(containerEl)
			.setName(t("settings.language.name"))
			.setDesc(t("settings.language.desc"))
			.addDropdown((dropdown) => {
				dropdown.addOption(
					"auto",
					t("settings.language.auto", {
						language: languageName(detectLanguage()),
					}),
				);
				for (const language of LANGUAGES) {
					dropdown.addOption(language, languageName(language));
				}
				dropdown.setValue(plugin.settings.language);
				dropdown.onChange(async (value) => {
					if (!isLanguageSetting(value)) return;
					plugin.settings.language = value;
					await plugin.saveSettings();
					await plugin.applySettings();
					this.display();
				});
			});

		containerEl.appendChild(
			createEl("h3", { text: t("settings.security") }),
		);

		new Setting(containerEl)
			.setName(t("settings.autoLock.name"))
			.setDesc(t("settings.autoLock.desc"))
			.addText((text) => {
				text.inputEl.type = "number";
				text.inputEl.min = String(MIN_AUTO_LOCK_MINUTES);
				text.inputEl.max = String(MAX_AUTO_LOCK_MINUTES);
				text.inputEl.step = "1";
				text.inputEl.classList.add("cryptmark-number-input");
				text.setValue(String(plugin.settings.autoLockMinutes));
				text.onChange(async (value) => {
					const parsed = Number(value);
					if (!Number.isFinite(parsed)) return;
					plugin.settings.autoLockMinutes = Math.round(
						Math.min(
							MAX_AUTO_LOCK_MINUTES,
							Math.max(MIN_AUTO_LOCK_MINUTES, parsed),
						),
					);
					await plugin.saveSettings();
				});
			});

		new Setting(containerEl)
			.setName(t("settings.lockOnLeave.name"))
			.setDesc(t("settings.lockOnLeave.desc"))
			.addToggle((toggle) => {
				toggle
					.setValue(plugin.settings.lockOnLeave)
					.onChange(async (value) => {
						plugin.settings.lockOnLeave = value;
						await plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName(t("settings.lockOnBlur.name"))
			.setDesc(t("settings.lockOnBlur.desc"))
			.addToggle((toggle) => {
				toggle
					.setValue(plugin.settings.lockOnWindowBlur)
					.onChange(async (value) => {
						plugin.settings.lockOnWindowBlur = value;
						await plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName(t("settings.lockOnHidden.name"))
			.setDesc(t("settings.lockOnHidden.desc"))
			.addToggle((toggle) => {
				toggle
					.setValue(plugin.settings.lockOnWindowHidden)
					.onChange(async (value) => {
						plugin.settings.lockOnWindowHidden = value;
						await plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName(t("settings.confirm.name"))
			.setDesc(t("settings.confirm.desc"))
			.addToggle((toggle) => {
				toggle
					.setValue(plugin.settings.confirmPassword)
					.onChange(async (value) => {
						plugin.settings.confirmPassword = value;
						await plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName(t("settings.iterations.name"))
			.setDesc(t("settings.iterations.desc"))
			.addText((text) => {
				text.inputEl.type = "number";
				text.inputEl.min = "100000";
				text.inputEl.max = "2000000";
				text.inputEl.step = "50000";
				text.inputEl.classList.add("cryptmark-number-input");
				text.setValue(String(plugin.settings.kdfIterations));
				text.onChange(async (value) => {
					const parsed = Number(value);
					if (!Number.isFinite(parsed)) return;
					plugin.settings.kdfIterations = Math.round(
						Math.min(2_000_000, Math.max(100_000, parsed)),
					);
					await plugin.saveSettings();
				});
			});

		containerEl.appendChild(createEl("h3", { text: t("settings.notes") }));

		new Setting(containerEl)
			.setName(t("settings.folder.name"))
			.setDesc(t("settings.folder.desc"))
			.addText((text) => {
				text
					.setPlaceholder("Notes/Private")
					.setValue(plugin.settings.defaultFolder)
					.onChange(async (value) => {
						plugin.settings.defaultFolder = value.trim();
						await plugin.saveSettings();
					});
			});

		containerEl.appendChild(createEl("h3", { text: t("settings.about") }));

		new Setting(containerEl)
			.setName(`CryptMark ${plugin.manifest.version}`)
			.setDesc(t("settings.aboutText", { version: plugin.manifest.version }))
			.addButton((button) => {
				button
					.setButtonText(t("settings.lockAllNow"))
					.setIcon("lock")
					.onClick(() => {
						void plugin.lockAll();
					});
			});
	}
}
