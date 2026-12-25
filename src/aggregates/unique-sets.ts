/** The sets behind the functions that count unique values. States are written in the order of these tables, so they work as in Proton. */
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError, fail } from "../common/errors.ts";
import { crc32cWords } from "../common/hash/index.ts";
import { degreeFor, loaded } from "./hash-tables.ts";
import { grown } from "./support.ts";
import { estimateBiases, rawEstimates, uniqueBiasThreshold } from "./unique-bias.ts";

const MAX_SIZE_DEGREE = 17;
const INITIAL_DEGREE = 4;

/**
 * Sets of hashes with 32 bits, one for each group (`UniquesHashSet`). A set that has more than 65536 of them throws away those whose lowest
 * bit is set, then those with the next one, and so on. All sets share one array of cells.
 */
export class UniqueSets {
	#cells = new Int32Array(1 << INITIAL_DEGREE);
	/** Cells `[0, end)` have been handed out. */
	#end = 0;
	/** Places that were left by sets that have grown, for each degree. */
	readonly #free: number[][] = Array.from({ length: MAX_SIZE_DEGREE + 1 }, () => []);
	#starts = new Uint32Array(1);
	#degrees = new Uint8Array(1);
	#skips = new Uint8Array(1);
	#zeros = new Uint8Array(1);
	#sizes = new Uint32Array(1);
	#count = 0;

	constructor(count = 0) {
		this.ensure(count);
	}

	ensure(count: number): void {
		if (count <= this.#count) return;
		this.#starts = grown(this.#starts, count);
		this.#degrees = grown(this.#degrees, count);
		this.#skips = grown(this.#skips, count);
		this.#zeros = grown(this.#zeros, count);
		this.#sizes = grown(this.#sizes, count);
		for (let id = this.#count; id < count; id++) {
			this.#degrees[id] = INITIAL_DEGREE;
			this.#starts[id] = this.#take(INITIAL_DEGREE);
		}
		this.#count = count;
	}

	/** Finds room for a table; its cells are 0. */
	#take(degree: number): number {
		const start = this.#free[degree]!.pop();
		if (start !== undefined) return start;
		const taken = this.#end;
		this.#end += 1 << degree;
		this.#cells = grown(this.#cells, this.#end);
		return taken;
	}

