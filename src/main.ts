/**
 * CryptMark: native Markdown editing for encrypted `.secret` files.
 *
 * Each `.secret` file is opened by a `MarkdownView` subclass (see
 * `src/secret/secret-view.ts`) that shows a password form in the note pane and
 * then hands the decrypted text to Obsidian's own editor. The file on disk is
 * always CryptMark ciphertext.
 */

import {
	Notice,
	Plugin,
	TFile,
	TFolder,
	normalizePath,
} from "obsidian";
import { I18n, resolveLanguage } from "./i18n/index.ts";
import {
	DEFAULT_SETTINGS,
	normalizeSettings,
	resolveUiLanguage,
	type CryptMarkSettings,
} from "./settings.ts";
import { serializeEmpty } from "./core/format.ts";
import {
	SECRET_EXTENSION,
	SECRET_VIEW_TYPE,
	SecretView,
} from "./secret/secret-view.ts";
import { CryptMarkSettingTab } from "./obsidian/settings-tab.ts";
import { div, icon } from "./obsidian/dom.ts";
import { messageForError } from "./obsidian/error-text.ts";

export default class CryptMarkPlugin extends Plugin {
	override settings: CryptMarkSettings = { ...DEFAULT_SETTINGS };
	i18n!: I18n;

	private statusBarEl: HTMLElement | null = null;
	private statusBarTextEl: HTMLElement | null = null;
	private readonly ribbonEls: HTMLElement[] = [];
	private commandsRegistered = false;

	private static readonly COMMAND_IDS = [
		"create-secret",
		"lock-all-secrets",
		"change-secret-password",
	] as const;

	override async onload(): Promise<void> {
		this.settings = normalizeSettings(await this.loadData());
		this.i18n = new I18n(resolveUiLanguage(this.settings));

		this.addSettingTab(new CryptMarkSettingTab(this));

		this.registerView(
			SECRET_VIEW_TYPE,
			(leaf) => new SecretView(leaf, this),
		);
		this.registerExtensions([SECRET_EXTENSION], SECRET_VIEW_TYPE);

		this.ribbonEls.push(
			this.addRibbonIcon(
				"file-lock-2",
				this.i18n.t("commands.createRibbon"),
				() => {
					void this.createSecret();
				},
			),
		);
		this.ribbonEls.push(
			this.addRibbonIcon("lock", this.i18n.t("commands.lockAll"), () => {
				void this.lockAll();
			}),
		);

		this.registerCommands();

		this.statusBarEl = this.addStatusBarItem();
		this.statusBarEl.classList.add("cryptmark-status-bar");
		this.statusBarEl.setAttribute("aria-label", this.i18n.t("commands.lockAll"));
		const statusIcon = div(this.statusBarEl, "cryptmark-status-icon");
		icon(statusIcon, "lock");
		this.statusBarTextEl = div(this.statusBarEl, "cryptmark-status-text");
		this.statusBarEl.addEventListener("click", () => {
			void this.lockAll();
		});
		this.refreshStatusBar();

		this.registerEvent(
			this.app.workspace.on("file-menu", (menu, file) => {
				if (file instanceof TFolder) {
					menu.addItem((item) =>
						item
							.setTitle(this.i18n.t("commands.create"))
							.setIcon("file-lock-2")
							.onClick(() => {
								void this.createSecret(file.path);
							}),
					);
				}
			}),
		);

		this.registerDomEvent(window, "blur", () => {
			if (!this.settings.lockOnWindowBlur) return;
			void this.lockAllSilent();
		});
		this.registerDomEvent(document, "visibilitychange", () => {
			if (!this.settings.lockOnWindowHidden || !document.hidden) return;
			void this.lockAllSilent();
		});

		const activity = (): void => this.noteActivity();
		this.registerDomEvent(window, "keydown", activity, true);
		this.registerDomEvent(window, "pointerdown", activity, true);
		this.registerDomEvent(window, "wheel", activity, true);
		this.registerEvent(
			this.app.workspace.on("active-leaf-change", (leaf) => {
				this.noteActivity();
				if (!this.settings.lockOnLeave) return;
				for (const view of this.getSecretViews()) {
					if (view.leaf !== leaf && view.isUnlocked) {
						void view.lockNow();
					}
				}
			}),
		);

		this.updateLocalizedChrome();
	}

	override onunload(): void {
		for (const view of this.getSecretViews()) {
			void view.lockNow();
		}
		this.app.workspace.detachLeavesOfType(SECRET_VIEW_TYPE);
	}

	// ------------------------------------------------------------- settings

