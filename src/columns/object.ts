import type { ByteString } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";
import { Column, type ColumnBuilder, JsonObjectValue, type RowIndexes, type Value } from "./column.ts";
import { ColumnArray, ColumnTuple } from "./nested.ts";
import { ColumnString, StringBuilder } from "./string.ts";
import { type ColumnStatistics, ColumnVariant, type VariantBuilder } from "./variant.ts";

/** The bytes of values in the shared data of json columns: the type and then the value. */
export interface SharedValueCodec {
	/** Appends the bytes of one value as a string. */
	write(column: ColumnVariant, row: number, output: StringBuilder): void;
	read(bytes: Uint8Array, output: VariantBuilder): void;
}

let codec: SharedValueCodec | undefined;

/** Set by the serialization of dynamic columns. */
export function setSharedValueCodec(value: SharedValueCodec): void {
	codec = value;
}

function sharedValues(): SharedValueCodec {
	if (!codec) throw new DbError("LOGICAL_ERROR", "The serialization of dynamic columns is not loaded");
	return codec;
}

/** The type and the value of one row of a dynamic column that is not null. */
export function dynamicBytes(column: ColumnVariant, row: number): Uint8Array {
	const output = new StringBuilder(64);
	sharedValues().write(column, row, output);
	return output.finish().bytesAt(0);
}

export interface ObjectLimits {
	/** Paths beyond this number go to the shared data. */
	readonly maxPaths: number;
	/** For the values of each path. */
	readonly maxTypes: number;
}

type Paths<T> = ReadonlyMap<ByteString, T>;

export function emptyDynamic(maxTypes: number): ColumnVariant {
	return new ColumnVariant([], [], new Uint8Array(0), new Uint32Array(0), "dynamic", { maxTypes });
}

function emptySharedData(): ColumnArray {
	return new ColumnArray(new Uint32Array(1), new ColumnTuple([ColumnString.of([]), ColumnString.of([])]));
}

function mapPaths<T>(paths: Paths<T>, change: (column: T) => T): Map<ByteString, T> {
	const result = new Map<ByteString, T>();
	for (const [path, column] of paths) result.set(path, change(column));
	return result;
}

/** Compares two strings by their bytes. */
export const comparePaths = (a: ByteString, b: ByteString): number => (a < b ? -1 : a > b ? 1 : 0);

function sortedPaths<T>(paths: Iterable<[ByteString, T]>): Map<ByteString, T> {
	return new Map([...paths].sort((a, b) => comparePaths(a[0], b[0])));
}

/** Values of a json type. Each path has a column of its own; when there are too many of them, the others are in the shared data. */
export class ColumnObject extends Column {
	readonly kind = "object";
	/** Paths that the type gives a type, sorted. */
	readonly typedPaths: Paths<Column>;
	/** Other paths, sorted. Null stands for a path that a row does not have. */
	readonly dynamicPaths: Paths<ColumnVariant>;
	/** For each row the other paths, sorted, with their values as bytes: `array(tuple(paths string, values string))`. */
	readonly sharedData: ColumnArray;
	readonly limits: ObjectLimits;
	readonly statistics: ColumnStatistics | undefined;

	constructor(
		typedPaths: Iterable<[ByteString, Column]>,
		dynamicPaths: Iterable<[ByteString, ColumnVariant]>,
		sharedData: ColumnArray,
		limits: ObjectLimits,
		statistics?: ColumnStatistics,
	) {
		super();
		this.typedPaths = sortedPaths(typedPaths);
		this.dynamicPaths = sortedPaths(dynamicPaths);
		this.sharedData = sharedData;
		this.limits = limits;
		this.statistics = statistics;
	}

	static empty(typedPaths: Iterable<[ByteString, Column]>, limits: ObjectLimits, dynamicPaths: Iterable<ByteString> = []): ColumnObject {
		const dynamic = [...dynamicPaths].map((path): [ByteString, ColumnVariant] => [path, emptyDynamic(limits.maxTypes)]);
		return new ColumnObject(typedPaths, dynamic, emptySharedData(), limits);
	}

