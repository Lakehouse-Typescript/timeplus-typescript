import type { Column } from "../../columns/index.ts";
import type { ByteReader, ByteWriter } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import type { SavingSteps } from "../../processors/checkpoint.ts";
import { joinKeys } from "../../processors/join/keys.ts";
import { bucketOf, lowerBound, orderValues, plus, type SortedRows, upperBound } from "./order-values.ts";
import { loadRows, NO_ROW, type RowStore } from "./row-store.ts";
import { RowsInRange } from "./row-tables.ts";
import type { Matches, SearchedRows, TableShape } from "./side-table.ts";

/** Which differences "left - right" fit, counted in ticks of the time columns. */
export interface TickRange {
	readonly lower: number;
	readonly upper: number;
	/** The first and the last difference that fit. They are not `lower` and `upper` if these do not belong to the range. */
	readonly least: number;
	readonly greatest: number;
	/** How long a bucket of rows is, and how far from the start of its bucket the start of another one can be so that rows match. */
	readonly size: number;
	readonly before: number;
	readonly after: number;
	/** The most buckets that each side keeps; 0 for any number. */
	readonly most: number;
}

/** The range from bounds in seconds, for times with `scale` digits after the point. */
export function tickRange(
	range: { lower: number; upper: number; lowerInequality: string; upperInequality: string; maxBuckets: number },
	scale: number,
): TickRange {
	const lower = range.lower * 10 ** scale;
	const upper = range.upper * 10 ** scale;
	const size = Math.trunc((upper - lower + 1) / 2);
	const [before, after] = reach(lower, upper, size);
	return {
		lower,
		upper,
		least: lower + (range.lowerInequality.endsWith("equals") ? 0 : 1),
		greatest: upper - (range.upperInequality.endsWith("equals") ? 0 : 1),
		size: Math.max(size, 1),
		before,
		after,
		most: range.maxBuckets,
	};
}

function reach(lower: number, upper: number, size: number): [before: number, after: number] {
	if (upper === 0) return [0, 2 * size];
	if (upper < size) return [size, 2 * size];
	if (upper === size) return [size, size];
	if (lower < 0) return [2 * size, size];
	if (lower === 0) return [2 * size, 0];
	throw new DbError("LOGICAL_ERROR", `Invalid range=(${lower}, ${upper})`);
}

/** Rows of one side whose times are near to each other. */
interface Bucket {
	readonly start: number | bigint;
	least: number | bigint;
	greatest: number | bigint;
	readonly table: RowsInRange;
}

/** Some of the rows that came, all from one bucket, with the rows of the other side that they match. */
export interface RangePart {
	readonly columns: readonly Column[];
	readonly rows: number;
	/** Nothing if no bucket of the other side is near. */
	readonly matches: Matches | undefined;
	readonly stores: readonly RowStore[];
}

/** One side of a join of rows within a range. */
export class BucketedSide {
	readonly shape: TableShape;
	/** In the order of time. */
	buckets: Bucket[] = [];
	/** Start of the latest bucket that ever was. Before 1970 it does not count. */
	latest: number | bigint = 0;

	constructor(shape: TableShape) {
		this.shape = shape;
	}

	get byteSize(): number {
		return this.buckets.reduce((sum, { table }) => sum + table.byteSize, 0);
	}

	/** The bucket for rows between two times. */
	at(start: number | bigint, least: number | bigint, greatest: number | bigint): Bucket {
		const { buckets } = this;
		let place = buckets.length;
		while (place > 0 && buckets[place - 1]!.start > start) place--;
		const known = buckets[place - 1];
		if (known && known.start === start) {
			if (least < known.least) known.least = least;
			if (greatest > known.greatest) known.greatest = greatest;
			return known;
		}
		const bucket = { start, least, greatest, table: new RowsInRange(this.shape) };
		buckets.splice(place, 0, bucket);
		if (start > this.latest) this.latest = start;
		return bucket;
	}

	/** Forgets buckets up to a limit. As in Proton, each one that goes away spares the next one. */
	forget(limit: number | bigint, most: number): void {
		const kept: Bucket[] = [];
		const { buckets } = this;
		let next = 0;
		while (next < buckets.length && buckets[next]!.start <= limit) {
			const spared = buckets[next + 1];
			if (spared) kept.push(spared);
			next += 2;
		}
		kept.push(...buckets.slice(next));
		this.buckets = most > 0 && kept.length > most ? kept.slice(kept.length - most) : kept;
		for (const { table } of buckets) if (!this.buckets.some((bucket) => bucket.table === table)) table.close();
	}

