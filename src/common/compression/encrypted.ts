/** The codecs `AES_128_GCM_SIV` and `AES_256_GCM_SIV`, which encrypt blocks with keys from the configuration of the server. */
import { gcmSivDecrypt, gcmSivEncrypt, TAG_SIZE } from "../crypto/gcm.ts";
import { fail } from "../errors.ts";
import { type CodecFamily, type CompressionCodec, identifier } from "./codec.ts";

const NONCE_SIZE = 12;
/** Key number, a byte that says if there is a nonce, and the nonce. */
const MAX_HEADER = 8 + 1 + NONCE_SIZE;

/** The keys of one codec, as they stand in the configuration. Keys and nonces are bytes. */
export interface EncryptionKeys {
	readonly keys: ReadonlyMap<number, Uint8Array>;
	/** The key for new blocks. */
	readonly current: number;
	readonly nonce?: Uint8Array;
}

/** `encryption_codecs` of the configuration. */
export interface EncryptionConfiguration {
	readonly aes_128_gcm_siv?: EncryptionSection;
	readonly aes_256_gcm_siv?: EncryptionSection;
}

export interface EncryptionSection {
	readonly keys: readonly { readonly id?: number; readonly key?: Uint8Array; readonly keyHex?: string }[];
	readonly currentKeyId?: number;
	readonly nonce?: Uint8Array;
	readonly nonceHex?: string;
}

let configured: ReadonlyMap<number, EncryptionKeys> | undefined;

function fromHex(text: string): Uint8Array {
	if (!/^(?:[0-9a-f]{2})*$/i.test(text)) {
		fail("BAD_ARGUMENTS", "Cannot read key_hex, check for valid characters [0-9a-fA-F] and length");
	}
	return Uint8Array.from({ length: text.length / 2 }, (_, i) => Number.parseInt(text.slice(2 * i, 2 * i + 2), 16));
}

function readSection({ keys: given, currentKeyId, nonce: plainNonce, nonceHex }: EncryptionSection, keySize: number): EncryptionKeys {
	const keys = new Map<number, Uint8Array>();
	for (const { id = 0, key: plain, keyHex } of given) {
		const key = keyHex === undefined ? (plain ?? new Uint8Array(0)) : fromHex(keyHex);
		if (keys.has(id)) fail("BAD_ARGUMENTS", `Multiple keys have the same ID ${id}`);
		if (key.length !== keySize) {
			fail("BAD_ARGUMENTS", `Got an encryption key with unexpected size ${key.length}, the size should be ${keySize}`);
		}
		keys.set(id, key);
	}
	if (keys.size === 0) fail("BAD_ARGUMENTS", "No keys, an encryption needs keys to work");
	if (currentKeyId === undefined) {
		if (keys.size > 1) fail("BAD_ARGUMENTS", "There are multiple keys in config. current_key_id is required");
		if (!keys.has(0)) fail("BAD_ARGUMENTS", "Config has one key with non zero id. сurrent_key_id is required");
	}
	const current = currentKeyId ?? 0;
	if (!keys.has(current)) fail("BAD_ARGUMENTS", `Not found a key with the current ID ${current}`);
	const nonce = nonceHex === undefined ? (plainNonce ?? new Uint8Array(0)) : fromHex(nonceHex);
	if (nonce.length !== NONCE_SIZE && nonce.length !== 0) {
		fail("BAD_ARGUMENTS", `Got nonce with unexpected size ${nonce.length}, the size should be ${NONCE_SIZE}`);
	}
	return { keys, current, nonce };
}

/** Sets the keys of the encrypting codecs for the whole process. Nothing changes if the configuration is wrong. */
export function configureEncryption(configuration: EncryptionConfiguration): void {
	const read = new Map<number, EncryptionKeys>();
	const { aes_128_gcm_siv: short, aes_256_gcm_siv: long } = configuration;
	if (short) read.set(AES_128, readSection(short, 16));
	if (long) read.set(AES_256, readSection(long, 32));
	configured = read;
}

const AES_128 = 0x96;
const AES_256 = 0x97;

function keysOf(method: number): EncryptionKeys | undefined {
	if (!configured) fail("BAD_ARGUMENTS", "Empty params in CompressionCodecEncrypted configuration");
	return configured.get(method);
}

function encryptingCodec(name: string, method: number): CompressionCodec {
	return {
		method,
		description: [identifier(name)],
		compresses: false,
		generic: false,
		encrypts: true,
		bound: (size) => size + TAG_SIZE + MAX_HEADER,
		compress(source, start, end, out, at) {
			const { keys, current, nonce } = keysOf(method) ?? { keys: new Map<number, Uint8Array>(), current: 0 };
			const key = keys.get(current);
			if (!key) return fail("BAD_ARGUMENTS", `There is no current_key ${current} in config. Please, put it in config and reload.`);
			let id = current;
			while (id >= 128) {
				out[at++] = (id % 128) | 128;
				id = Math.floor(id / 128);
			}
			out[at++] = id;
			const used = nonce?.some((byte) => byte !== 0) ? nonce : undefined;
			out[at++] = used ? 1 : 0;
			if (used) {
				out.set(used, at);
				at += NONCE_SIZE;
			}
			const encrypted = gcmSivEncrypt(key, used ?? new Uint8Array(NONCE_SIZE), source.subarray(start, end));
			out.set(encrypted, at);
			return at + encrypted.length;
		},
		decompress(source, start, end, out, at, limit) {
			let id = 0;
			for (let factor = 1, more = true; more && start < end; factor *= 128) {
				const byte = source[start++]!;
				id += (byte & 127) * factor;
				more = byte >= 128;
			}
			const key = keysOf(method)?.keys.get(id);
			if (!key) return fail("BAD_ARGUMENTS", `There is no key ${id} in config`);
			let nonce = new Uint8Array(NONCE_SIZE);
			if (source[start++] !== 0) {
				nonce = source.slice(start, start + NONCE_SIZE);
				start += NONCE_SIZE;
			}
			const size = end - start - TAG_SIZE;
			if (size !== limit - at) fail("LOGICAL_ERROR", `Can't decrypt data, uncompressed_size ${limit - at} is wrong, expected ${size}`);
			const text = gcmSivDecrypt(key, nonce, source.subarray(start, end));
			if (!text) return fail("OPENSSL_ERROR", "error:00000000:lib(0)::reason(0)");
			out.set(text, at);
		},
	};
}

function encryptingFamily(name: string, method: number): CodecFamily {
	const codec = encryptingCodec(name, method);
	return {
		name,
		method,
		make(args) {
			if (args && args.length > 0) fail("ILLEGAL_SYNTAX_FOR_CODEC_TYPE", `Codec ${name} must not have parameters, given ${args.length}`);
			return codec;
		},
	};
}

export const aes128GcmSiv = encryptingFamily("AES_128_GCM_SIV", AES_128);
export const aes256GcmSiv = encryptingFamily("AES_256_GCM_SIV", AES_256);