	get size(): number {
		return this.sharedData.size;
	}

	get sharedPaths(): ColumnString {
		return (this.sharedData.data as ColumnTuple).elements[0] as ColumnString;
	}

	get sharedValues(): ColumnString {
		return (this.sharedData.data as ColumnTuple).elements[1] as ColumnString;
	}

	/** All values of a row by path, also the nulls of typed paths. */
	get(row: number): JsonObjectValue {
		const values: [ByteString, Value][] = [];
		for (const [path, column] of this.typedPaths) values.push([path, column.get(row)]);
		for (const [path, column] of this.dynamicPaths) if (!column.isNullAt(row)) values.push([path, column.get(row)]);
		const { sharedPaths } = this;
		for (let i = this.sharedData.offsets[row]!; i < this.sharedData.offsets[row + 1]!; i++) {
			values.push([sharedPaths.get(i), this.sharedValueAt(i).get(0)]);
		}
		return new JsonObjectValue(sortedPaths(values));
	}

	/** The paths of a row that have no type of their own, sorted, each with the dynamic column and the row in it that has its value. */
	untypedAt(row: number): [path: ByteString, column: ColumnVariant, row: number][] {
		const found: [ByteString, ColumnVariant, number][] = [];
		for (const [path, column] of this.dynamicPaths) if (!column.isNullAt(row)) found.push([path, column, row]);
		const { offsets } = this.sharedData;
		if (offsets[row] === offsets[row + 1]) return found;
		for (let i = offsets[row]!; i < offsets[row + 1]!; i++) found.push([this.sharedPaths.get(i), this.sharedValueAt(i), 0]);
		return found.sort((a, b) => comparePaths(a[0], b[0]));
	}

	/** Entry `index` of the shared data as a column of one row. */
	sharedValueAt(index: number): ColumnVariant {
		const builder = emptyDynamic(this.limits.maxTypes).builder(1);
		sharedValues().read(this.sharedValues.bytesAt(index), builder);
		return builder.finish();
	}

	/** Where a path stands in the shared data of a row; if it is not there, where it would stand. */
	findShared(path: ByteString, row: number): number {
		const paths = this.sharedPaths;
		let low = this.sharedData.offsets[row]!;
		let high = this.sharedData.offsets[row + 1]!;
		while (low < high) {
			const middle = (low + high) >> 1;
			if (paths.get(middle) < path) low = middle + 1;
			else high = middle;
		}
		return low;
	}

