import type { Column } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { cityHash64Into } from "../../common/hash/city.ts";
import { rawBytes, serializeKeys } from "../../processors/hash-table/packing.ts";
import type { OpenFile } from "../../storage/files.ts";
import { normalPath, relativePath, type UserFiles } from "../../storage/user-files.ts";
import type { DictionaryArguments } from "../dictionary.ts";
import { makeKeyIndex } from "../key-index.ts";
import { randomBetween } from "../pauses.ts";
import { readValues } from "../row-bytes.ts";
import { RowStore } from "../row-store.ts";
import type { DictionaryStructure } from "../structure.ts";
import { registerCache, settingError } from "./cache.ts";
import { type CacheLifetime, type CacheStore, KeyState, type Lookup } from "./cache-store.ts";
import type { FetchedRows } from "./fetching.ts";

/** Each block begins with its checksum and the number of its keys. */
const HEADER = 16;

/** The length of a value, or of a key that is not a number. */
const LENGTH_BYTES = 8;

/** Entries that nobody uses any more can stay until there are so many. */
const MOST_UNUSED = 1024;

/** Where the row of a key is. */
const Place = { nowhere: 0, inMemory: 1, onDisk: 2, notInSource: 3 } as const;

interface SsdOptions {
	readonly files: UserFiles;
	/** Absolute path of the file. */
	readonly path: string;
	readonly maxPartitions: number;
	readonly blockSize: number;
	/** Blocks of a partition in the file, and of its buffer in memory. */
	readonly fileBlocks: number;
	readonly bufferBlocks: number;
}

function writeLength(bytes: Uint8Array, at: number, length: number): void {
	new DataView(bytes.buffer, bytes.byteOffset).setBigUint64(at, BigInt(length), true);
}

/** Bytes of rows, each with its length in front of it unless all are of the same size. */
interface Written {
	readonly chars: Uint8Array;
	readonly offsets: Uint32Array;
}

/** Blocks that wait until there are enough of them to write them to the file at once. */
class BlockBuffer {
	readonly bytes: Uint8Array;
	/** Entries whose rows are in here. */
	entries: number[] = [];
	/** The block that is being filled. */
	block = 0;
	readonly #blockSize: number;
	#at = HEADER;
	#keys = 0;

	constructor(blockSize: number, blocks: number) {
		this.bytes = new Uint8Array(blockSize * blocks);
		this.#blockSize = blockSize;
	}

	get isFull(): boolean {
		return this.block * this.#blockSize === this.bytes.length;
	}

	/** Writes a row, and returns where its values are, or -1 if there is no room left. */
	write(entry: number, row: number, keys: Written, isSimple: boolean, values: Written): number {
		const keyStart = keys.offsets[row]!;
		const keyLength = keys.offsets[row + 1]! - keyStart;
		const start = values.offsets[row]!;
		const length = values.offsets[row + 1]! - start;
		const size = (isSimple ? 0 : LENGTH_BYTES) + keyLength + LENGTH_BYTES + length;
		if (this.isFull) return -1;
		if (this.#at + size > this.#blockSize) {
			this.#finishBlock();
			if (this.isFull) return -1;
		}
		const { bytes } = this;
		let at = this.block * this.#blockSize + this.#at;
		if (!isSimple) {
			writeLength(bytes, at, keyLength);
			at += LENGTH_BYTES;
		}
		bytes.set(keys.chars.subarray(keyStart, keyStart + keyLength), at);
		at += keyLength;
		writeLength(bytes, at, length);
		at += LENGTH_BYTES;
		bytes.set(values.chars.subarray(start, start + length), at);
		this.#at += size;
		this.#keys++;
		this.entries.push(entry);
		return at;
	}

