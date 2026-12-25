/** `encrypt`, `decrypt` and the like. */
import { type Column, ColumnFixedString, ColumnNullable, type ColumnString, StringBuilder } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { type AesMode, aesDecrypt, aesEncrypt, type DecryptFailure, gcmDecrypt, gcmEncrypt, TAG_SIZE } from "../../common/crypto/index.ts";
import { type DataType, isStringOrFixedString, NullableType, types } from "../../types/index.ts";
import { type ArgumentDescription, checkArguments } from "../arguments.ts";
import { dataOf, register } from "../core/define.ts";
import type { FunctionDefinition } from "../function.ts";

const BLOCK_SIZE = 16;
const IV_SIZE = 16;
const GCM_IV_SIZE = 12;
const MAX_GCM_IV_SIZE = 128;

/** Error numbers of OpenSSL. */
const openSslErrors: Record<DecryptFailure | "wrong tag" | "invalid IV length" | "no whole blocks", number> = {
	"wrong final block length": 478150763,
	"bad decrypt": 478150756,
	"wrong tag": 0,
	"invalid IV length": 478150765,
	"no whole blocks": 478150758,
};

type CipherMode = AesMode | "gcm";

interface Cipher {
	readonly mode: CipherMode;
	readonly keySize: number;
}

/** Modes that OpenSSL has but Proton does not offer. */
const otherModes = /^aes-(?:(?:128|192|256)-(?:ccm|ocb|wrap|wrap-pad)|(?:128|256)-xts)$/;

function findCipher(name: string, forMySql: boolean): Cipher {
	const lower = name.toLowerCase();
	const [, bits, mode] = /^aes-(128|192|256)-(ecb|cbc|cfb|cfb1|cfb8|ofb|ctr|gcm|cbc-hmac-sha1|cbc-hmac-sha256)$/.exec(lower) ?? [];
	const isMac = mode?.includes("hmac");
	const exists = mode && !(isMac && bits === "192");
	if (!name.startsWith("aes-") || !(exists || otherModes.test(lower))) throw new DbError("BAD_ARGUMENTS", `Invalid mode: ${name}`);
	if (!exists || (forMySql && (mode === "ctr" || mode === "gcm"))) throw new DbError("BAD_ARGUMENTS", "Unsupported cipher mode");
	// Outside of TLS nothing is made of the second part of `cbc-hmac-sha1`.
	return { mode: isMac ? "cbc-whole" : (mode as CipherMode), keySize: Number(bits) / 8 };
}

function openSslError(message: string, kind: keyof typeof openSslErrors): DbError {
	return new DbError("OPENSSL_ERROR", `${message}. OpenSSL error code: ${openSslErrors[kind]}`);
}

/** Gives the bytes of a row; of the only row for a constant. */
function textsOf(column: Column): (row: number) => Uint8Array {
	const text = dataOf(column);
	const same = text !== column;
	if (text instanceof ColumnFixedString) {
		const { chars, width } = text;
		return same ? () => chars.subarray(0, width) : (row) => chars.subarray(row * width, (row + 1) * width);
	}
	const { chars, offsets } = text as ColumnString;
	return same ? () => chars.subarray(offsets[0]!, offsets[1]!) : (row) => chars.subarray(offsets[row]!, offsets[row + 1]!);
}

/** The key for the cipher. MySQL takes longer keys too and mixes the rest into the start. */
function fitKey(key: Uint8Array, size: number, forMySql: boolean): Uint8Array {
	if (key.length === size) return key;
	if (key.length < size || !forMySql) throw new DbError("BAD_ARGUMENTS", `Invalid key size: ${key.length} expected ${size}`);
	const fitted = Uint8Array.from(key.subarray(0, size));
	for (let i = size; i < key.length; i++) fitted[i % size]! ^= key[i]!;
	return fitted;
}

/** The initialization vector, or undefined for one of zeros. */
function fitVector(iv: Uint8Array | undefined, forMySql: boolean): Uint8Array | undefined {
	if (!iv || iv.length === 0) return undefined;
	if (iv.length < IV_SIZE || (iv.length > IV_SIZE && !forMySql)) {
		throw new DbError("BAD_ARGUMENTS", `Invalid IV size: ${iv.length} expected ${IV_SIZE}`);
	}
	return iv.subarray(0, IV_SIZE);
}

interface Row {
	readonly mode: CipherMode;
	readonly forMySql: boolean;
	readonly text: Uint8Array;
	readonly key: Uint8Array;
	readonly iv: Uint8Array | undefined;
	readonly extra: Uint8Array | undefined;
}

function checkGcmVector(iv: Uint8Array | undefined): Uint8Array {
	if (!iv || iv.length === 0) throw new DbError("BAD_ARGUMENTS", `Invalid IV size 0 != expected size ${GCM_IV_SIZE}`);
	return iv;
}

function checkLongVector(iv: Uint8Array): void {
	if (iv.length > MAX_GCM_IV_SIZE) throw openSslError(`Failed to set custom IV length to ${iv.length}`, "invalid IV length");
}