	/** Entry of the shared data with this path, or -1. */
	#sharedIndex(path: ByteString, row: number): number {
		const index = this.findShared(path, row);
		return index < this.sharedData.offsets[row + 1]! && this.sharedPaths.get(index) === path ? index : -1;
	}

	/** The values of a path without a declared type, wherever they are. */
	dynamicPath(path: ByteString): ColumnVariant {
		const known = this.dynamicPaths.get(path);
		if (known) return known;
		const builder = emptyDynamic(this.limits.maxTypes).builder(this.size);
		for (let row = 0; row < this.size; row++) {
			const index = this.#sharedIndex(path, row);
			if (index < 0) builder.appendDefault();
			else sharedValues().read(this.sharedValues.bytesAt(index), builder);
		}
		return builder.finish();
	}

	#map(change: <T extends Column>(column: T) => T): ColumnObject {
		return new ColumnObject(
			mapPaths(this.typedPaths, change),
			mapPaths(this.dynamicPaths, change),
			change(this.sharedData),
			this.limits,
			this.statistics,
		);
	}

	slice(start: number, end: number): ColumnObject {
		return this.#map((column) => column.slice(start, end) as typeof column);
	}

	filter(mask: Uint8Array, count: number): ColumnObject {
		return this.#map((column) => column.filter(mask, count) as typeof column);
	}

	gather(rows: RowIndexes): ColumnObject {
		return this.#map((column) => column.gather(rows) as typeof column);
	}

	/** 0 if the objects are equal and else 1: objects have no order. */
	compare(row: number, other: Column, otherRow: number, nullsLast: number): number {
		const b = other as ColumnObject;
		for (const [path, column] of this.typedPaths) if (column.compare(row, b.typedPaths.get(path)!, otherRow, nullsLast) !== 0) return 1;
		const start = this.sharedData.offsets[row]!;
		const end = this.sharedData.offsets[row + 1]!;
		let found = 0;
		const isSame = (path: ByteString, value: ColumnVariant, valueRow: number): boolean => {
			const column = b.dynamicPaths.get(path);
			if (column) {
				if (column.isNullAt(otherRow)) return false;
				found++;
				return value.compare(valueRow, column, otherRow, nullsLast) === 0;
			}
			const index = b.#sharedIndex(path, otherRow);
			found++;
			return index >= 0 && value.compare(valueRow, b.sharedValueAt(index), 0, nullsLast) === 0;
		};
		for (const [path, column] of this.dynamicPaths) if (!column.isNullAt(row) && !isSame(path, column, row)) return 1;
		for (let i = start; i < end; i++) if (!isSame(this.sharedPaths.get(i), this.sharedValueAt(i), 0)) return 1;
		let count = b.sharedData.lengthAt(otherRow);
		for (const column of b.dynamicPaths.values()) if (!column.isNullAt(otherRow)) count++;
		return count === found ? 0 : 1;
	}

	isDefaultAt(row: number): boolean {
		for (const column of this.typedPaths.values()) if (!column.isDefaultAt(row)) return false;
		for (const column of this.dynamicPaths.values()) if (!column.isNullAt(row)) return false;
		return this.sharedData.isDefaultAt(row);
	}

	byteSize(): number {
		let total = this.sharedData.byteSize();
		for (const column of this.typedPaths.values()) total += column.byteSize();
		for (const column of this.dynamicPaths.values()) total += column.byteSize();
		return total;
	}

	builder(): ObjectBuilder {
		return new ObjectBuilder(this);
	}
}

export class ObjectBuilder implements ColumnBuilder {
	readonly #limits: ObjectLimits;
	/** Columns may have fewer rows than there are, and are filled up when the next value comes. */
	readonly #typed = new Map<ByteString, ColumnBuilder>();
	readonly #dynamic = new Map<ByteString, VariantBuilder>();
	readonly #paths = new StringBuilder();
	readonly #values = new StringBuilder();
	#offsets: number[] = [0];

	constructor(source: ColumnObject) {
		this.#limits = source.limits;
		for (const [path, column] of source.typedPaths) this.#typed.set(path, column.builder());
		for (const [path, column] of source.dynamicPaths) this.#dynamic.set(path, column.builder());
	}

	get size(): number {
		return this.#offsets.length - 1;
	}