	/** Moves rows out of memory if there are those of too many keys. */
	spill(): void {
		for (const { table } of this.buckets) table.spill();
	}

	close(): void {
		for (const { table } of this.buckets) table.close();
	}

	*save(output: ByteWriter): SavingSteps {
		output.string(String(this.latest));
		output.varUInt(this.buckets.length);
		for (const { start, least, greatest, table } of this.buckets) {
			for (const value of [start, least, greatest]) output.string(String(value));
			yield* table.save(output);
		}
	}

	load(input: ByteReader, version: number): void {
		this.latest = readValue(input);
		this.buckets = Array.from({ length: input.varUInt() }, () => {
			const [start, least, greatest] = [readValue(input), readValue(input), readValue(input)];
			const table = new RowsInRange(this.shape);
			if (version > 1) table.load(input, version);
			else {
				const { columns, rows } = loadRows(input, this.shape.header);
				table.restore(columns, rows, 0);
			}
			return { start, least, greatest, table };
		});
	}
}

function readValue(input: ByteReader): number | bigint {
	const text = input.string();
	const value = Number(text);
	return Number.isSafeInteger(value) ? value : BigInt(text);
}

/** Joins rows of two sides whose times differ by no more than a range allows. */
export class RangeJoin {
	readonly range: TickRange;
	readonly sides: readonly [left: BucketedSide, right: BucketedSide];
	/** Rows of buckets that end before are too late. */
	#watermark: number | bigint = 0;

	constructor(range: TickRange, left: TableShape, right: TableShape) {
		this.range = range;
		this.sides = [new BucketedSide(left), new BucketedSide(right)];
	}

	get byteSizes(): [left: number, right: number] {
		return [this.sides[0].byteSize, this.sides[1].byteSize];
	}