	#finishBlock(): void {
		const start = this.block * this.#blockSize;
		writeLength(this.bytes, start + 8, this.#keys);
		this.bytes.set(checksum(this.bytes, start, start + this.#blockSize), start);
		this.block++;
		this.#at = HEADER;
		this.#keys = 0;
	}

	clear(): void {
		this.bytes.fill(0);
		this.entries = [];
		this.block = 0;
	}
}

/** The hash of a block without the hash itself. */
function checksum(bytes: Uint8Array, start: number, end: number): Uint8Array {
	const hash = new Int32Array(2);
	cityHash64Into(bytes, start + 8, end, hash, 0);
	return new Uint8Array(hash.buffer);
}

const hashText = (bytes: Uint8Array): string => String(new DataView(bytes.buffer, bytes.byteOffset).getBigUint64(0, true));

function grown<List extends Uint8Array | Float64Array>(list: List, size: number): List {
	if (size <= list.length) return list;
	const next = new (list.constructor as new (size: number) => List)(Math.max(size, 2 * list.length));
	next.set(list);
	return next;
}

/** Keeps the keys in memory and the rows in a file. When that has reached its size, the oldest rows are written over. */
class SsdCache implements CacheStore {
	readonly typeName = "SSDCache";
	readonly #structure: DictionaryStructure;
	readonly #lifetime: CacheLifetime;
	readonly #options: SsdOptions;
	readonly #file: OpenFile;
	/** Blocks that the file has room for, and the one that is written next. */
	#fileBlocks: number;
	#nextBlock = 0;
	readonly #buffers: BlockBuffer[];
	#current = 0;
	/** By number of the first block the entries that were written there. */
	readonly #written = new Map<number, Int32Array>();
	/** Each key is an entry with a number. */
	#index;
	readonly #keys = new RowStore();
	#deadlines = new Float64Array(256);
	/** By entry one of {@link Place}, and the byte that its values begin at. */
	#places = new Uint8Array(256);
	#starts = new Float64Array(256);
	size = 0;

	constructor(structure: DictionaryStructure, lifetime: CacheLifetime, options: SsdOptions) {
		this.#structure = structure;
		this.#lifetime = lifetime;
		this.#options = options;
		const { files, path, blockSize, fileBlocks, bufferBlocks } = options;
		const own = relativePath(files, path);
		files.files.remove(own);
		this.#file = files.files.open(own, "write");
		this.#fileBlocks = fileBlocks;
		this.#buffers = [new BlockBuffer(blockSize, bufferBlocks)];
		this.#index = makeKeyIndex(this.#isSimple);
	}

	get #isSimple(): boolean {
		return this.#structure.id !== undefined;
	}

	get loadFactor(): number {
		const { maxPartitions, fileBlocks, bufferBlocks } = this.#options;
		const full = this.#buffers.length - 1;
		if (full + 1 === maxPartitions) return 1;
		const used = full * bufferBlocks + this.#buffers[this.#current]!.block + this.#nextBlock;
		return used / ((fileBlocks + bufferBlocks) * maxPartitions);
	}

	get bytesAllocated(): number {
		const { blockSize, fileBlocks, bufferBlocks } = this.#options;
		return this.#index.capacity * (this.#isSimple ? 48 : 64) + this.#buffers.length * (bufferBlocks + fileBlocks) * blockSize;
	}

	find(keys: readonly Column[], now: number): Lookup {
		const count = keys[0]!.size;
		const states = new Uint8Array(count);
		const places = new Int32Array(count).fill(-1);
		const entries = this.#index.find(keys, count);
		const wanted: number[] = [];
		for (let i = 0; i < count; i++) {
			const entry = entries[i]!;
			if (entry < 0 || this.#places[entry] === Place.nowhere) continue;
			const deadline = this.#deadlines[entry]!;
			if (now > deadline + this.#lifetime.strictMax) continue;
			states[i] = now > deadline ? KeyState.expired : KeyState.found;
			if (this.#places[entry] === Place.notInSource) continue;
			places[i] = wanted.length;
			wanted.push(entry);
		}
		const { bytes, starts } = this.#readRows(wanted);
		const { attributes } = this.#structure;
		let columns: readonly Column[] | undefined;
		const column = (attribute: number): Column => {
			columns ??= attributes.map(({ nullValue }) => readValues(nullValue, bytes, starts));
			return columns[attribute]!;
		};
		return { states, places, rows: wanted.length, column };
	}

	/** Copies the values of some entries next to each other. */
	#readRows(entries: readonly number[]): { readonly bytes: Uint8Array; readonly starts: Uint32Array } {
		const { blockSize, bufferBlocks } = this.#options;
		const bufferSize = blockSize * bufferBlocks;
		const pieces: Uint8Array[] = new Array(entries.length);
		// Places in the file in order, so that each block is read only once.
		const order = entries.map((_, i) => i).sort((a, b) => this.#starts[entries[a]!]! - this.#starts[entries[b]!]!);
		let block = -1;
		let blockBytes = new Uint8Array(0);
		for (const i of order) {
			const start = this.#starts[entries[i]!]!;
			if (this.#places[entries[i]!] === Place.inMemory) {
				pieces[i] = valuesAt(this.#buffers[Math.floor(start / bufferSize)]!.bytes, start % bufferSize);
				continue;
			}
			const own = Math.floor(start / blockSize);
			if (own !== block) {
				block = own;
				blockBytes = this.#readBlock(block);
			}
			pieces[i] = valuesAt(blockBytes, start % blockSize);
		}
		const starts = new Uint32Array(entries.length);
		let size = 0;
		for (const [i, piece] of pieces.entries()) {
			starts[i] = size;
			size += piece.length;
		}
		const bytes = new Uint8Array(size);
		for (const [i, piece] of pieces.entries()) bytes.set(piece, starts[i]);
		return { bytes, starts };
	}

	#readBlock(block: number): Uint8Array<ArrayBuffer> {
		const { blockSize, path } = this.#options;
		const bytes = this.#file.read(block * blockSize, blockSize).slice();
		if (bytes.length !== blockSize) {
			throw new DbError(
				"AIO_READ_ERROR",
				`GC: AIO failed to read file (${path}). Expected bytes (${blockSize}). Actual bytes (${bytes.length})`,
			);
		}
		const [found, wanted] = [hashText(bytes), hashText(checksum(bytes, 0, blockSize))];
		if (found === wanted) return bytes;
		throw new DbError(
			"CORRUPTED_DATA",
			`Cache data corrupted. Checksum validation failed. Calculated ${wanted} expected in block ${found}, in file ${path}`,
		);
	}

	add({ keys, columns, rows }: FetchedRows, missing: readonly Column[], now: number): void {
		const isSimple = this.#isSimple;
		const { blockSize } = this.#options;
		const values = serializeKeys(columns, rows);
		const keyBytes = isSimple ? numbersAsBytes(keys[0]!) : serializeKeys(keys, rows);
		const longest = blockSize - HEADER - (isSimple ? 1 : 2) * LENGTH_BYTES;
		const entries = this.#entriesOf(keys);
		for (let row = 0; row < rows; row++) {
			const { offsets } = values;
			const length = offsets[row + 1]! - offsets[row]! + keyBytes.offsets[row + 1]! - keyBytes.offsets[row]!;
			if (length > longest) {
				throw new DbError("UNSUPPORTED_METHOD", "Serialized columns size is greater than allowed block size and metadata");
			}
			this.#insert(entries[row]!, row, keyBytes, values);
			this.#deadlines[entries[row]!] = this.#deadline(now);
		}
		for (const entry of this.#entriesOf(missing)) {
			this.#put(entry, Place.notInSource, 0);
			this.#deadlines[entry] = this.#deadline(now);
		}
		if (this.#index.size > 2 * this.size + MOST_UNUSED) this.#forgetUnused();
	}

	/** The numbers of keys, which are added if they are not there yet. */
	#entriesOf(keys: readonly Column[]): Int32Array {
		const rows = keys[0]!.size;
		const added = this.#index.add(keys, rows);
		if (added.length > 0) {
			this.#keys.append(
				keys.map((key) => key.gather(added)),
				added.length,
			);
		}
		this.#deadlines = grown(this.#deadlines, this.#index.size);
		this.#places = grown(this.#places, this.#index.size);
		this.#starts = grown(this.#starts, this.#index.size);
		return this.#index.find(keys, rows);
	}

	#put(entry: number, place: number, start: number): void {
		this.size += Number(place !== Place.nowhere) - Number(this.#places[entry] !== Place.nowhere);
		this.#places[entry] = place;
		this.#starts[entry] = start;
	}

	/** Writes a row to the buffer of the current partition. If that is full, it goes to the file first, or another partition is next. */
	#insert(entry: number, row: number, keys: Written, values: Written): void {
		const { maxPartitions, blockSize, fileBlocks, bufferBlocks } = this.#options;
		for (;;) {
			const isRound = this.#buffers.length === maxPartitions;
			const buffer = this.#buffers[this.#current]!;
			const at = buffer.write(entry, row, keys, this.#isSimple, values);
			if (at >= 0) {
				this.#put(entry, Place.inMemory, this.#current * bufferBlocks * blockSize + at);
				return;
			}
			if (isRound) this.#forgetBlocks(this.#nextBlock);
			if (this.#nextBlock + bufferBlocks <= this.#fileBlocks) this.#flush(buffer);
			else if (!isRound) {
				this.#buffers.push(new BlockBuffer(blockSize, bufferBlocks));
				this.#fileBlocks += fileBlocks;
				this.#current++;
			} else {
				this.#current = (this.#current + 1) % maxPartitions;
				this.#nextBlock = 0;
			}
		}
	}

	/** Forgets the rows of blocks that are about to be written over. */
	#forgetBlocks(first: number): void {
		const { blockSize, bufferBlocks } = this.#options;
		const [start, end] = [first * blockSize, (first + bufferBlocks) * blockSize];
		for (const entry of this.#written.get(first) ?? []) {
			const at = this.#starts[entry]!;
			if (this.#places[entry] === Place.onDisk && at >= start && at < end) this.#put(entry, Place.nowhere, 0);
		}
		this.#written.delete(first);
	}

	#flush(buffer: BlockBuffer): void {
		const { blockSize, bufferBlocks } = this.#options;
		const start = this.#current * bufferBlocks * blockSize;
		const target = this.#nextBlock * blockSize;
		this.#file.write(target, buffer.bytes);
		this.#file.sync();
		for (const entry of buffer.entries) {
			const at = this.#starts[entry]! - start;
			if (this.#places[entry] === Place.inMemory && at >= 0 && at < buffer.bytes.length) this.#put(entry, Place.onDisk, target + at);
		}
		this.#written.set(this.#nextBlock, Int32Array.from(buffer.entries));
		this.#nextBlock += bufferBlocks;
		buffer.clear();
	}

	#deadline(now: number): number {
		const { min, max } = this.#lifetime;
		return min === 0 && max === 0 ? Number.POSITIVE_INFINITY : now + randomBetween(min, max);
	}

	/** Gives the entries that are in use new numbers. */
	#forgetUnused(): void {
		const order = Int32Array.from(this.#index.order().filter((entry) => this.#places[entry] !== Place.nowhere));
		const numbers = new Int32Array(this.#index.size).fill(-1);
		for (const [number, entry] of order.entries()) numbers[entry] = number;
		const renumber = (entries: Iterable<number>): Int32Array =>
			Int32Array.from(entries, (entry) => numbers[entry]!).filter((number) => number >= 0);
		for (const buffer of this.#buffers) buffer.entries = [...renumber(buffer.entries)];
		for (const [block, entries] of this.#written) this.#written.set(block, renumber(entries));
		this.#deadlines = Float64Array.from(order, (entry) => this.#deadlines[entry]!);
		this.#starts = Float64Array.from(order, (entry) => this.#starts[entry]!);
		this.#places = Uint8Array.from(order, (entry) => this.#places[entry]!);
		const keys = this.#keysOf(order);
		this.#keys.keepOnly(order);
		this.#index = makeKeyIndex(this.#isSimple);
		this.#index.add(keys, order.length);
	}

	#keysOf(entries: Int32Array): readonly Column[] {
		const { keyHeader } = this.#structure;
		if (entries.length === 0) return keyHeader.map(({ type }) => type.createColumn());
		const column = this.#keys.pick(entries);
		return keyHeader.map((_, i) => column(i));
	}

	keys(): readonly Column[] {
		const hasRow = (entry: number): boolean => this.#places[entry] === Place.inMemory || this.#places[entry] === Place.onDisk;
		return this.#keysOf(Int32Array.from(this.#index.order().filter(hasRow)));
	}

	close(): void {
		this.#file.close();
	}
}

/** Values together with the length in front of them. */
function valuesAt(bytes: Uint8Array, at: number): Uint8Array {
	const length = new DataView(bytes.buffer, bytes.byteOffset).getUint32(at - LENGTH_BYTES, true);
	return bytes.subarray(at, at + length);
}

function numbersAsBytes(column: Column): Written {
	return { chars: rawBytes(column), offsets: Uint32Array.from({ length: column.size + 1 }, (_, i) => 8 * i) };
}

registerCache("ssd_cache", (args, lifetime) => new SsdCache(args.config.structure, lifetime, readOptions(args)));

function readOptions(args: DictionaryArguments): SsdOptions {
	const { layoutOptions } = args.config;
	const files = args.engine.userFiles;
	const maxPartitions = layoutOptions.number("max_partitions_count", 16);
	const blockSize = layoutOptions.number("block_size", 4096);
	/** The size of something in blocks. */
	const blocks = (name: string, size: number): number => {
		const given = layoutOptions.number(name, size);
		if (given % blockSize === 0) return given / blockSize;
		throw settingError(args, "BAD_ARGUMENTS", name, "must be a multiple of block_size");
	};
	const fileBlocks = blocks("file_size", 4 * 2 ** 30);
	blocks("read_buffer_size", 65536);
	const bufferBlocks = blocks("write_buffer_size", 4096);
	const path = layoutOptions.text("path");
	if (path === "") throw settingError(args, "BAD_ARGUMENTS", "path", "must be specified");
	if (!args.config.isTrusted && !normalPath(path).startsWith(`${files.folder}/`)) {
		throw new DbError("PATH_ACCESS_DENIED", `File path ${path} is not inside ${files.folder}/`);
	}
	return { files, path: `${normalPath(path)}.bin`, maxPartitions, blockSize, fileBlocks, bufferBlocks };
}
