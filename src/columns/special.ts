import { DbError } from "../common/errors.ts";
import { type AggregateStateValue, Column, type ColumnBuilder, type RowIndexes, type Value } from "./column.ts";
import { filterCells } from "./loops.ts";
import type { ColumnNullable } from "./nested.ts";
import { type ColumnString, numberTexts } from "./string.ts";

const cellsOf = ({ buffer, byteOffset, length }: Uint32Array): Int32Array => new Int32Array(buffer, byteOffset, length);

/** One value for any number of rows. {@link data} has exactly one row. */
export class ColumnConst extends Column {
	readonly kind = "const";
	readonly data: Column;
	readonly size: number;

	constructor(data: Column, size: number) {
		super();
		this.data = data.kind === "const" ? (data as ColumnConst).data : data;
		this.size = size;
	}

	override get isConst(): boolean {
		return true;
	}

	override get isNullable(): boolean {
		return this.data.isNullable;
	}

	override isNullAt(): boolean {
		return this.data.isNullAt(0);
	}

	/** The value of every row. */
	get value(): Value {
		return this.data.get(0);
	}

	get(): Value {
		return this.data.get(0);
	}

	override full(): Column {
		if (this.size === 1) return this.data;
		if (this.data.kind === "string") return (this.data as ColumnString).repeat(this.size);
		return this.data.gather(new Uint32Array(this.size));
	}

	slice(start: number, end: number): ColumnConst {
		return new ColumnConst(this.data, end - start);
	}

	filter(_mask: Uint8Array, count: number): ColumnConst {
		return new ColumnConst(this.data, count);
	}

	gather(rows: RowIndexes): Column {
		for (const row of rows) if (row < 0) return this.data.gather(Int32Array.from(rows, (r) => (r < 0 ? -1 : 0)));
		return new ColumnConst(this.data, rows.length);
	}

	compare(_row: number, other: Column, otherRow: number, nullsLast: number): number {
		return other.kind === "const"
			? this.data.compare(0, (other as ColumnConst).data, 0, nullsLast)
			: this.data.compare(0, other, otherRow, nullsLast);
	}

	isDefaultAt(): boolean {
		return this.data.isDefaultAt(0);
	}

	byteSize(): number {
		return this.data.byteSize();
	}

	builder(capacity?: number): ColumnBuilder {
		return this.data.builder(capacity);
	}
}

/** Rows without a value, as in an empty array literal. */
export class ColumnNothing extends Column {
	readonly kind = "nothing";
	readonly size: number;

	constructor(size: number) {
		super();
		this.size = size;
	}

	get(): Value {
		return null;
	}

	slice(start: number, end: number): ColumnNothing {
		return new ColumnNothing(end - start);
	}

	filter(_mask: Uint8Array, count: number): ColumnNothing {
		return new ColumnNothing(count);
	}

	gather(rows: RowIndexes): ColumnNothing {
		return new ColumnNothing(rows.length);
	}

	compare(): number {
		return 0;
	}

	isDefaultAt(): boolean {
		return true;
	}

	byteSize(): number {
		return this.size;
	}

	builder(): ColumnBuilder {
		return new NothingBuilder();
	}
}

class NothingBuilder implements ColumnBuilder {
	size = 0;
	append(): void {
		this.size++;
	}
	appendDefault(): void {
		this.size++;
	}
	appendFrom(): void {
		this.size++;
	}
	appendRange(_source: Column, start: number, end: number): void {
		this.size += end - start;
	}
	pop(count: number): void {
		this.size -= count;
	}
	finish(): ColumnNothing {
		const column = new ColumnNothing(this.size);
		this.size = 0;
		return column;
	}
}

type Indexes = Uint8Array | Uint16Array | Uint32Array;

/** Values looked up in a dictionary. Several entries of the dictionary may be equal, so compare values and not indexes. */
export class ColumnLowCardinality extends Column {
	readonly kind = "low_cardinality";
	/** Of the type inside of `low_cardinality(…)`, nullable if that is. */
	readonly dictionary: Column;
	readonly indexes: Uint32Array;

	constructor(dictionary: Column, indexes: Uint32Array | Indexes) {
		super();
		this.dictionary = dictionary;
		this.indexes = indexes instanceof Uint32Array ? indexes : new Uint32Array(indexes);
	}

