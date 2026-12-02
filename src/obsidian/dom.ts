/**
 * Thin DOM helpers. Everything is built with `document.createElement` rather
 * than Obsidian's prototype extensions, so the UI code is explicit and easy to
 * reason about.
 */

import { setIcon } from "obsidian";

export interface ElOptions {
	cls?: string;
	text?: string;
	attr?: Record<string, string>;
}

export function createEl<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	options: ElOptions = {},
): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (options.cls) node.className = options.cls;
	if (options.text !== undefined) node.textContent = options.text;
	if (options.attr) {
		for (const [name, value] of Object.entries(options.attr)) {
			node.setAttribute(name, value);
		}
	}
	return node;
}

export function div(parent: Element | null, cls = ""): HTMLDivElement {
	const node = createEl("div", cls ? { cls } : {});
	parent?.appendChild(node);
	return node;
}

export function span(
	parent: Element | null,
	cls = "",
	text = "",
): HTMLSpanElement {
	const node = createEl("span", {
		...(cls ? { cls } : {}),
		...(text ? { text } : {}),
	});
	parent?.appendChild(node);
	return node;
}

export function clear(node: Element): void {
	node.replaceChildren();
}

export function icon(parent: Element, name: string): HTMLSpanElement {
	const node = span(parent, "cryptmark-icon");
	setIcon(node, name);
	return node;
}

export interface ButtonOptions {
	text?: string;
	icon?: string;
	cls?: string;
	title?: string;
	cta?: boolean;
	type?: "button" | "submit";
	onClick?: (event: MouseEvent) => void;
}

export function button(
	parent: Element,
	options: ButtonOptions,
): HTMLButtonElement {
	const classes = ["cryptmark-button"];
	if (options.cta) classes.push("mod-cta");
	if (!options.text) classes.push("cryptmark-button-icon");
	if (options.cls) classes.push(options.cls);

	const node = createEl("button", {
		cls: classes.join(" "),
		attr: {
			type: options.type ?? "button",
			...(options.title ? { "aria-label": options.title, title: options.title } : {}),
		},
	});
	if (options.icon) icon(node, options.icon);
	if (options.text) span(node, "cryptmark-button-text", options.text);
	if (options.onClick) node.addEventListener("click", options.onClick);
	parent.appendChild(node);
	return node;
}

export interface PasswordFieldHandle {
	root: HTMLDivElement;
	input: HTMLInputElement;
	setVisible(visible: boolean): void;
}

export interface PasswordFieldOptions {
	label: string;
	placeholder?: string;
	autocomplete?: string;
	showLabel: string;
	hideLabel: string;
	value?: string;
	onInput?: (value: string) => void;
}

let fieldCounter = 0;

export function passwordField(
	parent: Element,
	options: PasswordFieldOptions,
): PasswordFieldHandle {
	const id = `cryptmark-password-${String(++fieldCounter)}`;
	const root = div(parent, "cryptmark-field");
	if (options.label !== "") {
		const label = createEl("label", {
			cls: "cryptmark-label",
			text: options.label,
			attr: { for: id },
		});
		root.appendChild(label);
	}

	const wrapper = div(root, "cryptmark-input-wrapper");
	const input = createEl("input", {
		cls: "cryptmark-input",
		attr: {
			id,
			type: "password",
			placeholder: options.placeholder ?? "",
			autocomplete: options.autocomplete ?? "current-password",
			spellcheck: "false",
			autocapitalize: "off",
			autocorrect: "off",
		},
	});
	if (options.value) input.value = options.value;
	wrapper.appendChild(input);

	const toggle = button(wrapper, {
		icon: "eye",
		title: options.showLabel,
		cls: "cryptmark-visibility",
	});
	toggle.setAttribute("aria-pressed", "false");

	let visible = false;
	const setVisible = (next: boolean): void => {
		visible = next;
		input.type = visible ? "text" : "password";
		toggle.setAttribute(
			"aria-label",
			visible ? options.hideLabel : options.showLabel,
		);
		toggle.setAttribute("title", visible ? options.hideLabel : options.showLabel);
		toggle.setAttribute("aria-pressed", String(visible));
		clear(toggle);
		icon(toggle, visible ? "eye-off" : "eye");
	};
	setVisible(false);
	toggle.addEventListener("click", () => setVisible(!visible));

	if (options.onInput) {
		input.addEventListener("input", () => options.onInput?.(input.value));
	}

	return { root, input, setVisible };
}

export function checkboxRow(
	parent: Element,
	labelText: string,
	checked: boolean,
): HTMLInputElement {
	const row = createEl("label", { cls: "cryptmark-checkbox" });
	const input = createEl("input", { attr: { type: "checkbox" } });
	input.checked = checked;
	row.appendChild(input);
	span(row, "cryptmark-checkbox-label", labelText);
	parent.appendChild(row);
	return input;
}

export function statusText(parent: Element, text: string, cls = ""): HTMLDivElement {
	const node = div(
		parent,
		cls ? `cryptmark-status-text ${cls}` : "cryptmark-status-text",
	);
	node.textContent = text;
	return node;
}

export function errorBox(parent: Element, text: string): HTMLDivElement {
	const node = div(parent, "cryptmark-error");
	node.setAttribute("role", "alert");
	icon(node, "alert-triangle");
	span(node, "cryptmark-error-text", text);
	return node;
}

export function spinner(parent: Element, text: string): HTMLDivElement {
	const node = div(parent, "cryptmark-loading");
	const dot = span(node, "cryptmark-spinner");
	dot.setAttribute("aria-hidden", "true");
	span(node, "cryptmark-loading-text", text);
	return node;
}

/** "2:59" style countdown, locale-independent on purpose. */
export function formatRemaining(ms: number): string {
	const total = Math.max(0, Math.ceil(ms / 1000));
	const minutes = Math.floor(total / 60);
	const seconds = total % 60;
	return `${String(minutes)}:${String(seconds).padStart(2, "0")}`;
}

export async function copyToClipboard(text: string): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		// Fall back for restricted contexts / older webviews.
	}
	const area = createEl("textarea", { cls: "cryptmark-clipboard-helper" });
	area.value = text;
	try {
		document.body.appendChild(area);
		area.select();
		return document.execCommand("copy");
	} catch {
		return false;
	} finally {
		area.remove();
	}
}

export function focusAtEnd(input: HTMLInputElement): void {
	input.focus();
	const length = input.value.length;
	try {
		input.setSelectionRange(length, length);
	} catch {
		// Some input types do not support selection; focus is enough.
	}
}

export function addClass(node: Element, ...classes: string[]): void {
	node.classList.add(...classes);
}

export function removeClass(node: Element, ...classes: string[]): void {
	node.classList.remove(...classes);
}
