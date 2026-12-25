/** Stores with one value for each group, which take in columns block by block. */
import { type Column, ColumnFixedString, ColumnString, ColumnVector, type Value } from "../columns/index.ts";
import { bytesToString, stringToBytes } from "../common/bstr.ts";
import type { DataType } from "../types/index.ts";
import { CHUNK, floatsOf } from "./numbers.ts";
import { grown } from "./support.ts";

/** Which value stays: the least one, the greatest one, the first one or the last one. */
export type Choice = "min" | "max" | "any" | "any_last";

/** Keeps one value for each group. `rows`, if given, gets the last row that changed the value of a group. */
export interface ValueStore {
	ensure(count: number): void;
	take(groups: Uint32Array, column: Column, start: number, end: number, rows?: Int32Array): void;
	/** Gives the last row that changed the value, or -1. `mask[0]` stands for row `start`. */
	takeOne(group: number, column: Column, start: number, end: number, mask?: Uint8Array): number;
	has(group: number): boolean;
	get(group: number): Value;
	set(group: number, value: Value): void;
	clear(group: number): void;
	results(groups: Uint32Array): Column;
}

/** Numbers of up to 32 bits and floats. */
class NumberStore implements ValueStore {
	readonly #type: DataType;
	readonly #choice: Choice;
	#values = new Float64Array(16);
	#has = new Uint8Array(16);

	constructor(type: DataType, choice: Choice) {
		this.#type = type;
		this.#choice = choice;
	}

	ensure(count: number): void {
		this.#values = grown(this.#values, count);
		this.#has = grown(this.#has, count);
	}

	take(groups: Uint32Array, column: Column, start: number, end: number, rows?: Int32Array): void {
		const { data } = column as ColumnVector;
		for (let from = start; from < end; from += CHUNK) {
			const to = Math.min(end, from + CHUNK);
			const input = floatsOf(data, from, to);
			if (this.#choice === "any") this.#first(groups, input, from, to, rows);
			else if (this.#choice === "any_last") this.#last(groups, input, from, to, rows);
			else if (this.#choice === "min") this.#least(groups, input, from, to, rows);
			else this.#greatest(groups, input, from, to, rows);
		}
	}

	#first(groups: Uint32Array, input: Float64Array, start: number, end: number, rows: Int32Array | undefined): void {
		const values = this.#values;
		const has = this.#has;
		for (let row = start; row < end; row++) {
			const group = groups[row]!;
			if (has[group] !== 0) continue;
			has[group] = 1;
			values[group] = input[row - start]!;
			if (rows) rows[group] = row;
		}
	}

	#last(groups: Uint32Array, input: Float64Array, start: number, end: number, rows: Int32Array | undefined): void {
		const values = this.#values;
		const has = this.#has;
		for (let row = start; row < end; row++) {
			const group = groups[row]!;
			has[group] = 1;
			values[group] = input[row - start]!;
			if (rows) rows[group] = row;
		}
	}

	#least(groups: Uint32Array, input: Float64Array, start: number, end: number, rows: Int32Array | undefined): void {
		const values = this.#values;
		const has = this.#has;
		for (let row = start; row < end; row++) {
			const group = groups[row]!;
			const value = input[row - start]!;
			if (value < values[group]! || has[group] === 0) {
				values[group] = value;
				has[group] = 1;
				if (rows) rows[group] = row;
			}
		}
	}