	/** Keeps rows and gives those of the other side that they match. `keys` are the positions of all keys. */
	*take(isLeft: boolean, columns: readonly Column[], rows: number, keepsAll: boolean, inserted: () => void): Generator<RangePart> {
		const own = this.sides[isLeft ? 0 : 1];
		const other = this.sides[isLeft ? 1 : 0];
		const { size } = this.range;
		const parts: { columns: readonly Column[]; rows: number; bucket: Bucket; least: number | bigint; greatest: number | bigint }[] = [];
		for (const part of this.#split(own.shape, columns, rows)) {
			if (plus(part.start, size) < this.#watermark) continue;
			const bucket = own.at(part.start, part.least, part.greatest);
			parts.push({ ...part, bucket });
		}
		for (const part of parts) {
			part.bucket.table.add(part.columns, part.rows);
			inserted();
		}
		for (const part of parts) {
			const near = other.buckets.filter((bucket) => this.#isNear(isLeft, part.bucket.start, part, bucket));
			const stores = near.map(({ table }) => table.store);
			const matches = near.length > 0 ? this.#match(isLeft, own.shape, part.columns, part.rows, near, keepsAll) : undefined;
			yield { columns: part.columns, rows: part.rows, matches, stores };
		}
		const [left, right] = this.sides;
		const [first, second] = [left.latest, right.latest];
		this.#watermark = first;
		if (second < first) this.#watermark = second;
		const limit = plus(this.#watermark, -size);
		left.forget(limit, this.range.most);
		right.forget(limit, this.range.most);
		this.spill();
	}

	/** Moves rows out of memory if there are those of too many keys. Then the matches that were given before are not good any more. */
	spill(): void {
		for (const side of this.sides) side.spill();
	}

	close(): void {
		for (const side of this.sides) side.close();
	}

	/** Keeps rows of a right side that is there as a whole before the first row of the left one comes. */
	fill(columns: readonly Column[], rows: number): void {
		const { shape } = this.sides[1];
		const values = orderValues(columns[shape.order]!);
		let [least, greatest] = [values[0]!, values[0]!];
		for (let row = 1; row < rows; row++) {
			if (values[row]! < least) least = values[row]!;
			if (values[row]! > greatest) greatest = values[row]!;
		}
		this.sides[1].at(0, least, greatest).table.add(columns, rows);
	}

	/** Gives the rows of such a right side that rows of the left one match, which are not kept. */
	search(columns: readonly Column[], rows: number, keepsAll: boolean): RangePart {
		const [left, { buckets }] = this.sides;
		const matches = buckets.length > 0 ? this.#match(true, left.shape, columns, rows, buckets, keepsAll) : undefined;
		return { columns, rows, matches, stores: buckets.map(({ table }) => table.store) };
	}

	/** Splits rows by the buckets that they belong to. */
	#split({ order }: TableShape, columns: readonly Column[], rows: number) {
		const values = orderValues(columns[order]!);
		const { size } = this.range;
		const parts = new Map<number | bigint, { rows: number[]; least: number | bigint; greatest: number | bigint }>();
		let start: number | bigint | undefined;
		let part: { rows: number[]; least: number | bigint; greatest: number | bigint } | undefined;
		for (let row = 0; row < rows; row++) {
			const value = values[row]!;
			if (part && typeof start === "number" && typeof value === "number" && value >= start && value < start + size) {
				part.rows.push(row);
				if (value < part.least) part.least = value;
				if (value > part.greatest) part.greatest = value;
				continue;
			}
			start = bucketOf(value, size);
			part = parts.get(start);
			if (!part) parts.set(start, (part = { rows: [], least: value, greatest: value }));
			part.rows.push(row);
			if (value < part.least) part.least = value;
			if (value > part.greatest) part.greatest = value;
		}
		return Array.from(parts, ([first, { rows: numbers, least, greatest }]) => {
			const taken = numbers.length === rows ? columns : columns.map((column) => column.gather(Int32Array.from(numbers)));
			return { start: first, least, greatest, columns: taken, rows: numbers.length };
		});
	}

	#isNear(
		isLeft: boolean,
		start: number | bigint,
		{ least, greatest }: { least: number | bigint; greatest: number | bigint },
		other: Bucket,
	): boolean {
		const { before, after, lower, upper } = this.range;
		if (other.start < plus(start, isLeft ? -before : -after) || other.start > plus(start, isLeft ? after : before)) return false;
		const [left, right] = isLeft ? [{ least, greatest }, other] : [other, { least, greatest }];
		return !(left.greatest < plus(right.least, lower) || left.least > plus(right.greatest, upper));
	}

	#match(
		isLeft: boolean,
		{ keys, order }: TableShape,
		columns: readonly Column[],
		rows: number,
		near: readonly Bucket[],
		keepsAll: boolean,
	): Matches {
		const { columns: plain, nulls } = joinKeys(keys.map((position) => columns[position]!));
		const searched: SearchedRows = { rows, keys: plain, nulls, order: columns[order]! };
		const lists: (SortedRows | undefined)[][] = near.map(({ table }) => table.lists(searched));
		const values = orderValues(columns[order]!);
		// For a row of the left side, "left - right" is at least 1 if the right value is at most "left - 1".
		const { lower, upper, least, greatest } = this.range;
		const [first, last] = isLeft ? [-greatest, -least] : [least, greatest];
		// As in Proton, only the first of the rows counts whose times are exactly at the end of the range.
		const hasEnd = isLeft ? least === lower : greatest === upper;
		const own: number[] = [];
		const other: number[] = [];
		const from: number[] = [];
		for (let row = 0; row < rows; row++) {
			const before = own.length;
			const [low, high] = [plus(values[row]!, first), plus(values[row]!, last)];
			for (let i = 0; i < lists.length; i++) {
				const sorted = lists[i]![row];
				if (!sorted) continue;
				let end = lowerBound(sorted.values, high);
				if (!hasEnd) end = upperBound(sorted.values, high);
				else if (end < sorted.length && sorted.values[end]! <= high) end++;
				for (let place = lowerBound(sorted.values, low); place < end; place++) {
					own.push(row);
					other.push(sorted.rows[place]!);
					from.push(i);
				}
			}
			if (keepsAll && own.length === before) {
				own.push(row);
				other.push(NO_ROW);
				from.push(0);
			}
		}
		return { own: Uint32Array.from(own), other: Int32Array.from(other), from: Uint32Array.from(from), count: own.length };
	}

	*save(output: ByteWriter): SavingSteps {
		output.string(String(this.#watermark));
		for (const side of this.sides) yield* side.save(output);
	}

	load(input: ByteReader, version: number): void {
		this.#watermark = readValue(input);
		for (const side of this.sides) side.load(input, version);
	}
}
