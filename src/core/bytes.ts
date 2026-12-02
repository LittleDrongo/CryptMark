/**
 * Small, dependency-free byte helpers shared by the crypto and format layers.
 *
 * They deliberately avoid `Buffer` and `atob`/`btoa` so the same code runs in
 * Obsidian (Chromium), on mobile (Capacitor WebView) and in Node tests.
 */

/** Byte arrays backed by a plain `ArrayBuffer`, which WebCrypto accepts. */
export type Bytes = Uint8Array<ArrayBuffer>;

const BASE64_ALPHABET =
	"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const BASE64URL_ALPHABET =
	"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const LOOKUP: ReadonlyMap<string, number> = (() => {
	const map = new Map<string, number>();
	for (let i = 0; i < BASE64_ALPHABET.length; i++) {
		map.set(BASE64_ALPHABET.charAt(i), i);
	}
	for (let i = 0; i < BASE64URL_ALPHABET.length; i++) {
		map.set(BASE64URL_ALPHABET.charAt(i), i);
	}
	return map;
})();

function encode(bytes: Bytes, alphabet: string): string {
	let out = "";
	for (let i = 0; i < bytes.length; i += 3) {
		const b0 = bytes[i] ?? 0;
		const b1 = i + 1 < bytes.length ? (bytes[i + 1] ?? 0) : 0;
		const b2 = i + 2 < bytes.length ? (bytes[i + 2] ?? 0) : 0;
		const has1 = i + 1 < bytes.length;
		const has2 = i + 2 < bytes.length;
		out += alphabet.charAt(b0 >> 2);
		out += alphabet.charAt(((b0 & 0x03) << 4) | (b1 >> 4));
		if (has1) out += alphabet.charAt(((b1 & 0x0f) << 2) | (b2 >> 6));
		if (has2) out += alphabet.charAt(b2 & 0x3f);
	}
	return out;
}

/** URL-safe, unpadded base64. This is what the note format stores. */
export function bytesToBase64Url(bytes: Bytes): string {
	return encode(bytes, BASE64URL_ALPHABET);
}

/** Standard, padded base64. Kept for compatibility helpers. */
export function bytesToBase64(bytes: Bytes): string {
	const raw = encode(bytes, BASE64_ALPHABET);
	const padding = (4 - (raw.length % 4)) % 4;
	return raw + "=".repeat(padding);
}

/**
 * Decodes base64url or standard base64. Whitespace and missing padding are
 * tolerated (users and git tools sometimes re-wrap lines), anything else is
 * rejected so a typo cannot silently produce different bytes.
 */
export function base64ToBytes(text: string): Bytes {
	const clean = text.replace(/\s+/g, "").replace(/=+$/, "");
	if (clean.length === 0) return new Uint8Array(0);
	if (clean.length % 4 === 1) {
		throw new Error("Invalid base64 length");
	}
	const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
	let accumulator = 0;
	let bits = 0;
	let written = 0;
	for (let i = 0; i < clean.length; i++) {
		const value = LOOKUP.get(clean.charAt(i));
		if (value === undefined) {
			throw new Error("Invalid base64 character");
		}
		accumulator = ((accumulator << 6) | value) & 0xffffff;
		bits += 6;
		if (bits >= 8) {
			bits -= 8;
			out[written++] = (accumulator >> bits) & 0xff;
		}
	}
	return out.subarray(0, written);
}

export function concatBytes(...parts: Bytes[]): Bytes {
	let total = 0;
	for (const part of parts) total += part.length;
	const out = new Uint8Array(total);
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

export function randomBytes(length: number): Bytes {
	if (!Number.isInteger(length) || length <= 0) {
		throw new Error("randomBytes: length must be a positive integer");
	}
	const out = new Uint8Array(length);
	crypto.getRandomValues(out);
	return out;
}

/** Constant-time comparison, used for the password check value. */
export function equalBytes(a: Bytes, b: Bytes): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) {
		diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
	}
	return diff === 0;
}

export function utf8Encode(text: string): Bytes {
	return new TextEncoder().encode(text);
}

export function utf8Decode(bytes: Bytes): string {
	return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/** Normalises BOM and CRLF/CR so content hashes and diffs stay stable. */
export function normalizeNewlines(text: string): string {
	const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
	return withoutBom.replace(/\r\n?/g, "\n");
}

/** Splits a single long token (base64 payload) into fixed-width lines. */
export function wrapLines(text: string, width: number): string[] {
	if (width <= 0) throw new Error("wrapLines: width must be positive");
	const out: string[] = [];
	for (let i = 0; i < text.length; i += width) {
		out.push(text.slice(i, i + width));
	}
	return out;
}