	#greatest(groups: Uint32Array, input: Float64Array, start: number, end: number, rows: Int32Array | undefined): void {
		const values = this.#values;
		const has = this.#has;
		for (let row = start; row < end; row++) {
			const group = groups[row]!;
			const value = input[row - start]!;
			if (value > values[group]! || has[group] === 0) {
				values[group] = value;
				has[group] = 1;
				if (rows) rows[group] = row;
			}
		}
	}

	takeOne(group: number, column: Column, start: number, end: number, mask?: Uint8Array): number {
		const choice = this.#choice;
		let found = -1;
		let row = start;
		if (this.#has[group] === 0 || choice === "any_last") {
			if (choice === "any" && this.#has[group] !== 0) return -1;
			row = choice === "any_last" ? lastRow(start, end, mask) : firstRow(start, end, mask);
			if (row < 0) return -1;
			this.#has[group] = 1;
			this.#values[group] = (column as ColumnVector).data[row] as number;
			found = row;
			if (choice === "any_last") return found;
			row++;
		}
		if (choice === "any") return found;
		const { data } = column as ColumnVector;
		let best = this.#values[group]!;
		for (let from = row; from < end; from += CHUNK) {
			const count = Math.min(end - from, CHUNK);
			const input = floatsOf(data, from, from + count);
			let at = -1;
			if (mask) {
				const shift = from - start;
				if (choice === "min") {
					for (let i = 0; i < count; i++) {
						if (input[i]! < best && mask[i + shift] !== 0) {
							best = input[i]!;
							at = i;
						}
					}
				} else {
					for (let i = 0; i < count; i++) {
						if (input[i]! > best && mask[i + shift] !== 0) {
							best = input[i]!;
							at = i;
						}
					}
				}
			} else if (choice === "min") {
				for (let i = 0; i < count; i++) {
					if (input[i]! < best) {
						best = input[i]!;
						at = i;
					}
				}
			} else {
				for (let i = 0; i < count; i++) {
					if (input[i]! > best) {
						best = input[i]!;
						at = i;
					}
				}
			}
			if (at >= 0) found = from + at;
		}
		this.#values[group] = best;
		return found;
	}

	has(group: number): boolean {
		return this.#has[group] !== 0;
	}

	get(group: number): Value {
		return this.#values[group]!;
	}

	set(group: number, value: Value): void {
		this.#has[group] = 1;
		this.#values[group] = value as number;
	}

	clear(group: number): void {
		this.#has[group] = 0;
	}

	results(groups: Uint32Array): Column {
		const column = this.#type.columnOf([]) as ColumnVector;
		const data = new (column.data.constructor as new (length: number) => Float64Array)(groups.length);
		for (let i = 0; i < groups.length; i++) if (this.#has[groups[i]!] !== 0) data[i] = this.#values[groups[i]!]!;
		return new ColumnVector(column.kind, data);
	}
}

function firstRow(start: number, end: number, mask: Uint8Array | undefined): number {
	for (let row = start; row < end; row++) if (mask?.[row - start] !== 0) return row;
	return -1;
}

function lastRow(start: number, end: number, mask: Uint8Array | undefined): number {
	for (let row = end - 1; row >= start; row--) if (mask?.[row - start] !== 0) return row;
	return -1;
}

/** Integers of 64 bits as pairs of words. Bits are turned over so that the least signed high word stands for the best value. */
class WordStore implements ValueStore {
	readonly #type: DataType;
	readonly #choice: Choice;
	readonly #flipLow: number;
	readonly #flipHigh: number;
	#values = new Int32Array(32);
	#has = new Uint8Array(16);

	constructor(type: DataType, choice: Choice, signed: boolean) {
		this.#type = type;
		this.#choice = choice;
		this.#flipLow = choice === "max" ? -1 : 0;
		this.#flipHigh = this.#flipLow ^ (signed ? 0 : -2147483648);
	}

	ensure(count: number): void {
		this.#values = grown(this.#values, 2 * count);
		this.#has = grown(this.#has, count);
	}

	take(groups: Uint32Array, column: Column, start: number, end: number, rows?: Int32Array): void {
		const { words } = column as ColumnVector;
		const values = this.#values;
		const has = this.#has;
		const flipLow = this.#flipLow;
		const flipHigh = this.#flipHigh;
		const choice = this.#choice;
		const ordered = choice === "min" || choice === "max";
		for (let row = start; row < end; row++) {
			const group = groups[row]!;
			const low = words[2 * row]! ^ flipLow;
			const high = words[2 * row + 1]! ^ flipHigh;
			if (has[group] !== 0 && choice !== "any_last") {
				if (!ordered) continue;
				const other = values[2 * group + 1]!;
				if (high > other || (high === other && low >>> 0 >= values[2 * group]! >>> 0)) continue;
			}
			has[group] = 1;
			values[2 * group] = low;
			values[2 * group + 1] = high;
			if (rows) rows[group] = row;
		}
	}

	#put(group: number, words: Int32Array, row: number): number {
		this.#has[group] = 1;
		this.#values[2 * group] = words[2 * row]! ^ this.#flipLow;
		this.#values[2 * group + 1] = words[2 * row + 1]! ^ this.#flipHigh;
		return row;
	}

	takeOne(group: number, column: Column, start: number, end: number, mask?: Uint8Array): number {
		const choice = this.#choice;
		const { words } = column as ColumnVector;
		let found = -1;
		let from = start;
		if (choice === "any_last") {
			const row = lastRow(start, end, mask);
			return row < 0 ? -1 : this.#put(group, words, row);
		}
		if (this.#has[group] === 0) {
			const row = firstRow(start, end, mask);
			if (row < 0) return -1;
			found = this.#put(group, words, row);
			from = row + 1;
		}
		if (choice === "any") return found;
		const flipLow = this.#flipLow;
		const flipHigh = this.#flipHigh;
		let bestLow = this.#values[2 * group]! >>> 0;
		let bestHigh = this.#values[2 * group + 1]!;
		for (let row = from; row < end; row++) {
			const high = words[2 * row + 1]! ^ flipHigh;
			if (high > bestHigh) continue;
			const low = (words[2 * row]! ^ flipLow) >>> 0;
			if ((high === bestHigh && low >= bestLow) || mask?.[row - start] === 0) continue;
			bestLow = low;
			bestHigh = high;
			found = row;
		}
		this.#values[2 * group] = bestLow;
		this.#values[2 * group + 1] = bestHigh;
		return found;
	}

	has(group: number): boolean {
		return this.#has[group] !== 0;
	}

	get(group: number): Value {
		return this.results(Uint32Array.of(group)).get(0);
	}

	set(group: number, value: Value): void {
		this.#put(group, new Int32Array(BigInt64Array.of(value as bigint).buffer), 0);
	}

	clear(group: number): void {
		this.#has[group] = 0;
	}

	results(groups: Uint32Array): Column {
		const column = this.#type.columnOf([]) as ColumnVector;
		const data = new (column.data.constructor as new (length: number) => BigInt64Array<ArrayBuffer>)(groups.length);
		const words = new Int32Array(data.buffer);
		for (let i = 0; i < groups.length; i++) {
			const group = groups[i]!;
			if (this.#has[group] === 0) continue;
			words[2 * i] = this.#values[2 * group]! ^ this.#flipLow;
			words[2 * i + 1] = this.#values[2 * group + 1]! ^ this.#flipHigh;
		}
		return new ColumnVector(column.kind, data);
	}
}

/** The first four bytes as a number, so that most texts are told apart without a look at the rest. */
function prefixOf(bytes: Uint8Array, start: number, end: number): number {
	if (end - start >= 4) return ((bytes[start]! << 24) | (bytes[start + 1]! << 16) | (bytes[start + 2]! << 8) | bytes[start + 3]!) >>> 0;
	let prefix = 0;
	for (let i = 0; i < 4; i++) prefix = prefix * 256 + (start + i < end ? bytes[start + i]! : 0);
	return prefix;
}

/** Texts one after the other in one array. A group gets a new place only when its text outgrows the old one. */
class TextStore implements ValueStore {
	readonly #choice: Choice;
	/** Bytes of a value if all have the same size, or 0. */
	readonly #width: number;
	#bytes = new Uint8Array(1024);
	/** The end of the used bytes; places start at multiples of 8. */
	#end = 0;
	/** For each group: start of the place divided by 8, bytes in the place, bytes used, and the first four bytes. */
	#places = new Uint32Array(64);
	#has = new Uint8Array(16);

	constructor(type: DataType, choice: Choice) {
		this.#choice = choice;
		const column = type.createColumn();
		this.#width = column instanceof ColumnFixedString ? column.width : 0;
	}

	ensure(count: number): void {
		this.#places = grown(this.#places, 4 * count);
		this.#has = grown(this.#has, count);
	}

	#put(group: number, chars: Uint8Array, start: number, end: number): void {
		const places = this.#places;
		const size = end - start;
		const at = 4 * group;
		if (size > places[at + 1]!) {
			const room = places[at + 1] === 0 ? (size + 7) & ~7 : Math.max((size + 7) & ~7, 2 * places[at + 1]!);
			this.#bytes = grown(this.#bytes, this.#end + room);
			places[at] = this.#end / 8;
			places[at + 1] = room;
			this.#end += room;
		}
		places[at + 2] = size;
		places[at + 3] = prefixOf(chars, start, end);
		this.#has[group] = 1;
		const bytes = this.#bytes;
		const to = places[at]! * 8;
		if (size > 32) bytes.set(chars.subarray(start, end), to);
		else for (let i = 0; i < size; i++) bytes[to + i] = chars[start + i]!;
	}

	/** Whether a text comes before that of a group: as bytes, and the shorter one first. */
	#compare(chars: Uint8Array, start: number, end: number, at: number): number {
		const places = this.#places;
		const prefix = prefixOf(chars, start, end);
		if (prefix !== places[at + 3]!) return prefix < places[at + 3]! ? -1 : 1;
		const bytes = this.#bytes;
		const from = places[at]! * 8;
		const size = places[at + 2]!;
		const common = Math.min(size, end - start);
		for (let i = 0; i < common; i++) {
			const difference = chars[start + i]! - bytes[from + i]!;
			if (difference !== 0) return difference;
		}
		return end - start - size;
	}

	take(groups: Uint32Array, column: Column, start: number, end: number, rows?: Int32Array): void {
		const choice = this.#choice;
		const { chars } = column as ColumnString;
		const { offsets } = column as ColumnString;
		const width = this.#width;
		const has = this.#has;
		const sign = choice === "min" ? 1 : -1;
		for (let row = start; row < end; row++) {
			const group = groups[row]!;
			if (choice === "any" && has[group] !== 0) continue;
			const from = width > 0 ? row * width : offsets[row]!;
			const to = width > 0 ? from + width : offsets[row + 1]!;
			if (has[group] !== 0 && choice !== "any_last" && sign * this.#compare(chars, from, to, 4 * group) >= 0) continue;
			this.#put(group, chars, from, to);
			if (rows) rows[group] = row;
		}
	}

	takeOne(group: number, column: Column, start: number, end: number, mask?: Uint8Array): number {
		const choice = this.#choice;
		if (choice === "any" && this.#has[group] !== 0) return -1;
		let best = choice === "any_last" ? lastRow(start, end, mask) : firstRow(start, end, mask);
		if (best < 0) return -1;
		const { chars } = column as ColumnString;
		const startOf = (row: number) => (this.#width > 0 ? row * this.#width : (column as ColumnString).offsets[row]!);
		if (choice === "min" || choice === "max") {
			const sign = choice === "min" ? 1 : -1;
			let least = prefixOf(chars, startOf(best), startOf(best + 1));
			for (let row = best + 1; row < end; row++) {
				if (mask?.[row - start] === 0) continue;
				const prefix = prefixOf(chars, startOf(row), startOf(row + 1));
				if (prefix === least ? sign * column.compare(row, column, best, 1) >= 0 : prefix < least !== sign > 0) continue;
				best = row;
				least = prefix;
			}
			if (this.#has[group] !== 0 && sign * this.#compare(chars, startOf(best), startOf(best + 1), 4 * group) >= 0) return -1;
		}
		this.#put(group, chars, startOf(best), startOf(best + 1));
		return best;
	}

	has(group: number): boolean {
		return this.#has[group] !== 0;
	}

	get(group: number): Value {
		const start = this.#places[4 * group]! * 8;
		return bytesToString(this.#bytes.subarray(start, start + this.#places[4 * group + 2]!));
	}

	set(group: number, value: Value): void {
		const bytes = stringToBytes(value as string);
		this.#put(group, bytes, 0, bytes.length);
	}

	clear(group: number): void {
		this.#has[group] = 0;
	}

	results(groups: Uint32Array): Column {
		const places = this.#places;
		const width = this.#width;
		const offsets = new Uint32Array(groups.length + 1);
		for (let i = 0; i < groups.length; i++) {
			const group = groups[i]!;
			offsets[i + 1] = offsets[i]! + (this.#has[group] === 0 ? width : places[4 * group + 2]!);
		}
		const chars = new Uint8Array(offsets[groups.length]!);
		const bytes = this.#bytes;
		for (let i = 0; i < groups.length; i++) {
			if (this.#has[groups[i]!] === 0) continue;
			const from = places[4 * groups[i]!]! * 8;
			const to = offsets[i]!;
			const size = offsets[i + 1]! - to;
			if (size > 32) chars.set(bytes.subarray(from, from + size), to);
			else for (let j = 0; j < size; j++) chars[to + j] = bytes[from + j]!;
		}
		return width > 0 ? new ColumnFixedString(width, chars) : new ColumnString(offsets, chars);
	}
}

/** Values of other types. Rows of a block are compared with each other first, and only the best one becomes a value. */
class RowStore implements ValueStore {
	readonly #type: DataType;
	readonly #choice: Choice;
	readonly #values: Value[] = [];
	#has = new Uint8Array(16);
	/** The best row of a block for each group, or -1. */
	#rows = new Int32Array(16).fill(-1);

	constructor(type: DataType, choice: Choice) {
		this.#type = type;
		this.#choice = choice;
	}

	ensure(count: number): void {
		this.#has = grown(this.#has, count);
		const before = this.#rows.length;
		if (count > before) this.#rows = grown(this.#rows, count).fill(-1, before);
	}

	#isBetter(a: Value, b: Value): boolean {
		return this.#choice === "min" ? a! < b! : a! > b!;
	}

	#offer(group: number, value: Value): boolean {
		const choice = this.#choice;
		if (this.#has[group] !== 0 && choice !== "any_last" && (choice === "any" || !this.#isBetter(value, this.#values[group]!))) return false;
		this.#has[group] = 1;
		this.#values[group] = value;
		return true;
	}

	take(groups: Uint32Array, column: Column, start: number, end: number, changed?: Int32Array): void {
		const rows = this.#rows;
		const has = this.#has;
		const touched: number[] = [];
		const choice = this.#choice;
		const sign = choice === "min" ? 1 : -1;
		for (let row = start; row < end; row++) {
			const group = groups[row]!;
			const other = rows[group]!;
			if (choice === "any" && has[group] !== 0) continue;
			if (other < 0) {
				touched.push(group);
				rows[group] = row;
			} else if (choice === "any_last" || (choice !== "any" && sign * column.compare(row, column, other, 1) < 0)) rows[group] = row;
		}
		for (const group of touched) {
			const row = rows[group]!;
			rows[group] = -1;
			if (this.#offer(group, column.get(row)) && changed) changed[group] = row;
		}
	}

	takeOne(group: number, column: Column, start: number, end: number, mask?: Uint8Array): number {
		const choice = this.#choice;
		if (choice === "any" && this.#has[group] !== 0) return -1;
		let best = choice === "any_last" ? lastRow(start, end, mask) : firstRow(start, end, mask);
		if (best < 0) return -1;
		if (choice === "min" || choice === "max") {
			const sign = choice === "min" ? 1 : -1;
			for (let row = best + 1; row < end; row++) {
				if (mask?.[row - start] !== 0 && sign * column.compare(row, column, best, 1) < 0) best = row;
			}
		}
		return this.#offer(group, column.get(best)) ? best : -1;
	}

	has(group: number): boolean {
		return this.#has[group] !== 0;
	}

	get(group: number): Value {
		return this.#values[group]!;
	}

	set(group: number, value: Value): void {
		this.#has[group] = 1;
		this.#values[group] = value;
	}

	clear(group: number): void {
		this.#has[group] = 0;
	}

	results(groups: Uint32Array): Column {
		const output = this.#type.builder(groups.length);
		for (const group of groups) {
			if (this.#has[group] !== 0) output.append(this.#values[group]!);
			else output.appendDefault();
		}
		return output.finish();
	}
}

const orderedKinds = /^[iu](128|256)$/;

/** The fast store for a type, if there is one. */
export function valueStore(type: DataType, choice: Choice): ValueStore | undefined {
	if (type.id === "nullable" || type.id === "nothing" || type.id === "variant" || type.id === "dynamic" || type.id === "json")
		return undefined;
	const { kind } = type.createColumn();
	if (/^([iu](8|16|32)|f32|f64)$/.test(kind)) return new NumberStore(type, choice);
	if (kind === "u64" || kind === "i64") return new WordStore(type, choice, kind === "i64");
	if (kind === "string" || kind === "fixed_string") return new TextStore(type, choice);
	if (orderedKinds.test(kind) || choice === "any" || choice === "any_last") return new RowStore(type, choice);
	return undefined;
}
