import { ByteReader, ByteWriter } from "../../common/bytes.ts";
import { aesEncrypt } from "../../common/crypto/modes.ts";
import { DbError, toDbError } from "../../common/errors.ts";
import { sipHash64, sipHash128Keyed } from "../../common/hash/sip.ts";
import { quoteString } from "../../parser/index.ts";
import type { Files, OpenFile } from "../files.ts";

/** Files that are encrypted with AES as Proton does it: a header with the key's fingerprint and a random start, and the text in counter mode. */

const HEADER = 64;
const SIGNATURE = "ENC";
const VERSION = 2;
const BLOCK = 16;

/** Bytes of the key by the number of the algorithm in a header. */
const keySizes = [16, 24, 32];
export const algorithms = ["aes_128_ctr", "aes_192_ctr", "aes_256_ctr"];

export interface EncryptionKeys {
	/** All keys that files may have been written with, by their fingerprints. */
	readonly all: ReadonlyMap<bigint, Uint8Array>;
	/** The key for new files. */
	readonly current: Uint8Array;
	readonly algorithm: number;
}

export const keyFingerprint = (key: Uint8Array): bigint =>
	BigInt.asUintN(128, sipHash128Keyed(0x4368456e63727970n, 0x7465644469736b46n, key));

/** What older versions wrote into the header. */
const oldFingerprint = (key: Uint8Array, id: bigint): bigint => id | ((sipHash64(key) & 15n) << 64n);

/** Puts keys together. Those without an id are only known by their fingerprints. */
export function encryptionKeys(
	byId: ReadonlyMap<bigint, Uint8Array>,
	others: readonly Uint8Array[],
	current: Uint8Array,
	algorithm: number,
): EncryptionKeys {
	const all = new Map<bigint, Uint8Array>();
	for (const [id, key] of byId) all.set(keyFingerprint(key), key).set(oldFingerprint(key, id), key);
	for (const key of others) all.set(keyFingerprint(key), key);
	return { all, current, algorithm };
}

/** Throws if a key does not fit to the algorithm. */
export function checkKeySize(key: Uint8Array, algorithm: number): void {
	if (key.length === 0) throw new DbError("BAD_ARGUMENTS", "Encryption key must not be empty");
	const expected = keySizes[algorithm];
	if (key.length === expected) return;
	throw new DbError("BAD_ARGUMENTS", `Got an encryption key with unexpected size ${key.length}, the size should be ${expected}`);
}

const failed = (message: string): DbError => new DbError("DATA_ENCRYPTION_ERROR", message);

/** The key and the start of the counter of one file. */
interface Cipher {
	readonly key: Uint8Array;
	readonly start: Uint8Array;
}

/** Encrypts or decrypts a piece of a text; `offset` is its place in the text. */
function crypt({ key, start }: Cipher, offset: number, bytes: Uint8Array): Uint8Array {
	const skipped = offset % BLOCK;
	const counter = start.slice();
	let carry = (offset - skipped) / BLOCK;
	for (let i = BLOCK - 1; i >= 0 && carry > 0; i--) {
		carry += counter[i]!;
		counter[i] = carry % 256;
		carry = Math.floor(carry / 256);
	}
	if (skipped === 0) return aesEncrypt("ctr", key, bytes, counter);
	const padded = new Uint8Array(skipped + bytes.length);
	padded.set(bytes, skipped);
	return aesEncrypt("ctr", key, padded, counter).subarray(skipped);
}

function writeHeader(fingerprint: bigint, algorithm: number, start: Uint8Array): Uint8Array {
	const out = new ByteWriter(HEADER);
	out.text(SIGNATURE);
	out.u16(VERSION);
	out.u16(algorithm);
	out.u64(fingerprint & 0xffff_ffff_ffff_ffffn);
	out.u64(fingerprint >> 64n);
	out.append(start);
	const header = new Uint8Array(HEADER);
	header.set(out.view());
	return header;
}

function readHeader(bytes: Uint8Array, keys: EncryptionKeys, path: string): Cipher {
	try {
		if (bytes.length < HEADER) throw new DbError("CANNOT_READ_ALL_DATA", "Cannot read all data");
		const input = new ByteReader(bytes);
		if (!input.tryText(SIGNATURE)) throw failed("Wrong signature, this is not an encrypted file");
		let version = input.u16();
		const isBig = version === 0x0100;
		if (isBig) version = 1;
		if (version < 1 || version > VERSION) throw failed(`Version ${version} of the header is not supported`);
		let algorithm = input.u16();
		if (isBig) algorithm = ((algorithm & 255) << 8) | (algorithm >> 8);
		if (algorithm >= algorithms.length) throw failed(`Algorithm ${algorithm} is not supported`);
		let fingerprint: bigint;
		if (version < 2) {
			const id = input.take(8).slice();
			if (isBig) id.reverse();
			fingerprint = new ByteReader(id).u64() | (BigInt(input.u8()) << 64n);
		} else fingerprint = input.u64() | (input.u64() << 64n);
		const start = input.take(BLOCK).slice();
		const key = keys.all.get(fingerprint);
		if (!key) throw failed(`Not found an encryption key required to decipher file ${quoteString(path)}`);
		return { key, start };
	} catch (error) {
		const { codeName, message } = toDbError(error);
		throw new DbError(codeName, `${message}: While reading the header of encrypted file ${quoteString(path)}`);
	}
}

