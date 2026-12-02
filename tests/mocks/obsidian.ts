/**
 * Minimal stand-in for the `obsidian` module, for UI tests in Node.
 * Only the surface used by the panel is implemented.
 */

export class Component {
	private loaded = false;

	load(): void {
		if (this.loaded) return;
		this.loaded = true;
		this.onload();
	}

	unload(): void {
		if (!this.loaded) return;
		this.loaded = false;
		this.onunload();
	}

	onload(): void {
		// no-op
	}

	onunload(): void {
		// no-op
	}

	addChild<T extends Component>(child: T): T {
		child.load();
		return child;
	}

	removeChild<T extends Component>(child: T): T {
		child.unload();
		return child;
	}
}

export class MarkdownRenderer {
	static async render(
		_app: unknown,
		markdown: string,
		el: HTMLElement,
	): Promise<void> {
		el.textContent = markdown;
	}
}

interface MenuItemHandle {
	setTitle(title: string): MenuItemHandle;
	setIcon(icon: string): MenuItemHandle;
	onClick(callback: () => void): MenuItemHandle;
}

export class Menu {
	addItem(callback: (item: MenuItemHandle) => void): this {
		const handle: MenuItemHandle = {
			setTitle: () => handle,
			setIcon: () => handle,
			onClick: () => handle,
		};
		callback(handle);
		return this;
	}

	addSeparator(): this {
		return this;
	}

	showAtMouseEvent(): this {
		return this;
	}
}

export function setIcon(el: HTMLElement, name: string): void {
	el.setAttribute("data-icon", name);
}

export class TFile {
	path = "";
	extension = "md";
}

export class MarkdownView {}

export class Notice {
	constructor(_message?: string, _duration?: number) {}
}

export class MarkdownRenderChild extends Component {
	readonly containerEl: HTMLElement;

	constructor(containerEl: HTMLElement) {
		super();
		this.containerEl = containerEl;
	}
}