	#release(id: number): void {
		const start = this.#starts[id]!;
		const degree = this.#degrees[id]!;
		this.#cells.fill(0, start, start + (1 << degree));
		this.#free[degree]!.push(start);
	}

	reset(id: number): void {
		this.#release(id);
		this.#degrees[id] = INITIAL_DEGREE;
		this.#starts[id] = this.#take(INITIAL_DEGREE);
		this.#skips[id] = 0;
		this.#zeros[id] = 0;
		this.#sizes[id] = 0;
	}

	/** Takes in the hashes of rows `[start, end)`, those with a mask byte that is not 0 if there is a mask. `mask[0]` stands for `start`. */
	addToOne(id: number, hashes: Int32Array, start: number, end: number, mask?: Uint8Array): void {
		for (let row = start; row < end; row++) {
			if (mask && mask[row - start] === 0) continue;
			// most rows of long columns bring a value that is known, or one that is skipped
			const cells = this.#cells;
			const from = this.#starts[id]!;
			const last = (1 << this.#degrees[id]!) - 1;
			const skipped = (1 << this.#skips[id]!) - 1;
			for (; row < end; row++) {
				if (mask && mask[row - start] === 0) continue;
				const hash = hashes[row]!;
				if ((hash & skipped) !== 0) continue;
				if (hash === 0) break;
				let place = (hash >>> 15) & last;
				let cell = cells[from + place]!;
				while (cell !== hash && cell !== 0) {
					place = (place + 1) & last;
					cell = cells[from + place]!;
				}
				if (cell === hash) continue;
				cells[from + place] = hash;
				if (++this.#sizes[id]! > (last + 1) >> 1) {
					this.#shrink(id);
					break;
				}
			}
			if (row < end && hashes[row] === 0) this.add(id, 0);
		}
	}

	add(id: number, hash: number): void {
		if ((hash & ((1 << this.#skips[id]!) - 1)) !== 0) return;
		if (hash === 0) {
			if (this.#zeros[id] !== 0) return;
			this.#zeros[id] = 1;
		} else {
			const cells = this.#cells;
			const from = this.#starts[id]!;
			const last = (1 << this.#degrees[id]!) - 1;
			let place = (hash >>> 15) & last;
			let cell = cells[from + place]!;
			while (cell !== 0) {
				if (cell === hash) return;
				place = (place + 1) & last;
				cell = cells[from + place]!;
			}
			cells[from + place] = hash;
		}
		if (++this.#sizes[id]! > 1 << (this.#degrees[id]! - 1)) this.#shrink(id);
	}

	#shrink(id: number): void {
		if (this.#sizes[id]! <= 1 << (MAX_SIZE_DEGREE - 1)) {
			this.#grow(id);
			return;
		}
		while (this.#sizes[id]! > 1 << (MAX_SIZE_DEGREE - 1)) {
			this.#skips[id]!++;
			this.#rehash(id);
		}
	}

	#grow(id: number): void {
		const degree = this.#degrees[id]!;
		const start = this.#take(degree + 1);
		const old = this.#starts[id]!;
		const size = 1 << degree;
		const all = this.#cells;
		all.copyWithin(start, old, old + size);
		this.#release(id);
		this.#starts[id] = start;
		this.#degrees[id] = degree + 1;
		const cells = all.subarray(start, start + 2 * size);
		const last = 2 * size - 1;
		// hashes move to the right where they have to; those that had wrapped around to the start follow at the end
		for (let i = 0; i < size || (i <= last && cells[i] !== 0); i++) {
			const hash = cells[i]!;
			if (hash === 0) continue;
			let place = (hash >>> 15) & last;
			if (place === i) continue;
			while (cells[place] !== 0 && cells[place] !== hash) place = (place + 1) & last;
			if (cells[place] === hash) continue;
			cells[place] = hash;
			cells[i] = 0;
		}
	}

	/** Throws away what has to be skipped and moves the others where they belong. */
	#rehash(id: number): void {
		const start = this.#starts[id]!;
		const size = 1 << this.#degrees[id]!;
		const cells = this.#cells.subarray(start, start + size);
		const skipped = (1 << this.#skips[id]!) - 1;
		const move = (i: number, hash: number) => {
			cells[i] = 0;
			let place = (hash >>> 15) & (size - 1);
			while (cells[place] !== 0) place = (place + 1) & (size - 1);
			cells[place] = hash;
		};
		for (let i = 0; i < size; i++) {
			const hash = cells[i]!;
			if (hash === 0) continue;
			if ((hash & skipped) !== 0) {
				cells[i] = 0;
				this.#sizes[id]!--;
			} else if (((hash >>> 15) & (size - 1)) !== i) move(i, hash);
		}
		for (let i = 0; i < size && cells[i] !== 0; i++) {
			const hash = cells[i]!;
			if (((hash >>> 15) & (size - 1)) !== i) move(i, hash);
		}
	}

	merge(id: number, other: UniqueSets, from: number): void {
		const skip = other.#skips[from]!;
		if (skip > this.#skips[id]!) {
			this.#skips[id] = skip;
			this.#rehash(id);
		}
		if (other.#zeros[from] !== 0) this.add(id, 0);
		// of itself, all is there already
		if (other === this && from === id) return;
		const start = other.#starts[from]!;
		const end = start + (1 << other.#degrees[from]!);
		for (let i = start; i < end; i++) {
			const hash = other.#cells[i]!;
			if (hash !== 0) this.add(id, hash);
		}
	}

	/** A copy of one set. */
	extract(id: number): UniqueSets {
		const copy = new UniqueSets();
		const degree = this.#degrees[id]!;
		const start = this.#starts[id]!;
		copy.#count = 1;
		copy.#degrees[0] = degree;
		copy.#skips[0] = this.#skips[id]!;
		copy.#zeros[0] = this.#zeros[id]!;
		copy.#sizes[0] = this.#sizes[id]!;
		copy.#cells = this.#cells.slice(start, start + (1 << degree));
		copy.#end = 1 << degree;
		return copy;
	}

	/** The estimate of how many values were taken in. */
	size(id: number): number {
		const size = this.#sizes[id]!;
		const skip = this.#skips[id]!;
		if (skip === 0) return size;
		const count = size * 2 ** skip + (crc32cWords(-1, size, 0) & ((1 << skip) - 1));
		// some values had the same hash
		const all = 2 ** 32;
		return Math.floor(all * (Math.log(all) - Math.log(all - count)) + 0.5);
	}

	write(id: number, output: ByteWriter): void {
		output.u8(this.#skips[id]!);
		output.varUInt(this.#sizes[id]!);
		output.reserve(4 * this.#sizes[id]!);
		if (this.#zeros[id] !== 0) output.i32(0);
		const start = this.#starts[id]!;
		const end = start + (1 << this.#degrees[id]!);
		for (let i = start; i < end; i++) if (this.#cells[i] !== 0) output.i32(this.#cells[i]!);
	}

	/** Reads into an empty set. */
	read(id: number, input: ByteReader): void {
		this.#skips[id] = input.u8();
		const count = input.varUInt();
		if (count > 1 << (MAX_SIZE_DEGREE - 1)) throw new DbError("POCO_EXCEPTION", "Cannot read UniquesHashSet: too large size_degree.");
		this.#sizes[id] = count;
		input.need(4 * count);
		const degree = degreeFor(count, INITIAL_DEGREE);
		if (degree !== INITIAL_DEGREE) {
			this.#release(id);
			this.#degrees[id] = degree;
			this.#starts[id] = this.#take(degree);
		}
		const cells = this.#cells;
		const start = this.#starts[id]!;
		const last = (1 << degree) - 1;
		for (let i = 0; i < count; i++) {
			const hash = input.i32();
			if (hash === 0) {
				this.#zeros[id] = 1;
				continue;
			}
			let place = (hash >>> 15) & last;
			while (cells[start + place] !== 0) place = (place + 1) & last;
			cells[start + place] = hash;
		}
	}
}

/** `HyperLogLogCounter` with 2^precision cells for hashes with 32 or 64 bits. */
export class HyperLogLog {
	readonly #precision: number;
	readonly #isWide: boolean;
	readonly #maxRank: number;
	/** The memory of Proton in place of a number of cells for each rank, as `unique_hll12` had it always. */
	readonly #ranks: Uint8Array;
	readonly #counts: Uint32Array;

	constructor(precision: number, isWide: boolean) {
		this.#precision = precision;
		this.#isWide = isWide;
		this.#maxRank = (isWide ? 64 : 32) - precision + 1;
		this.#ranks = new Uint8Array(1 << precision);
		this.#counts = new Uint32Array(this.#maxRank + 1);
		this.#counts[0] = 1 << precision;
	}

	add(low: number, top: number): void {
		const precision = this.#precision;
		const cell = low & ((1 << precision) - 1);
		// the lowest bits after those of the cell
		let rank: number;
		if (this.#isWide) {
			const next = (low >>> precision) | (top << (32 - precision));
			const rest = top >>> precision;
			rank = next !== 0 ? 32 - Math.clz32(next & -next) : rest !== 0 ? 64 - Math.clz32(rest & -rest) : this.#maxRank;
		} else {
			const next = low >>> precision;
			rank = next !== 0 ? 32 - Math.clz32(next & -next) : this.#maxRank;
		}
		this.#raise(cell, rank);
	}

	#raise(cell: number, rank: number): void {
		const known = this.#ranks[cell]!;
		if (rank <= known) return;
		this.#counts[known]!--;
		this.#counts[rank]!++;
		this.#ranks[cell] = rank;
	}

	merge(other: HyperLogLog): void {
		const ranks = other.#ranks;
		for (let cell = 0; cell < ranks.length; cell++) this.#raise(cell, ranks[cell]!);
	}

	clone(): HyperLogLog {
		const copy = new HyperLogLog(this.#precision, this.#isWide);
		copy.#ranks.set(this.#ranks);
		copy.#counts.set(this.#counts);
		return copy;
	}

	/** The estimate; `corrected` is for the function with 2^17 cells, whose mean errors have been measured. */
	size(corrected: boolean): number {
		const cells = 1 << this.#precision;
		let sum = 0n;
		for (let rank = 0; rank <= this.#maxRank; rank++) sum = (sum << 1n) + BigInt(this.#counts[rank]!);
		const mean = Number(sum) / 2 ** this.#maxRank;
		const raw = (((0.7213 / (1 + 1.079 / cells)) * cells * cells) / mean) as number;
		return Math.floor((raw > 2 ** 32 / 30 ? raw : this.#correct(raw, corrected)) + 0.5);
	}

	#correct(raw: number, corrected: boolean): number {
		const cells = 1 << this.#precision;
		const empty = this.#counts[0]!;
		const byEmpty = (estimate: number) => (empty !== 0 ? cells * (Math.log(cells) - Math.log(empty)) : estimate);
		if (!corrected) return raw <= 2.5 * cells ? byEmpty(raw) : raw;
		const estimate = raw <= 5 * cells ? raw - biasOf(raw) : raw;
		const other = byEmpty(estimate);
		return other < uniqueBiasThreshold ? other : estimate;
	}

	/** Writes the memory of Proton: ranks with 5 or 6 bits, then how many cells have each rank, then the number of empty cells. */
	write(output: ByteWriter): void {
		const bits = this.#isWide ? 6 : 5;
		const ranks = this.#ranks;
		output.reserve((ranks.length * bits) / 8 + 256);
		let word = 0;
		let filled = 0;
		for (let cell = 0; cell < ranks.length; cell++) {
			word |= ranks[cell]! << filled;
			filled += bits;
			while (filled >= 8) {
				output.u8(word & 255);
				word >>>= 8;
				filled -= 8;
			}
		}
		for (const count of this.#counts) output.u32(count);
		if (ranks.length >= 65536) output.u32(this.#counts[0]!);
		else output.u16(this.#counts[0]!);
	}

	read(input: ByteReader): this {
		const bits = this.#isWide ? 6 : 5;
		const ranks = this.#ranks;
		const bytes = input.take((ranks.length * bits) / 8);
		let word = 0;
		let filled = 0;
		let at = 0;
		for (let cell = 0; cell < ranks.length; cell++) {
			while (filled < bits) {
				word |= bytes[at++]! << filled;
				filled += 8;
			}
			ranks[cell] = word & ((1 << bits) - 1);
			word >>>= bits;
			filled -= bits;
		}
		for (let rank = 0; rank <= this.#maxRank; rank++) this.#counts[rank] = input.u32();
		if (ranks.length >= 65536) input.u32();
		else input.u16();
		return this;
	}
}

function biasOf(raw: number): number {
	const { length } = rawEstimates;
	let next = 0;
	while (next < length && rawEstimates[next]! < raw) next++;
	if (next === length) return estimateBiases[length - 1]!;
	if (rawEstimates[next] === raw || next === 0) return estimateBiases[next]!;
	const estimate = rawEstimates[next - 1]!;
	const bias = estimateBiases[next - 1]!;
	const slope = (estimateBiases[next]! - bias) / (rawEstimates[next]! - estimate);
	return bias + slope * (raw - estimate);
}

/** So many keys are looked at together. */
const BATCH = 256;

/** The table of keys with 128 bits that are hashes themselves. A key of zeros is kept apart. */
export class HashKeyTable {
	#degree = 3;
	#cells = new Int32Array(4 << 3);
	#hasZero = false;
	size = 0;

	add(a: number, b: number, c: number, d: number): void {
		if ((a | b | c | d) === 0) {
			if (!this.#hasZero) this.size++;
			this.#hasZero = true;
			return;
		}
		const cells = this.#cells;
		const at = this.#find(a, b, c, d);
		if ((cells[at]! | cells[at + 1]! | cells[at + 2]! | cells[at + 3]!) !== 0) return;
		cells[at] = a;
		cells[at + 1] = b;
		cells[at + 2] = c;
		cells[at + 3] = d;
		if (++this.size > 1 << (this.#degree - 1)) this.#grow(this.#degree + (this.#degree >= 23 ? 1 : 2));
	}

	/** Adds the keys of rows `[start, end)`, which are given as four words for each row. */
	addRows(keys: Int32Array, start: number, end: number): void {
		for (let row = start; row < end; row += BATCH) this.#addBatch(keys, 4 * row, 4 * Math.min(row + BATCH, end));
	}

	#addBatch(keys: Int32Array, start: number, end: number): void {
		// The processor loads many places at the same time if nothing depends on what they have.
		const cells = this.#cells;
		const last = cells.length - 4;
		let seen = 0;
		for (let i = start; i < end; i += 4) seen |= cells[(keys[i]! << 2) & last]!;
		loaded.word = seen;
		for (let i = start; i < end; i += 4) this.add(keys[i]!, keys[i + 1]!, keys[i + 2]!, keys[i + 3]!);
	}

	#find(a: number, b: number, c: number, d: number): number {
		const cells = this.#cells;
		const last = cells.length - 4;
		let at = (a << 2) & last;
		for (;;) {
			const e = cells[at]!;
			const f = cells[at + 1]!;
			const g = cells[at + 2]!;
			const h = cells[at + 3]!;
			if ((e === a && f === b && g === c && h === d) || (e | f | g | h) === 0) return at;
			at = (at + 4) & last;
		}
	}

	#grow(degree: number): void {
		const old = this.#cells.length;
		const cells = new Int32Array(4 << degree);
		cells.set(this.#cells);
		this.#cells = cells;
		this.#degree = degree;
		for (let at = 0; at < old || (cells[at]! | cells[at + 1]! | cells[at + 2]! | cells[at + 3]!) !== 0; at += 4) {
			const a = cells[at]!;
			const b = cells[at + 1]!;
			const c = cells[at + 2]!;
			const d = cells[at + 3]!;
			if ((a | b | c | d) === 0) continue;
			const target = this.#find(a, b, c, d);
			if (target === at || (cells[target]! | cells[target + 1]! | cells[target + 2]! | cells[target + 3]!) !== 0) continue;
			cells.copyWithin(target, at, at + 4);
			cells.fill(0, at, at + 4);
		}
	}

	merge(other: HashKeyTable): void {
		if (other.#hasZero) this.add(0, 0, 0, 0);
		const cells = other.#cells;
		for (let at = 0; at < cells.length; at += 4) this.#addCell(cells, at);
	}

	#addCell(cells: Int32Array, at: number): void {
		const a = cells[at]!;
		const b = cells[at + 1]!;
		const c = cells[at + 2]!;
		const d = cells[at + 3]!;
		if ((a | b | c | d) !== 0) this.add(a, b, c, d);
	}

	clone(): HashKeyTable {
		const copy = new HashKeyTable();
		copy.#degree = this.#degree;
		copy.#cells = this.#cells.slice();
		copy.#hasZero = this.#hasZero;
		copy.size = this.size;
		return copy;
	}

	write(output: ByteWriter): void {
		output.varUInt(this.size);
		output.reserve(16 * this.size);
		if (this.#hasZero) for (let i = 0; i < 4; i++) output.i32(0);
		const cells = this.#cells;
		for (let at = 0; at < cells.length; at += 4) {
			if ((cells[at]! | cells[at + 1]! | cells[at + 2]! | cells[at + 3]!) === 0) continue;
			for (let i = at; i < at + 4; i++) output.i32(cells[i]!);
		}
	}

	read(input: ByteReader): this {
		const count = input.varUInt();
		if (count > 100_000_000_000) {
			fail("TOO_LARGE_ARRAY_SIZE", `The size of serialized hash table is suspiciously large: ${count}`);
		}
		input.need(16 * count);
		const degree = degreeFor(count, 3);
		if (degree > this.#degree) this.#grow(degree);
		for (let i = 0; i < count; i++) this.add(input.i32(), input.i32(), input.i32(), input.i32());
		return this;
	}
}