function encryptRow({ mode, forMySql, text, key, iv, extra }: Row): Uint8Array {
	if (mode === "gcm") {
		const vector = checkGcmVector(iv);
		checkLongVector(vector);
		return gcmEncrypt(key, vector, text, extra);
	}
	if (text.length === 0 && mode !== "ecb" && !mode.startsWith("cbc")) return text;
	const vector = mode === "ecb" ? undefined : fitVector(iv, forMySql);
	if (mode === "cbc-whole" && text.length % BLOCK_SIZE !== 0) throw openSslError("Failed to encrypt", "no whole blocks");
	return aesEncrypt(mode, key, text, vector);
}

/** The text, or why it cannot be found. */
function decryptRow({ mode, forMySql, text, key, iv, extra }: Row): Uint8Array | keyof typeof openSslErrors {
	if (mode === "gcm") {
		const vector = checkGcmVector(iv);
		// A tag alone is not checked.
		if (text.length <= TAG_SIZE) return new Uint8Array(0);
		checkLongVector(vector);
		return gcmDecrypt(key, vector, text, extra) ?? "wrong tag";
	}
	if (text.length === 0) return text;
	const vector = mode === "ecb" ? undefined : fitVector(iv, forMySql);
	if (mode === "cbc-whole" && text.length % BLOCK_SIZE !== 0) return "no whole blocks";
	return aesDecrypt(mode, key, text, vector);
}

interface CipherFunction {
	readonly name: string;
	readonly decrypts: boolean;
	readonly forMySql: boolean;
	/** Gives null for what cannot be decrypted. */
	readonly orNull?: boolean;
}

function describeArguments({ decrypts, forMySql }: CipherFunction): [needed: ArgumentDescription[], optional: ArgumentDescription[]] {
	const verb = decrypts ? "decryption" : "encryption";
	const accepts = isStringOrFixedString;
	const needed = [
		{ name: "mode", expected: `${verb} mode string`, accepts, mustBeConstant: true },
		{ name: "input", expected: decrypts ? "ciphertext" : "plaintext", accepts },
		{ name: "key", expected: `${verb} key binary string`, accepts },
	];
	const optional = [
		{ name: "IV", expected: "Initialization vector binary string", accepts },
		{ name: "AAD", expected: "Additional authenticated data binary string for GCM mode", accepts },
	];
	return [needed, forMySql ? optional.slice(0, 1) : optional];
}

function define(description: CipherFunction): FunctionDefinition {
	const { name, decrypts, forMySql, orNull = false } = description;
	const resultType: DataType = orNull ? new NullableType(types.string) : types.string;
	const [needed, optional] = describeArguments(description);
	return {
		name,
		dynamicResult: types.string,
		returnType(args) {
			checkArguments(name, args, needed, optional);
			return resultType;
		},
		execute(args, _resultType, rows) {
			const modeName = dataOf(args[0]!.column).get(0) as string;
			const { mode, keySize } = findCipher(modeName, forMySql);
			if (args.length > 3 && !forMySql && mode === "ecb") throw new DbError("BAD_ARGUMENTS", `${modeName} does not support IV`);
			if (args.length > 4 && mode !== "gcm") throw new DbError("BAD_ARGUMENTS", "AAD can be only set for GCM-mode");
			const [textAt, keyAt, ivAt, extraAt] = args.slice(1).map((arg) => textsOf(arg.column));
			if (decrypts && mode === "gcm") {
				for (let row = 0; row < rows; row++) {
					const { length } = textAt!(row);
					if (length === 0 || length >= TAG_SIZE) continue;
					throw new DbError("BAD_ARGUMENTS", "Encrypted data is smaller than the size of additional data for AEAD mode, cannot decrypt.");
				}
			}
			const texts = new StringBuilder(rows);
			const nulls = new Uint8Array(orNull ? rows : 0);
			for (let row = 0; row < rows; row++) {
				const key = fitKey(keyAt!(row), keySize, forMySql);
				const given: Row = { mode, forMySql, text: textAt!(row), key, iv: ivAt?.(row), extra: extraAt?.(row) };
				const result = decrypts ? decryptRow(given) : encryptRow(given);
				if (typeof result !== "string") {
					texts.appendBytes(result);
					continue;
				}
				if (!orNull) throw openSslError("Failed to decrypt", result);
				nulls[row] = 1;
				texts.appendDefault();
			}
			return orNull ? new ColumnNullable(texts.finish(), nulls) : texts.finish();
		},
	};
}

register(
	define({ name: "encrypt", decrypts: false, forMySql: false }),
	define({ name: "aes_encrypt_mysql", decrypts: false, forMySql: true }),
	define({ name: "decrypt", decrypts: true, forMySql: false }),
	define({ name: "try_decrypt", decrypts: true, forMySql: false, orNull: true }),
	define({ name: "aes_decrypt_mysql", decrypts: true, forMySql: true }),
);