	#filled<T extends ColumnBuilder>(builder: T, size: number): T {
		while (builder.size < size) builder.appendDefault();
		return builder;
	}

	/** Collects the values of a path with a type. Has a row more than there are if the path had a value since {@link endRow}. */
	typedPath(path: ByteString): ColumnBuilder | undefined {
		const builder = this.#typed.get(path);
		return builder && this.#filled(builder, this.size);
	}

	/** The same for a path without a type; undefined if it belongs to the shared data. Makes a column for a new path if there is room. */
	dynamicPath(path: ByteString): VariantBuilder | undefined {
		let builder = this.#dynamic.get(path);
		if (!builder) {
			if (this.#dynamic.size >= this.#limits.maxPaths) return undefined;
			builder = emptyDynamic(this.#limits.maxTypes).builder();
			this.#dynamic.set(path, builder);
		}
		return this.#filled(builder, this.size);
	}

	/** True if a path without a type has a column already. */
	hasDynamicPath(path: ByteString): boolean {
		return this.#dynamic.has(path);
	}

	/** Adds an entry of the shared data. They have to come in the order of their paths. */
	appendShared(path: ByteString, value: Uint8Array): void {
		this.#paths.append(path);
		this.#values.appendBytes(value);
	}

	/** Ends a row. Paths that had no value get their default. */
	endRow(): void {
		this.#offsets.push(this.#paths.size);
	}

	/** Takes back what was added since the last {@link endRow}. */
	dropRow(): void {
		const { size } = this;
		for (const builder of [...this.#typed.values(), ...this.#dynamic.values()]) if (builder.size > size) builder.pop(builder.size - size);
		const count = this.#paths.size - this.#offsets[size]!;
		this.#paths.pop(count);
		this.#values.pop(count);
	}

	append(value: Value): void {
		const shared: [ByteString, Value][] = [];
		for (const [path, inner] of (value as JsonObjectValue).paths) {
			const typed = this.typedPath(path);
			if (typed) typed.append(inner);
			else {
				const dynamic = this.dynamicPath(path);
				if (dynamic) dynamic.append(inner);
				else if (inner !== null) shared.push([path, inner]);
			}
		}
		for (const [path, inner] of shared.sort((a, b) => comparePaths(a[0], b[0]))) {
			const single = emptyDynamic(this.#limits.maxTypes).builder(1);
			single.append(inner);
			this.#appendSharedFrom(path, single.finish(), 0);
		}
		this.endRow();
	}

	#appendSharedFrom(path: ByteString, column: ColumnVariant, row: number): void {
		this.#paths.append(path);
		sharedValues().write(column, row, this.#values);
	}

	appendDefault(): void {
		this.endRow();
	}

	appendFrom(source: Column, row: number): void {
		this.appendRange(source, row, row + 1);
	}

	appendRange(source: Column, start: number, end: number): void {
		const column = source as ColumnObject;
		for (const [path, typed] of column.typedPaths) this.typedPath(path)!.appendRange(typed, start, end);
		const overflow: [ByteString, ColumnVariant][] = [];
		for (const [path, dynamic] of column.dynamicPaths) {
			const builder = this.dynamicPath(path);
			if (builder) builder.appendRange(dynamic, start, end);
			else overflow.push([path, dynamic]);
		}
		const { offsets } = column.sharedData;
		const { sharedPaths, sharedValues: values } = column;
		for (let row = start; row < end; row++) {
			let next = 0;
			for (let i = offsets[row]!; i < offsets[row + 1]!; i++) {
				const path = sharedPaths.get(i);
				const own = this.#dynamic.get(path);
				if (own) {
					sharedValues().read(values.bytesAt(i), this.#filled(own, this.size));
					continue;
				}
				for (; next < overflow.length && overflow[next]![0] < path; next++) this.#appendOverflow(overflow[next]!, row);
				this.#paths.append(path);
				this.#values.appendFrom(values, i);
			}
			for (; next < overflow.length; next++) this.#appendOverflow(overflow[next]!, row);
			this.endRow();
		}
	}

	#appendOverflow([path, column]: [ByteString, ColumnVariant], row: number): void {
		if (!column.isNullAt(row)) this.#appendSharedFrom(path, column, row);
	}

	pop(count: number): void {
		this.#offsets.length -= count;
		this.dropRow();
	}

	finish(): ColumnObject {
		const { size } = this;
		const finished = <T extends Column>(builders: Map<ByteString, ColumnBuilder>): [ByteString, T][] =>
			[...builders].map(([path, builder]) => [path, this.#filled(builder, size).finish() as T]);
		const entries = new ColumnTuple([this.#paths.finish(), this.#values.finish()]);
		const column = new ColumnObject(
			finished(this.#typed),
			finished<ColumnVariant>(this.#dynamic),
			new ColumnArray(Uint32Array.from(this.#offsets), entries),
			this.#limits,
		);
		this.#offsets = [0];
		return column;
	}
}
