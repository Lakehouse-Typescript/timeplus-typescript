/** Decompression of xz. */
import { crc32 } from "../../hash/crc.ts";
import { type ByteTransform, joinBytes, NO_BYTES, OutputWindow, PendingInput } from "../transform.ts";
import { branchFilters, deltaFilter, type Filter } from "./branch-filters.ts";
import { Lzma2Decoder } from "./lzma-decode.ts";
import { type Check, checkSizes, FILTER_DELTA, FILTER_LZMA2, newCheck, writeSize, XZ_END_MAGIC, XZ_MAGIC, xzFailed } from "./xz-format.ts";

/** Proton stops when a stream needs more memory. */
const MOST_MEMORY = 500 * 2 ** 20;
/** The dictionary is most of the memory, the rest has about this size. */
const OTHER_MEMORY = 1 << 16;

const damaged = (): never => xzFailed("LZMA_DATA_ERROR");

/** Reads the numbers of a header. */
class HeaderReader {
	readonly #bytes: Uint8Array;
	readonly #end: number;
	at: number;

	constructor(bytes: Uint8Array, at: number, end: number) {
		this.#bytes = bytes;
		this.at = at;
		this.#end = end;
	}

	byte(): number {
		if (this.at >= this.#end) damaged();
		return this.#bytes[this.at++]!;
	}

	/** A number with 7 bits in each byte. */
	size(): number {
		let value = 0;
		for (let i = 0; i < 9; i++) {
			const byte = this.byte();
			value += (byte & 127) * 2 ** (7 * i);
			if (byte < 128) {
				if (byte === 0 && i > 0) damaged();
				return value;
			}
		}
		return damaged();
	}
}

/** Runs output through a filter, which may need some of the bytes behind the current ones. */
class FilterStep {
	readonly #filter: Filter;
	#rest = NO_BYTES;

	constructor(filter: Filter) {
		this.#filter = filter;
	}

	push(bytes: Uint8Array): Uint8Array {
		const all = this.#rest.length === 0 ? bytes : joinBytes([this.#rest, bytes]);
		const done = this.#filter(all, all.length);
		this.#rest = all.slice(done);
		return all.subarray(0, done);
	}

	/** Bytes at the end that are too few for the filter stay as they are. */
	finish(): Uint8Array {
		const rest = this.#rest;
		this.#rest = NO_BYTES;
		return rest;
	}
}

interface XzBlock {
	readonly decoder: Lzma2Decoder;
	readonly window: OutputWindow;
	/** In the order in which they come after the decompression. */
	readonly filters: readonly FilterStep[];
	readonly check: Check | undefined;
	readonly headerSize: number;
	readonly wantedPacked: number | undefined;
	readonly wantedSize: number | undefined;
	packed: number;
	size: number;
}

export class XzDecompressor implements ByteTransform {
	readonly #input = new PendingInput();
	/** What comes next in the input. */
	#state: "header" | "block" | "data" | "check" | "end" | "padding" = "header";
	#streams = 0;
	#checkKind = 0;
	#block: XzBlock | undefined;
	/** The sizes of the blocks as the index at the end should have them. */
	#index: number[] = [];
	#blocks = 0;
	#output: Uint8Array[] = [];

	push(chunk: Uint8Array): Uint8Array {
		this.#input.append(chunk);
		while (this.#step()) {}
		const output = this.#output;
		this.#output = [];
		return output.length === 0 ? NO_BYTES : joinBytes(output);
	}

	finish(): Uint8Array {
		if (this.#state !== "padding") xzFailed("LZMA_BUF_ERROR");
		if (this.#input.size > 0) damaged();
		return NO_BYTES;
	}

	/** Does the next part, or gives false if it is not there yet. */
	#step(): boolean {
		switch (this.#state) {
			case "header":
				return this.#readHeader();
			case "block":
				return this.#readBlockHeader();
			case "data":
				return this.#readData();
			case "check":
				return this.#readCheck();
			case "end":
				return this.#readIndex();
			case "padding":
				return this.#readPadding();
		}
	}

	#emit(bytes: Uint8Array): void {
		if (bytes.length > 0) this.#output.push(bytes);
	}

	#readHeader(): boolean {
		const { bytes, start, size } = this.#input;
		for (let i = 0; i < Math.min(size, XZ_MAGIC.length); i++) {
			if (bytes[start + i] !== XZ_MAGIC[i]) xzFailed(this.#streams === 0 ? "LZMA_FORMAT_ERROR" : "LZMA_DATA_ERROR");
		}
		if (size < 12) return false;
		if (crc32(bytes, start + 6, start + 8) !== readWord(bytes, start + 8)) damaged();
		if (bytes[start + 6] !== 0 || bytes[start + 7]! > 15) xzFailed("LZMA_OPTIONS_ERROR");
		this.#checkKind = bytes[start + 7]!;
		this.#index = [];
		this.#blocks = 0;
		this.#input.start += 12;
		this.#state = "block";
		return true;
	}

	#readBlockHeader(): boolean {
		const { bytes, start, size } = this.#input;
		if (size === 0) return false;
		if (bytes[start] === 0) {
			this.#state = "end";
			return true;
		}
		const headerSize = 4 * bytes[start]! + 4;
		if (size < headerSize) return false;
		const end = start + headerSize - 4;
		if (crc32(bytes, start, end) !== readWord(bytes, end)) damaged();
		const flags = bytes[start + 1]!;
		if (flags & 0x3c) xzFailed("LZMA_OPTIONS_ERROR");
		const reader = new HeaderReader(bytes, start + 2, end);
		const wantedPacked = flags & 0x40 ? reader.size() : undefined;
		const wantedSize = flags & 0x80 ? reader.size() : undefined;
		const count = (flags & 3) + 1;
		const filters: FilterStep[] = [];
		let dictionarySize = 0;
		for (let i = 1; i <= count; i++) {
			const kind = reader.size();
			const properties = Array.from({ length: reader.size() }, () => reader.byte());
			if ((kind === FILTER_LZMA2) !== (i === count)) xzFailed("LZMA_OPTIONS_ERROR");
			if (kind === FILTER_LZMA2) dictionarySize = readDictionarySize(properties);
			else filters.unshift(new FilterStep(readFilter(kind, properties)));
		}
		while (reader.at < end) if (reader.byte() !== 0) xzFailed("LZMA_OPTIONS_ERROR");
		if (dictionarySize + OTHER_MEMORY > MOST_MEMORY) xzFailed("LZMA_MEMLIMIT_ERROR");
		const window = new OutputWindow();
		this.#block = {
			decoder: new Lzma2Decoder(window, dictionarySize, damaged),
			window,
			filters,
			check: newCheck(this.#checkKind),
			headerSize,
			wantedPacked,
			wantedSize,
			packed: 0,
			size: 0,
		};
		this.#input.start += headerSize;
		this.#state = "data";
		return true;
	}

