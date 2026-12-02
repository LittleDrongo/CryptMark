/**
 * Cryptography for CryptMark notes.
 *
 *   password --PBKDF2-SHA-256(salt, iterations)--> master key
 *   master   --HKDF-SHA-256(info="enc")---------> AES-256-GCM key
 *   master   --HKDF-SHA-256(info="check")-------> 16-byte password check value
 *   plaintext --AES-256-GCM(nonce, AAD)---------> ciphertext||tag
 *
 * The unlocked session keeps the derived AES key (non-extractable) so saving a
 * note does not need to keep the password in memory. A fresh random nonce is
 * generated for every save; the PBKDF2 salt is reused, which is safe and keeps
 * saves fast.
 *
 * The check value lets the UI distinguish "wrong password" from "the file is
 * damaged" without storing the password or a hash of it. It is derived from
 * the same master key, so it adds no new offline attack surface beyond the
 * ciphertext itself.
 */

import {
	type Bytes,
	equalBytes,
	randomBytes,
	utf8Decode,
	utf8Encode,
} from "./bytes.ts";

export const CIPHER_NAME = "AES-256-GCM";
export const KDF_NAME = "PBKDF2-SHA-256";

export const DEFAULT_ITERATIONS = 600_000;
export const MIN_ITERATIONS = 100_000;
export const MAX_ITERATIONS = 2_000_000;

export const SALT_BYTES = 16;
export const NONCE_BYTES = 12;
export const CHECK_BYTES = 16;
export const TAG_BITS = 128;

const AAD_PREFIX = "cryptmark/v1";
const INFO_ENC = "cryptmark/v1/enc";
const INFO_CHECK = "cryptmark/v1/check";

export interface EncryptedPayload {
	iterations: number;
	salt: Bytes;
	nonce: Bytes;
	check: Bytes;
	ciphertext: Bytes;
}

/** Everything needed to re-encrypt a note without the password. */
export interface NoteKeys {
	encKey: CryptoKey;
	iterations: number;
	salt: Bytes;
	check: Bytes;
}

export type UnlockResult =
	| { ok: true; text: string; keys: NoteKeys }
	| { ok: false; reason: "wrong-password" | "corrupt" };

export interface EncryptOptions {
	iterations?: number;
}

function assertIterations(iterations: number): void {
	if (
		!Number.isInteger(iterations) ||
		iterations < MIN_ITERATIONS ||
		iterations > MAX_ITERATIONS
	) {
		throw new Error(
			`Unsupported PBKDF2 iteration count: ${String(iterations)}`,
		);
	}
}

async function deriveMaster(
	password: string,
	salt: Bytes,
	iterations: number,
): Promise<Bytes> {
	const keyMaterial = await crypto.subtle.importKey(
		"raw",
		utf8Encode(password),
		"PBKDF2",
		false,
		["deriveBits"],
	);
	const bits = await crypto.subtle.deriveBits(
		{
			name: "PBKDF2",
			salt,
			iterations,
			hash: "SHA-256",
		},
		keyMaterial,
		256,
	);
	return new Uint8Array(bits);
}

async function hkdf(
	master: Bytes,
	salt: Bytes,
	info: string,
	bits: number,
): Promise<Bytes> {
	const key = await crypto.subtle.importKey("raw", master, "HKDF", false, [
		"deriveBits",
	]);
	const out = await crypto.subtle.deriveBits(
		{
			name: "HKDF",
			hash: "SHA-256",
			salt,
			info: utf8Encode(info),
		},
		key,
		bits,
	);
	return new Uint8Array(out);
}

async function deriveKeys(
	password: string,
	salt: Bytes,
	iterations: number,
): Promise<{ encKey: CryptoKey; check: Bytes }> {
	const master = await deriveMaster(password, salt, iterations);
	try {
		const encBits = await hkdf(master, salt, INFO_ENC, 256);
		const check = await hkdf(master, salt, INFO_CHECK, CHECK_BYTES * 8);
		const encKey = await crypto.subtle.importKey(
			"raw",
			encBits,
			{ name: "AES-GCM" },
			false,
			["encrypt", "decrypt"],
		);
		encBits.fill(0);
		return { encKey, check };
	} finally {
		master.fill(0);
	}
}

/**
 * Binds the ciphertext to the format version and KDF parameters, so an
 * attacker cannot relabel a note as a different (cheaper) variant.
 */
function associatedData(iterations: number): Bytes {
	return utf8Encode(
		`${AAD_PREFIX}|${CIPHER_NAME}|${KDF_NAME}|${String(iterations)}`,
	);
}