	/** Makes a dictionary out of a plain column. */
	static encode(column: Column): ColumnLowCardinality {
		const { nested = column, nulls } = column.kind === "nullable" ? (column as ColumnNullable) : {};
		if (nested.kind === "string") {
			const { numbers, firstRows } = numberTexts(nested as ColumnString, nulls);
			// What stands below a null does not matter to anyone, but the dictionary has the default there.
			const rows = nulls ? Int32Array.from(firstRows, (row) => (nulls[row] !== 0 ? -1 : row)) : firstRows;
			return new ColumnLowCardinality(column.gather(rows), numbers);
		}
		const builder = new LowCardinalityBuilder(column.builder(16));
		for (let row = 0; row < column.size; row++) builder.appendPlain(column, row);
		return builder.finish();
	}

	get size(): number {
		return this.indexes.length;
	}

	override get isNullable(): boolean {
		return this.dictionary.isNullable;
	}

	override isNullAt(row: number): boolean {
		return this.dictionary.isNullAt(this.indexes[row]!);
	}

	/** The column without its dictionary. */
	decode(): Column {
		return this.dictionary.gather(this.indexes);
	}

	get(row: number): Value {
		return this.dictionary.get(this.indexes[row]!);
	}

	slice(start: number, end: number): ColumnLowCardinality {
		return new ColumnLowCardinality(this.dictionary, this.indexes.subarray(start, end));
	}

	filter(mask: Uint8Array, count: number): ColumnLowCardinality {
		const indexes = new Uint32Array(count);
		filterCells(4, cellsOf(this.indexes), mask, cellsOf(indexes));
		return new ColumnLowCardinality(this.dictionary, indexes);
	}

	gather(rows: RowIndexes): ColumnLowCardinality {
		const { dictionary, indexes: source } = this;
		const indexes = new Uint32Array(rows.length);
		let isMissing = false;
		for (let i = 0; i < rows.length; i++) {
			const row = rows[i]!;
			if (row >= 0) indexes[i] = source[row]!;
			else isMissing = true;
		}
		if (isMissing) {
			const { size } = dictionary;
			for (let i = 0; i < rows.length; i++) if (rows[i]! < 0) indexes[i] = size;
			const all = new Int32Array(size + 1).map((_, i) => (i < size ? i : -1));
			return new ColumnLowCardinality(dictionary.gather(all), indexes);
		}
		return new ColumnLowCardinality(dictionary, indexes);
	}

	compare(row: number, other: Column, otherRow: number, nullsLast: number): number {
		const b = other as ColumnLowCardinality;
		if (this.dictionary === b.dictionary && this.indexes[row] === b.indexes[otherRow]) return 0;
		return this.dictionary.compare(this.indexes[row]!, b.dictionary, b.indexes[otherRow]!, nullsLast);
	}

	isDefaultAt(row: number): boolean {
		return this.dictionary.isDefaultAt(this.indexes[row]!);
	}

	/** Several columns can share a large dictionary, so only a part of it counts for one with fewer rows. */
	byteSize(): number {
		const { dictionary, size } = this;
		const share = dictionary.size > size ? size / dictionary.size : 1;
		return Math.round(dictionary.byteSize() * share) + this.indexes.byteLength;
	}

	builder(capacity = 16): LowCardinalityBuilder {
		return new LowCardinalityBuilder(this.dictionary.builder(16), capacity);
	}
}

export class LowCardinalityBuilder implements ColumnBuilder {
	readonly #dictionary: ColumnBuilder;
	readonly #known = new Map<unknown, number>();
	#indexes: Uint32Array;
	/** Takes single values that are read from outside. */
	#value: ColumnBuilder | undefined;
	/** Where the default value stands in the dictionary, or -1. */
	#default = -1;
	size = 0;

	constructor(dictionary: ColumnBuilder, capacity = 16) {
		this.#dictionary = dictionary;
		this.#indexes = new Uint32Array(Math.max(capacity, 4));
	}