	#readData(): boolean {
		const input = this.#input;
		const block = this.#block!;
		const { decoder, window, filters } = block;
		let used = 0;
		for (;;) {
			used = decoder.decode(input.bytes, input.start, input.end);
			const size = Math.abs(used);
			input.start += size;
			block.packed += size;
			// A part of the output at a time, so that it need not all be in the window.
			if (used > 0 && window.untaken < 1 << 20) continue;
			this.#pass(window.take(), 0);
			if (used <= 0) break;
		}
		if (used === 0) return false;
		for (const [i, filter] of filters.entries()) this.#pass(filter.finish(), i + 1);
		if (block.wantedPacked !== undefined && block.wantedPacked !== block.packed) damaged();
		if (block.wantedSize !== undefined && block.wantedSize !== block.size) damaged();
		this.#state = "check";
		return true;
	}

	/** Sends bytes of the current block through its filters, from the one with a number on. */
	#pass(bytes: Uint8Array, first: number): void {
		const block = this.#block!;
		for (const filter of block.filters.slice(first)) bytes = filter.push(bytes);
		block.size += bytes.length;
		block.check?.update(bytes);
		this.#emit(bytes);
	}

	/** The zeros behind a block, and its check. */
	#readCheck(): boolean {
		const input = this.#input;
		const { check, packed, headerSize, size } = this.#block!;
		const padding = -packed & 3;
		const checkSize = checkSizes[this.#checkKind]!;
		if (input.size < padding + checkSize) return false;
		for (let i = 0; i < padding; i++) if (input.bytes[input.start++] !== 0) damaged();
		const wanted = check?.finish();
		if (wanted?.some((byte, i) => byte !== input.bytes[input.start + i])) damaged();
		input.start += checkSize;
		this.#index.push(...writeSize(headerSize + packed + checkSize), ...writeSize(size));
		this.#blocks++;
		this.#block = undefined;
		this.#state = "block";
		return true;
	}

	/** The index, which has the sizes of all blocks, and the end of the stream. */
	#readIndex(): boolean {
		const input = this.#input;
		const index = [0, ...writeSize(this.#blocks), ...this.#index];
		while (index.length % 4 > 0) index.push(0);
		const size = index.length + 4;
		const { bytes, start } = input;
		for (let i = 0; i < Math.min(index.length, input.size); i++) if (bytes[start + i] !== index[i]) damaged();
		if (input.size < size + 12) return false;
		if (crc32(bytes, start, start + index.length) !== readWord(bytes, start + index.length)) damaged();
		const at = start + size;
		if (XZ_END_MAGIC.some((byte, i) => bytes[at + 10 + i] !== byte)) damaged();
		if (crc32(bytes, at + 4, at + 10) !== readWord(bytes, at)) damaged();
		if ((readWord(bytes, at + 4) >>> 0) * 4 + 4 !== size) damaged();
		if (bytes[at + 8] !== 0 || bytes[at + 9] !== this.#checkKind) damaged();
		input.start = at + 12;
		this.#streams++;
		this.#state = "padding";
		return true;
	}

	/** Between streams there may be zeros, four at a time. */
	#readPadding(): boolean {
		const input = this.#input;
		while (input.size >= 4 && readWord(input.bytes, input.start) === 0) input.start += 4;
		if (input.size === 0) return false;
		if (input.bytes[input.start] !== 0) {
			this.#state = "header";
			return true;
		}
		if (input.size >= 4) damaged();
		return false;
	}
}

const readWord = (bytes: Uint8Array, at: number): number =>
	(bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16) | (bytes[at + 3]! << 24)) >>> 0;

function readDictionarySize(properties: readonly number[]): number {
	const [bits] = properties;
	if (properties.length !== 1 || bits! > 40) xzFailed("LZMA_OPTIONS_ERROR");
	return bits === 40 ? 2 ** 32 - 1 : (2 + (bits! & 1)) * 2 ** ((bits! >> 1) + 11);
}

function readFilter(kind: number, properties: readonly number[]): Filter {
	if (kind === FILTER_DELTA) {
		if (properties.length !== 1) xzFailed("LZMA_OPTIONS_ERROR");
		return deltaFilter(properties[0]! + 1, -1);
	}
	const filter = branchFilters[kind];
	const start = properties.length === 4 ? readWord(Uint8Array.from(properties), 0) : 0;
	if (!filter || (properties.length !== 0 && properties.length !== 4) || start % filter.alignment !== 0) {
		return xzFailed("LZMA_OPTIONS_ERROR");
	}
	return filter.make(start | 0, -1);
}