const sizeOfText = (size: number): number => Math.max(0, size - HEADER);

class EncryptedFile implements OpenFile {
	readonly path: string;
	readonly #file: OpenFile;
	readonly #keys: EncryptionKeys;
	#cipher: Cipher | undefined;

	constructor(path: string, file: OpenFile, keys: EncryptionKeys) {
		this.path = path;
		this.#file = file;
		this.#keys = keys;
	}

	/** Empty files have no header. */
	#getCipher(): Cipher {
		if (this.#cipher) return this.#cipher;
		if (this.#file.size() > 0) this.#cipher = readHeader(this.#file.read(0, HEADER), this.#keys, this.path);
		else {
			const { current: key, algorithm } = this.#keys;
			const start = crypto.getRandomValues(new Uint8Array(BLOCK));
			this.#file.append(writeHeader(keyFingerprint(key), algorithm, start));
			this.#cipher = { key, start };
		}
		return this.#cipher;
	}

	size(): number {
		return sizeOfText(this.#file.size());
	}

	read(offset: number, length: number): Uint8Array {
		const count = Math.min(length, this.size() - offset);
		if (count <= 0) return new Uint8Array(0);
		return crypt(this.#getCipher(), offset, this.#file.read(offset + HEADER, count));
	}

	append(bytes: Uint8Array): void {
		this.write(this.size(), bytes);
	}

	write(offset: number, bytes: Uint8Array): void {
		if (bytes.length === 0) return;
		const cipher = this.#getCipher();
		this.#file.write(offset + HEADER, crypt(cipher, offset, bytes));
	}

	truncate(size: number): void {
		if (size === 0) this.#cipher = undefined;
		this.#file.truncate(size === 0 ? 0 : size + HEADER);
	}

	sync(): void {
		this.#file.sync();
	}

	close(): void {
		this.#file.close();
	}
}

/** Other files with everything encrypted that is in them. Names of files stay as they are. */
export class EncryptedFiles implements Files {
	readonly root: string | undefined;
	readonly #files: Files;
	readonly #keys: EncryptionKeys;
	/** These are only there if the files behind have them, since callers look whether they have to wait. */
	readonly prepare?: NonNullable<Files["prepare"]>;
	readonly settle?: NonNullable<Files["settle"]>;
	readonly room?: NonNullable<Files["room"]>;
	readonly syncFolder?: NonNullable<Files["syncFolder"]>;

	constructor(files: Files, keys: EncryptionKeys) {
		this.root = files.root;
		this.#files = files;
		this.#keys = keys;
		if (files.prepare) this.prepare = files.prepare.bind(files);
		if (files.settle) this.settle = files.settle.bind(files);
		if (files.room) this.room = files.room.bind(files);
		if (files.syncFolder) this.syncFolder = files.syncFolder.bind(files);
	}

	exists(path: string): boolean {
		return this.#files.exists(path);
	}

	isFolder(path: string): boolean {
		return this.#files.isFolder(path);
	}

	size(path: string): number {
		return sizeOfText(this.#files.size(path));
	}

	modified(path: string): number {
		return this.#files.modified(path);
	}

	read(path: string): Uint8Array {
		const bytes = this.#files.read(path);
		if (bytes.length === 0) return bytes;
		return crypt(readHeader(bytes.subarray(0, HEADER), this.#keys, path), 0, bytes.subarray(HEADER));
	}

	write(path: string, bytes: Uint8Array, options?: { sync?: boolean }): void {
		if (bytes.length === 0) {
			this.#files.write(path, bytes, options);
			return;
		}
		const { current: key, algorithm } = this.#keys;
		const start = crypto.getRandomValues(new Uint8Array(BLOCK));
		const all = new Uint8Array(HEADER + bytes.length);
		all.set(writeHeader(keyFingerprint(key), algorithm, start));
		all.set(crypt({ key, start }, 0, bytes), HEADER);
		this.#files.write(path, all, options);
	}

	open(path: string, mode: "read" | "write"): OpenFile {
		return new EncryptedFile(path, this.#files.open(path, mode), this.#keys);
	}

	list(path: string): string[] {
		return this.#files.list(path);
	}

	makeFolder(path: string): void {
		this.#files.makeFolder(path);
	}

	rename(from: string, to: string): void {
		this.#files.rename(from, to);
	}

	link(from: string, to: string): void {
		this.#files.link(from, to);
	}

	remove(path: string): void {
		this.#files.remove(path);
	}

	free(): number {
		return this.#files.free();
	}

	capacity(): number {
		return this.#files.capacity();
	}
}
