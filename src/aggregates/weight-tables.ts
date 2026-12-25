/** Tables of keys with a sum of 64 bits for each. */
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { crc32cWords } from "../common/hash/index.ts";
import { type BytesHash, BytesTable, wordAt, type WordHash, WordTable, writeWords } from "./hash-tables.ts";
import { grown } from "./support.ts";

/** Sums with 64 bits that wrap around, one for each number of a key. */
export class Weights {
	#words: Uint32Array;

	constructor(length = 4) {
		this.#words = new Uint32Array(2 * length);
	}

	add(number: number, low: number, top: number): void {
		if (2 * number + 1 >= this.#words.length) this.#words = grown(this.#words, 2 * number + 2);
		const words = this.#words;
		const sum = words[2 * number]! + (low >>> 0);
		words[2 * number] = sum;
		words[2 * number + 1]! += (top >>> 0) + (sum >= 4294967296 ? 1 : 0);
	}

	set(number: number, low: number, top: number): void {
		this.add(number, 0, 0);
		this.#words[2 * number] = low;
		this.#words[2 * number + 1] = top;
	}

	get(number: number): number {
		return this.#words[2 * number + 1]! * 4294967296 + this.#words[2 * number]!;
	}

	/** Twice the sum, which also wraps around. */
	doubled(number: number): number {
		const low = this.#words[2 * number]!;
		return ((this.#words[2 * number + 1]! * 2 + (low >>> 31)) >>> 0) * 4294967296 + ((low << 1) >>> 0);
	}

	isZero(number: number): boolean {
		return (this.#words[2 * number + 1]! | this.#words[2 * number]!) === 0;
	}

	addFrom(number: number, other: Weights, from: number): void {
		this.add(number, other.#words[2 * from]!, other.#words[2 * from + 1]!);
	}

	write(number: number, output: ByteWriter): void {
		output.u32(this.#words[2 * number]!);
		output.u32(this.#words[2 * number + 1]!);
	}

	clone(): Weights {
		const copy = new Weights(0);
		copy.#words = this.#words.slice();
		return copy;
	}
}

/** `HashCRC32` of values with 128 and 256 bits. */
export const wideCrc: BytesHash = (bytes, start, end) => {
	let hash = -1;
	for (let at = start; at < end; at += 8) hash = crc32cWords(hash, wordAt(bytes, at), wordAt(bytes, at + 4));
	return hash;
};

/** Keys with the same number of bytes each: up to 8 of them are given as two words. */
export class WeightTable {
	readonly #width: number;
	readonly #hash: WordHash | BytesHash;
	readonly words: WordTable | undefined;
	readonly bytes: BytesTable | undefined;
	readonly weights: Weights;

	constructor(width: number, hash: WordHash | BytesHash, copied?: WeightTable) {
		this.#width = width;
		this.#hash = hash;
		if (copied) {
			this.words = copied.words?.clone();
			this.bytes = copied.bytes?.clone();
		} else if (typeof hash === "string") this.words = new WordTable(4, hash, true);
		else this.bytes = new BytesTable(4, hash, width);
		this.weights = copied ? copied.weights.clone() : new Weights();
	}

	get size(): number {
		return (this.words ?? this.bytes!).size;
	}

	/** The numbers of the keys in the order of the table. */
	order(): Int32Array {
		if (this.bytes) return this.bytes.order();
		const order = new Int32Array(this.size);
		let at = 0;
		this.words!.each((_low, _top, number) => {
			order[at++] = number;
		});
		return order;
	}

	addAll(other: WeightTable): void {
		if (this.bytes)
			for (const from of other.bytes!.order()) this.weights.addFrom(this.bytes.number(other.bytes!.key(from)), other.weights, from);
		else other.words!.each((low, top, from) => this.weights.addFrom(this.words!.number(low, top), other.weights, from));
	}

	clone(): WeightTable {
		return new WeightTable(this.#width, this.#hash, this);
	}

	/** Writes the keys in the order of the table, each followed by its sum if wanted. */
	writeKeys(output: ByteWriter, withWeights: boolean): void {
		if (this.bytes) {
			for (const number of this.bytes.order()) {
				output.append(this.bytes.key(number));
				if (withWeights) this.weights.write(number, output);
			}
			return;
		}
		this.words!.each((low, top, number) => {
			writeWords(output, low, top, this.#width);
			if (withWeights) this.weights.write(number, output);
		});
	}

	write(output: ByteWriter): void {
		output.varUInt(this.size);
		this.writeKeys(output, true);
	}

	/** Reads what {@link write} has written into an empty table. Some functions of Proton make room first and others do not. */
	read(input: ByteReader, hasRoom = false): this {
		const size = input.varUInt();
		if (hasRoom) {
			input.need(size * (this.#width + 8));
			(this.words ?? this.bytes!).reserve(size);
		}
		for (let i = 0; i < size; i++) {
			const number = this.bytes ? this.bytes.number(input.take(this.#width)) : this.#readWords(input);
			this.weights.set(number, input.u32(), input.u32());
		}
		return this;
	}

	#readWords(input: ByteReader): number {
		const width = this.#width;
		const low = width === 1 ? input.u8() : width === 2 ? input.u16() : input.i32();
		return this.words!.number(low, width === 8 ? input.i32() : 0);
	}
}
