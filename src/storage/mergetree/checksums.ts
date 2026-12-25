import { ByteReader, ByteWriter } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import { cityHash128SeededInto, SipHash } from "../../common/hash/index.ts";

const blockSize = 2048;

/** The hash of a file as it is in `checksums.txt`: blocks of 2048 bytes, each hashed with the hash so far as its seed. */
export class FileHasher {
	readonly #state = new Int32Array(4);
	readonly #rest = new Uint8Array(blockSize);
	#filled = 0;
	size = 0;

	update(bytes: Uint8Array): void {
		this.size += bytes.length;
		let position = 0;
		if (this.#filled > 0) {
			position = Math.min(blockSize - this.#filled, bytes.length);
			this.#rest.set(bytes.subarray(0, position), this.#filled);
			this.#filled += position;
			if (this.#filled < blockSize) return;
			cityHash128SeededInto(this.#rest, 0, blockSize, this.#state, this.#state);
			this.#filled = 0;
		}
		for (; position + blockSize <= bytes.length; position += blockSize) {
			cityHash128SeededInto(bytes, position, position + blockSize, this.#state, this.#state);
		}
		this.#rest.set(bytes.subarray(position));
		this.#filled = bytes.length - position;
	}

	/** 16 bytes, low half first. More can be added after. */
	digest(): Uint8Array {
		const state = this.#state.slice();
		if (this.#filled > 0) cityHash128SeededInto(this.#rest, 0, this.#filled, state, state);
		return new Uint8Array(state.buffer);
	}
}

export function hashFile(bytes: Uint8Array): Uint8Array {
	const hasher = new FileHasher();
	hasher.update(bytes);
	return hasher.digest();
}

export interface FileChecksum {
	readonly size: number;
	/** 16 bytes. */
	readonly hash: Uint8Array;
	/** For files of compressed blocks: size and hash of what is in them. */
	readonly uncompressed?: { readonly size: number; readonly hash: Uint8Array } | undefined;
}

const equalBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((byte, i) => byte === b[i]);

function checkSame(name: string, a: FileChecksum, b: FileChecksum, uncompressed: boolean): void {
	if (a.uncompressed && uncompressed) {
		if (!b.uncompressed) throw new DbError("CHECKSUM_DOESNT_MATCH", `No uncompressed checksum for file ${name}`);
		if (a.uncompressed.size !== b.uncompressed.size)
			throw new DbError("BAD_SIZE_OF_FILE_IN_DATA_PART", `Unexpected uncompressed size of file ${name} in data part`);
		if (!equalBytes(a.uncompressed.hash, b.uncompressed.hash))
			throw new DbError("CHECKSUM_DOESNT_MATCH", `Checksum mismatch for uncompressed file ${name} in data part`);
		return;
	}
	if (a.size !== b.size) throw new DbError("BAD_SIZE_OF_FILE_IN_DATA_PART", `Unexpected size of file ${name} in data part`);
	if (!equalBytes(a.hash, b.hash)) throw new DbError("CHECKSUM_DOESNT_MATCH", `Checksum mismatch for file ${name} in data part`);
}

/** Names of files that hold no values and are not in `checksums.txt`. */
export const filesWithoutChecksum: ReadonlySet<string> = new Set([
	"checksums.txt",
	"columns.txt",
	"default_compression_codec.txt",
	"txn_version.txt",
	"metadata_version.txt",
]);

/** Compresses and decompresses the body of `checksums.txt`. */
export interface BlockCompression {
	compress(bytes: Uint8Array): Uint8Array;
	decompress(bytes: Uint8Array): Uint8Array;
}

const title = "checksums format version: ";
const toHex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Sizes and hashes of the files of a part. */
export class Checksums {
	readonly #files = new Map<string, FileChecksum>();

	add(name: string, checksum: FileChecksum): void {
		this.#files.set(name, checksum);
	}

	/** Adds a file that is not compressed. */
	addPlain(name: string, bytes: Uint8Array): void {
		this.add(name, { size: bytes.length, hash: hashFile(bytes) });
	}

	addAll(other: Checksums): void {
		for (const [name, checksum] of other.#files) this.#files.set(name, checksum);
	}

	get(name: string): FileChecksum | undefined {
		return this.#files.get(name);
	}

	has(name: string): boolean {
		return this.#files.has(name);
	}

	delete(name: string): void {
		this.#files.delete(name);
	}

	get empty(): boolean {
		return this.#files.size === 0;
	}

	/** Files in the order of their names. */
	entries(): [string, FileChecksum][] {
		return [...this.#files].sort(([a], [b]) => (a < b ? -1 : 1));
	}

	names(): string[] {
		return [...this.#files.keys()].sort();
	}

	get totalSize(): number {
		let total = 0;
		for (const { size } of this.#files.values()) total += size;
		return total;
	}

	/** Throws if the files are not the same. Compares what is inside of compressed files if `uncompressed` is set. */
	checkEqual(other: Checksums, uncompressed: boolean): void {
		for (const name of other.names()) {
			if (!this.has(name)) throw new DbError("UNEXPECTED_FILE_IN_DATA_PART", `Unexpected file ${name} in data part`);
		}
		for (const [name, checksum] of this.entries()) {
			const theirs = other.get(name);
			if (!theirs) throw new DbError("NO_FILE_IN_DATA_PART", `No file ${name} in data part`);
			checkSame(name, checksum, theirs, uncompressed);
		}
	}

	write(compression: BlockCompression): Uint8Array {
		const body = new ByteWriter(64 * this.#files.size + 16);
		const writeOne = (size: number, hash: Uint8Array): void => {
			body.varUInt(size);
			body.append(hash);
		};
		body.varUInt(this.#files.size);
		for (const [name, { size, hash, uncompressed }] of this.entries()) {
			body.string(name);
			writeOne(size, hash);
			body.u8(uncompressed ? 1 : 0);
			if (uncompressed) writeOne(uncompressed.size, uncompressed.hash);
		}
		const file = new ByteWriter();
		file.text(`${title}4\n`);
		for (let start = 0; start < body.length; start += 65536) {
			file.append(compression.compress(body.view().subarray(start, Math.min(body.length, start + 65536))));
		}
		return file.copy();
	}

	static read(bytes: Uint8Array, compression: BlockCompression): Checksums {
		const input = new ByteReader(bytes);
		if (!input.tryText(title)) throw new DbError("CANNOT_PARSE_INPUT_ASSERTION_FAILED", `Cannot parse input: expected '${title}'`);
		const version = readLine(input);
		const result = new Checksums();
		switch (version) {
			case "1":
				throw new DbError("FORMAT_VERSION_TOO_OLD", "Checksums format is too old");
			case "2":
				result.#readText(input);
				return result;
			case "3":
				result.#readBinary(input);
				return result;
			case "4":
				result.#readBinary(new ByteReader(compression.decompress(bytes.subarray(input.position))));
				return result;
		}
		throw new DbError("UNKNOWN_FORMAT", `Bad checksums format version: ${version}`);
	}

	#readBinary(input: ByteReader): void {
		const count = input.varUInt();
		for (let i = 0; i < count; i++) {
			const name = input.string();
			const size = input.varUInt();
			const hash = input.take(16).slice();
			const uncompressed = input.u8() ? { size: input.varUInt(), hash: input.take(16).slice() } : undefined;
			this.add(name, { size, hash, uncompressed });
		}
	}

	#readText(input: ByteReader): void {
		const count = Number(readLine(input).split(" ")[0]);
		const value = (): string => readLine(input).replace(/^\t[a-z ]*: /, "");
		const hash = (): Uint8Array => new Uint8Array(BigUint64Array.from(value().split(" "), BigInt).buffer);
		for (let i = 0; i < count; i++) {
			const name = readLine(input);
			const size = Number(value());
			const fileHash = hash();
			const uncompressed = value() === "1" ? { size: Number(value()), hash: hash() } : undefined;
			this.add(name, { size, hash: fileHash, uncompressed });
		}
	}

	/** One hash for all files, in the three ways that `system.parts` has it. 32 hexadecimal digits each. */
	totals(): { all: string; uncompressed: string; insideCompressed: string } {
		const all = new SipHash();
		const uncompressed = new SipHash();
		const inside = new SipHash();
		for (const [name, checksum] of this.entries()) {
			const target = checksum.uncompressed ? inside : uncompressed;
			for (const hash of [all, target]) {
				hash.updateWords(name.length, 0);
				hash.updateText(name);
			}
			all.update(checksum.hash);
			target.update(checksum.uncompressed ? checksum.uncompressed.hash : checksum.hash);
		}
		const hex = (hash: SipHash): string => {
			const words = new Int32Array(4);
			hash.finish128(words);
			// Two numbers of 64 bits, the lower one first.
			const bytes = new Uint8Array(words.buffer);
			return toHex(bytes.slice(0, 8).reverse()) + toHex(bytes.slice(8).reverse());
		};
		return { all: hex(all), uncompressed: hex(uncompressed), insideCompressed: hex(inside) };
	}

	/** Hash of all files as 16 bytes; stands for a projection among the files of the part. */
	totalHash(): Uint8Array {
		const bytes = Uint8Array.from(this.totals().all.match(/../g)!, (pair) => Number.parseInt(pair, 16));
		bytes.subarray(0, 8).reverse();
		bytes.subarray(8).reverse();
		return bytes;
	}
}

function readLine(input: ByteReader): string {
	const start = input.position;
	let end = start;
	while (end < input.end && input.bytes[end] !== 10) end++;
	const line = input.text(end - start);
	if (end < input.end) input.position++;
	return line;
}
