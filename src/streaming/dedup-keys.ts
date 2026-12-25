import { type Column, ColumnArray, ColumnLowCardinality, ColumnNullable, ColumnString, ColumnVector } from "../columns/index.ts";
import { bytesToString } from "../common/bstr.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { fixedWidth, rawBytes } from "../processors/hash-table/packing.ts";
import type { DataType } from "../types/index.ts";
import type { Clock } from "./clock.ts";

/** Integers of up to 32 bits stand for themselves, all else is a byte string. */
export type RawKey = number | string;

/** Where the bytes of a value begin and end. */
interface Bytes {
	readonly bytes: Uint8Array;
	readonly starts: (row: number) => number;
	readonly ends: (row: number) => number;
}

function noBytes(type: DataType, detail = ""): never {
	throw new DbError("NOT_IMPLEMENTED", `Method getDataAt is not supported for ${type.name}${detail}`);
}

function bytesOf(column: Column, type: DataType): Bytes {
	const width = fixedWidth(column);
	if (width > 0) return { bytes: rawBytes(column), starts: (row) => row * width, ends: (row) => (row + 1) * width };
	if (column instanceof ColumnString) {
		const { offsets, chars } = column;
		return { bytes: chars, starts: (row) => offsets[row]!, ends: (row) => offsets[row + 1]! };
	}
	if (column instanceof ColumnArray && fixedWidth(column.data) > 0) {
		const { offsets, data } = column;
		const size = fixedWidth(data);
		return { bytes: rawBytes(data), starts: (row) => offsets[row]! * size, ends: (row) => offsets[row + 1]! * size };
	}
	return noBytes(type);
}

/** A column without constants, dictionaries and nulls. */
function plain(column: Column, type: DataType): Column {
	const full = column.full();
	const decoded = full instanceof ColumnLowCardinality ? full.decode() : full;
	if (!(decoded instanceof ColumnNullable)) return decoded;
	if (decoded.nulls.includes(1)) noBytes(type, " in case if value is NULL");
	return decoded.nested;
}

/** The bytes of the values of each row one after the other, without anything in between. */
export function rawKeys(columns: readonly Column[], types: readonly DataType[], rows: number): RawKey[] {
	const values = columns.map((column, i) => plain(column, types[i]!));
	const [first] = values;
	if (values.length === 1 && first instanceof ColumnVector && fixedWidth(first) <= 4 && first.kind !== "f32") {
		return Array.from(first.data as Int32Array).slice(0, rows);
	}
	if (values.length === 1 && first instanceof ColumnString) return first.toArray() as string[];
	const parts = values.map((column, i) => bytesOf(column, types[i]!));
	const keys: string[] = new Array(rows).fill("");
	for (const { bytes, starts, ends } of parts) {
		for (let row = 0; row < rows; row++) keys[row]! += bytesToString(bytes, starts(row), ends(row));
	}
	return keys;
}

/** A map cannot have more than 2^24 entries. */
const mapLimit = 1 << 23;
/** What an entry of a map takes besides the text of its key. */
const entryBytes = 48;

/** Keys that were seen, the oldest first. */
export class RecentKeys {
	/** Milliseconds after which a key is forgotten, or 0. */
	readonly #timeout: number;
	/** How many keys are kept, or 0 for all. */
	readonly #limit: number;
	readonly #clock: Clock;
	/** When each key came, in maps that are filled one after the other. */
	#maps: Map<RawKey, number>[] = [new Map()];
	/** Bytes of the keys that are strings. */
	#chars = 0;

	constructor(timeout: number, limit: number, clock: Clock) {
		this.#timeout = timeout;
		this.#limit = limit;
		this.#clock = clock;
	}

	get size(): number {
		return this.#maps.reduce((total, { size }) => total + size, 0);
	}

	/** Bytes that the keys take, approximately. */
	get byteSize(): number {
		return this.size * entryBytes + this.#chars;
	}

	/** Forgets keys that are too old or too many. */
	forget(): void {
		if (this.#limit <= 0 && this.#timeout <= 0) return;
		const oldest = this.#timeout > 0 ? this.#clock() - this.#timeout : Number.NEGATIVE_INFINITY;
		let extra = this.#limit > 0 ? this.size - this.#limit : 0;
		for (;;) {
			const map = this.#maps[0]!;
			for (const [key, time] of map) {
				if (extra <= 0 && time >= oldest) return;
				map.delete(key);
				if (typeof key === "string") this.#chars -= key.length;
				extra--;
			}
			if (this.#maps.length === 1) return;
			this.#maps.shift();
		}
	}

	/** Marks the rows whose keys were not there. Returns their number. */
	add(keys: readonly RawKey[], mask: Uint8Array): number {
		const time = this.#clock();
		let count = 0;
		let last = this.#maps[this.#maps.length - 1]!;
		for (let row = 0; row < keys.length; row++) {
			const key = keys[row]!;
			if (this.#maps.length === 1 ? last.has(key) : this.#maps.some((map) => map.has(key))) continue;
			if (last.size === mapLimit) this.#maps.push((last = new Map()));
			last.set(key, time);
			if (typeof key === "string") this.#chars += key.length;
			mask[row] = 1;
			count++;
		}
		return count;
	}

	save(output: ByteWriter): void {
		const now = this.#clock();
		output.varUInt(this.size);
		for (const map of this.#maps) {
			for (const [key, time] of map) {
				output.f64(now - time);
				output.u8(typeof key === "number" ? 0 : 1);
				if (typeof key === "number") output.f64(key);
				else output.string(key);
			}
		}
	}

	load(input: ByteReader): void {
		const now = this.#clock();
		this.#maps = [new Map()];
		this.#chars = 0;
		for (let left = input.varUInt(); left > 0; left--) {
			const time = now - input.f64();
			const key = input.u8() === 0 ? input.f64() : input.string();
			if (this.#maps[this.#maps.length - 1]!.size === mapLimit) this.#maps.push(new Map());
			this.#maps[this.#maps.length - 1]!.set(key, time);
			if (typeof key === "string") this.#chars += key.length;
		}
	}
}
