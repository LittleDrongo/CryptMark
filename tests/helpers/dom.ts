import { Window } from "happy-dom";

let installed: Window | null = null;

/**
 * Installs the happy-dom globals the panel expects. Must run before the panel
 * module is imported dynamically (panel code touches the DOM only when a
 * panel is constructed, but this keeps the order obvious).
 */
export function installDom(): Window {
	if (installed) return installed;
	const window = new Window({ url: "http://localhost/" });
	const target = globalThis as unknown as Record<string, unknown>;
	const define = (name: string, value: unknown): void => {
		Object.defineProperty(target, name, {
			value,
			configurable: true,
			writable: true,
		});
	};
	define("window", window);
	define("document", window.document);
	define("navigator", window.navigator);
	define("HTMLElement", window.HTMLElement);
	define("HTMLInputElement", window.HTMLInputElement);
	define("HTMLTextAreaElement", window.HTMLTextAreaElement);
	define("HTMLButtonElement", window.HTMLButtonElement);
	define("Element", window.Element);
	define("Event", window.Event);
	define("MouseEvent", window.MouseEvent);
	define("KeyboardEvent", window.KeyboardEvent);
	define("requestAnimationFrame", (callback: (time: number) => void) => {
		return setTimeout(() => callback(0), 0);
	});
	installed = window;
	return window;
}

export function pause(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