	#push(index: number): void {
		if (this.size === this.#indexes.length) {
			const grown = new Uint32Array(this.#indexes.length * 2);
			grown.set(this.#indexes);
			this.#indexes = grown;
		}
		this.#indexes[this.size++] = index;
	}

	append(value: Value): void {
		let index = this.#known.get(value);
		if (index === undefined) {
			index = this.#dictionary.size;
			// 0 and -0 are one value, and 0 is the one that stays.
			this.#dictionary.append(value === 0 ? 0 : value);
			this.#known.set(value, index);
		}
		this.#push(index);
	}

	appendDefault(): void {
		if (this.#default < 0) {
			this.#default = this.#dictionary.size;
			this.#dictionary.appendDefault();
		}
		this.#push(this.#default);
	}

	/** Appends a row of a column of the type of the dictionary. */
	appendPlain(source: Column, row: number): void {
		this.append(source.get(row));
	}

	/** Appends the value that `read` puts into a builder of the type of the dictionary; nothing if it gives false. */
	appendRead(read: (builder: ColumnBuilder) => boolean): boolean {
		if (!this.#value) {
			const values = this.#dictionary.finish();
			this.#value = values.builder(1);
			this.#dictionary.appendRange(values, 0, values.size);
		}
		if (!read(this.#value)) return false;
		this.appendPlain(this.#value.finish(), 0);
		return true;
	}

	appendFrom(source: Column, row: number): void {
		const column = source as ColumnLowCardinality;
		this.append(column.dictionary.get(column.indexes[row]!));
	}

	appendRange(source: Column, start: number, end: number): void {
		const column = source as ColumnLowCardinality;
		const { dictionary, indexes } = column;
		if (dictionary.size > 2 * (end - start) + 1024) {
			for (let row = start; row < end; row++) this.appendFrom(source, row);
			return;
		}
		/** Places in this dictionary plus 1. */
		const translated = new Uint32Array(dictionary.size);
		const needed = this.size + end - start;
		if (needed > this.#indexes.length) {
			const grown = new Uint32Array(Math.max(needed, this.#indexes.length * 2));
			grown.set(this.#indexes.subarray(0, this.size));
			this.#indexes = grown;
		}
		const target = this.#indexes;
		const shift = this.size - start;
		for (let row = start; row < end; row++) {
			const index = indexes[row]!;
			if (translated[index] === 0) {
				this.size = shift + row;
				this.append(dictionary.get(index));
				translated[index] = target[shift + row]! + 1;
			} else target[shift + row] = translated[index]! - 1;
		}
		this.size = needed;
	}

	pop(count: number): void {
		this.size -= count;
	}

	finish(): ColumnLowCardinality {
		const column = new ColumnLowCardinality(this.#dictionary.finish(), this.#indexes.subarray(0, this.size));
		this.#known.clear();
		this.#default = -1;
		this.#indexes = new Uint32Array(4);
		this.size = 0;
		return column;
	}
}

/** States of an aggregate function. A default row is made with `create`. */
export class ColumnAggregateState extends Column {
	readonly kind = "aggregate_state";
	readonly states: readonly AggregateStateValue[];
	readonly create: () => AggregateStateValue;

	constructor(states: readonly AggregateStateValue[], create: () => AggregateStateValue) {
		super();
		this.states = states;
		this.create = create;
	}

	get size(): number {
		return this.states.length;
	}

	get(row: number): AggregateStateValue {
		return this.states[row]!;
	}

	slice(start: number, end: number): ColumnAggregateState {
		return new ColumnAggregateState(this.states.slice(start, end), this.create);
	}

	filter(mask: Uint8Array): ColumnAggregateState {
		return new ColumnAggregateState(
			this.states.filter((_, row) => mask[row] !== 0),
			this.create,
		);
	}

	gather(rows: RowIndexes): ColumnAggregateState {
		return new ColumnAggregateState(
			Array.from(rows, (row) => (row < 0 ? this.create() : this.states[row]!)),
			this.create,
		);
	}

	compare(): number {
		throw new DbError("NOT_IMPLEMENTED", "Method compareAt is not supported for ColumnAggregateFunction");
	}

	isDefaultAt(): boolean {
		return false;
	}

	byteSize(): number {
		return this.size * 64;
	}

	builder(): AggregateStateBuilder {
		return new AggregateStateBuilder(this.create);
	}
}

export class AggregateStateBuilder implements ColumnBuilder {
	#states: AggregateStateValue[] = [];
	readonly #create: () => AggregateStateValue;

	constructor(create: () => AggregateStateValue) {
		this.#create = create;
	}

	get size(): number {
		return this.#states.length;
	}

	append(value: Value): void {
		this.#states.push(value as AggregateStateValue);
	}

	appendDefault(): void {
		this.#states.push(this.#create());
	}

	appendFrom(source: Column, row: number): void {
		this.#states.push((source as ColumnAggregateState).states[row]!);
	}

	appendRange(source: Column, start: number, end: number): void {
		for (let row = start; row < end; row++) this.appendFrom(source, row);
	}

	pop(count: number): void {
		this.#states.length -= count;
	}

	finish(): ColumnAggregateState {
		const column = new ColumnAggregateState(this.#states, this.#create);
		this.#states = [];
		return column;
	}
}