	private registerCommands(): void {
		if (this.commandsRegistered) {
			for (const id of CryptMarkPlugin.COMMAND_IDS) {
				this.removeCommand(id);
			}
		}
		this.commandsRegistered = true;
		this.addCommand({
			id: "create-secret",
			name: this.i18n.t("commands.create"),
			icon: "file-lock-2",
			callback: () => {
				void this.createSecret();
			},
		});
		this.addCommand({
			id: "lock-all-secrets",
			name: this.i18n.t("commands.lockAll"),
			icon: "lock",
			callback: () => {
				void this.lockAll();
			},
		});
		this.addCommand({
			id: "change-secret-password",
			name: this.i18n.t("change.title"),
			icon: "key-round",
			checkCallback: (checking) => {
				const view =
					this.app.workspace.getActiveViewOfType(SecretView);
				if (!view || !view.canChangePassword()) return false;
				if (!checking) view.openChangePassword();
				return true;
			},
		});
	}

	private updateLocalizedChrome(): void {
		const labels = [
			this.i18n.t("commands.createRibbon"),
			this.i18n.t("commands.lockAll"),
		];
		this.ribbonEls.forEach((el, index) => {
			const label = labels[index] ?? labels[1] ?? "";
			el.setAttribute("aria-label", label);
			el.setAttribute("data-tooltip", label);
			el.title = label;
		});
		this.statusBarEl?.setAttribute(
			"aria-label",
			this.i18n.t("commands.lockAll"),
		);
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	async applySettings(): Promise<void> {
		this.i18n.setLanguage(resolveLanguage(this.settings.language));
		this.registerCommands();
		this.updateLocalizedChrome();
		for (const view of this.getSecretViews()) {
			view.refreshUi();
		}
		this.refreshStatusBar();
	}

	notify(message: string): void {
		new Notice(message, 5000);
	}

	// -------------------------------------------------------------- secrets

	async createSecret(folderOverride?: string): Promise<void> {
		const source = folderOverride ?? this.settings.defaultFolder;
		const folder = source
			.trim()
			.replace(/^\/+/, "")
			.replace(/\/+$/, "");

		if (folder !== "") {
			const folderPath = normalizePath(folder);
			if (this.app.vault.getAbstractFileByPath(folderPath) === null) {
				try {
					await this.app.vault.createFolder(folderPath);
				} catch (error) {
					console.warn("CryptMark: could not create folder", error);
				}
			}
		}

		const base = this.i18n.t("create.defaultName");
		const build = (suffix: string): string =>
			normalizePath(
				folder === ""
					? `${base}${suffix}.${SECRET_EXTENSION}`
					: `${folder}/${base}${suffix}.${SECRET_EXTENSION}`,
			);
		let path = build("");
		let counter = 2;
		while (this.app.vault.getAbstractFileByPath(path) !== null) {
			path = build(` ${String(counter)}`);
			counter++;
		}

		let file: TFile;
		try {
			file = await this.app.vault.create(
				path,
				serializeEmpty(new Date().toISOString()),
			);
		} catch (error) {
			this.notify(messageForError(this.i18n, error));
			return;
		}

		try {
			await this.app.workspace.getLeaf(false).openFile(file);
			this.notify(this.i18n.t("secret.created"));
		} catch (error) {
			this.notify(messageForError(this.i18n, error));
		}
	}

	private getSecretViews(): SecretView[] {
		return this.app.workspace
			.getLeavesOfType(SECRET_VIEW_TYPE)
			.map((leaf) => leaf.view)
			.filter((view): view is SecretView => view instanceof SecretView);
	}

	private noteActivity(): void {
		for (const view of this.getSecretViews()) {
			if (view.isUnlocked) view.touchActivity();
		}
	}

	async lockAll(): Promise<void> {
		const count = await this.lockAllInternal();
		if (count === 0) {
			this.notify(this.i18n.t("secret.noUnlocked"));
		} else {
			this.notify(this.i18n.t("secret.lockedAll", { count }));
		}
	}

	private async lockAllSilent(): Promise<void> {
		await this.lockAllInternal();
		this.refreshStatusBar();
	}

	private async lockAllInternal(): Promise<number> {
		let count = 0;
		for (const view of this.getSecretViews()) {
			if (!view.isUnlocked) continue;
			await view.lockNow();
			count++;
		}
		this.refreshStatusBar();
		return count;
	}

	onSecretStateChanged(): void {
		this.refreshStatusBar();
	}

	private refreshStatusBar(): void {
		if (!this.statusBarEl || !this.statusBarTextEl) return;
		const count = this.getSecretViews().filter(
			(view) => view.isUnlocked,
		).length;
		this.statusBarEl.classList.toggle("is-hidden", count === 0);
		this.statusBarTextEl.textContent = count === 0 ? "" : String(count);
		this.statusBarEl.title =
			count === 0
				? ""
				: this.i18n.t("secret.unlockedCount", { count });
	}
}