async function encryptRaw(
	key: CryptoKey,
	iterations: number,
	plaintext: string,
): Promise<{ nonce: Bytes; ciphertext: Bytes }> {
	const nonce = randomBytes(NONCE_BYTES);
	const ciphertext = new Uint8Array(
		await crypto.subtle.encrypt(
			{
				name: "AES-GCM",
				iv: nonce,
				additionalData: associatedData(iterations),
				tagLength: TAG_BITS,
			},
			key,
			utf8Encode(plaintext),
		),
	);
	return { nonce, ciphertext };
}

/**
 * Creates a brand-new encrypted payload and the session key that goes with it,
 * deriving the key only once.
 */
export async function createNote(
	password: string,
	plaintext: string,
	options: EncryptOptions = {},
): Promise<{ payload: EncryptedPayload; keys: NoteKeys }> {
	if (password.length === 0) {
		throw new Error("Refusing to encrypt with an empty password");
	}
	const iterations = options.iterations ?? DEFAULT_ITERATIONS;
	assertIterations(iterations);

	const salt = randomBytes(SALT_BYTES);
	const { encKey, check } = await deriveKeys(password, salt, iterations);
	const { nonce, ciphertext } = await encryptRaw(
		encKey,
		iterations,
		plaintext,
	);

	return {
		payload: { iterations, salt, nonce, check, ciphertext },
		keys: { encKey, iterations, salt, check },
	};
}

/** Convenience wrapper used by tests and migrations. */
export async function encryptText(
	password: string,
	plaintext: string,
	options: EncryptOptions = {},
): Promise<EncryptedPayload> {
	return (await createNote(password, plaintext, options)).payload;
}

export async function unlockNote(
	password: string,
	payload: EncryptedPayload,
): Promise<UnlockResult> {
	if (payload.check.length !== CHECK_BYTES) {
		return { ok: false, reason: "corrupt" };
	}
	if (payload.ciphertext.length < TAG_BITS / 8) {
		return { ok: false, reason: "corrupt" };
	}

	let encKey: CryptoKey;
	let check: Bytes;
	try {
		const derived = await deriveKeys(
			password,
			payload.salt,
			payload.iterations,
		);
		encKey = derived.encKey;
		check = derived.check;
	} catch {
		return { ok: false, reason: "corrupt" };
	}

	if (!equalBytes(check, payload.check)) {
		return { ok: false, reason: "wrong-password" };
	}

	try {
		const plaintext = await crypto.subtle.decrypt(
			{
				name: "AES-GCM",
				iv: payload.nonce,
				additionalData: associatedData(payload.iterations),
				tagLength: TAG_BITS,
			},
			encKey,
			payload.ciphertext,
		);
		return {
			ok: true,
			text: utf8Decode(new Uint8Array(plaintext)),
			keys: {
				encKey,
				iterations: payload.iterations,
				salt: payload.salt,
				check: payload.check,
			},
		};
	} catch {
		return { ok: false, reason: "corrupt" };
	}
}

export async function decryptText(
	password: string,
	payload: EncryptedPayload,
): Promise<{ ok: true; text: string } | { ok: false; reason: "wrong-password" | "corrupt" }> {
	const result = await unlockNote(password, payload);
	if (!result.ok) return result;
	return { ok: true, text: result.text };
}

/** Encrypts new content with an unlocked session key and a fresh nonce. */
export async function encryptWithKeys(
	keys: NoteKeys,
	plaintext: string,
): Promise<{ nonce: Bytes; ciphertext: Bytes }> {
	return encryptRaw(keys.encKey, keys.iterations, plaintext);
}

/**
 * Cheap, non-cryptographic strength estimate used only for the UI meter.
 * Returns 0 (empty) to 4 (strong).
 */
export function estimatePasswordStrength(password: string): 0 | 1 | 2 | 3 | 4 {
	if (password.length === 0) return 0;

	const common = [
		"password",
		"passwd",
		"123456",
		"12345678",
		"qwerty",
		"111111",
		"admin",
		"letmein",
		"iloveyou",
		"secret",
		"пароль",
		"密码",
	];
	const lower = password.toLowerCase();
	if (common.includes(lower)) return 1;

	let pool = 0;
	if (/[a-z]/.test(password)) pool += 26;
	if (/[A-Z]/.test(password)) pool += 26;
	if (/[0-9]/.test(password)) pool += 10;
	if (/[^a-zA-Z0-9]/.test(password)) pool += 33;
	if (pool === 0) pool = 26;

	let entropy = password.length * Math.log2(pool);
	// Repeated characters ("aaaaaaaaaa") carry far less entropy.
	const unique = new Set(password).size;
	entropy *= Math.min(1, 0.55 + unique / password.length / 2);
	// A long multi-word passphrase is strong even if it is all lowercase.
	if (password.length >= 20) entropy += 8;

	if (entropy < 28) return 1;
	if (entropy < 45) return 2;
	if (entropy < 70) return 3;
	return 4;
}
