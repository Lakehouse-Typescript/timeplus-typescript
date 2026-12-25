/** Stores with one value for each group, which take in columns block by block. */
import { type Column, ColumnVector, type Value } from "../columns/index.ts";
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

const orderedKinds = /^(string|fixed_string|[iu](128|256))$/;

/** The fast store for a type, if there is one. */
export function valueStore(type: DataType, choice: Choice): ValueStore | undefined {
	if (type.id === "nullable" || type.id === "nothing" || type.id === "variant" || type.id === "dynamic" || type.id === "json")
		return undefined;
	const { kind } = type.createColumn();
	if (/^([iu](8|16|32)|f32|f64)$/.test(kind)) return new NumberStore(type, choice);
	if (kind === "u64" || kind === "i64") return new WordStore(type, choice, kind === "i64");
	if (orderedKinds.test(kind) || choice === "any" || choice === "any_last") return new RowStore(type, choice);
	return undefined;
}
