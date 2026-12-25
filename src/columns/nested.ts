import { Column, type ColumnBuilder, type RowIndexes, type Value } from "./column.ts";
import { ColumnVector } from "./vector.ts";

/** Grows a list of offsets by one row of `length` elements. */
class OffsetsBuilder {
	offsets: Uint32Array;
	size = 0;

	constructor(capacity: number) {
		this.offsets = new Uint32Array(Math.max(capacity, 4) + 1);
	}

	push(length: number): void {
		if (this.size + 1 === this.offsets.length) {
			const grown = new Uint32Array(this.offsets.length * 2);
			grown.set(this.offsets);
			this.offsets = grown;
		}
		this.offsets[this.size + 1] = this.offsets[this.size]! + length;
		this.size++;
	}

	finish(): Uint32Array {
		const offsets = this.offsets.subarray(0, this.size + 1);
		this.offsets = new Uint32Array(5);
		this.size = 0;
		return offsets;
	}
}

/** Arrays. Row `i` is elements `[offsets[i], offsets[i + 1])` of {@link data}; the first offset need not be zero. */
export class ColumnArray extends Column {
	readonly kind = "array";
	/** One more than there are rows. */
	readonly offsets: Uint32Array;
	readonly data: Column;

	constructor(offsets: Uint32Array, data: Column) {
		super();
		this.offsets = offsets;
		this.data = data.full();
	}

	get size(): number {
		return this.offsets.length - 1;
	}

	get(row: number): Value[] {
		const start = this.offsets[row]!;
		const values: Value[] = new Array(this.offsets[row + 1]! - start);
		for (let i = 0; i < values.length; i++) values[i] = this.data.get(start + i);
		return values;
	}

	lengthAt(row: number): number {
		return this.offsets[row + 1]! - this.offsets[row]!;
	}

	/** The elements of one row, sharing memory. */
	elementsAt(row: number): Column {
		return this.data.slice(this.offsets[row]!, this.offsets[row + 1]!);
	}

	/** The same rows with offsets from zero and no elements outside of them. */
	compact(): ColumnArray {
		const first = this.offsets[0]!;
		const last = this.offsets[this.size]!;
		if (first === 0 && last === this.data.size) return this;
		const data = this.data.slice(first, last);
		if (first === 0) return new ColumnArray(this.offsets, data);
		const offsets = new Uint32Array(this.offsets.length);
		for (let i = 0; i < offsets.length; i++) offsets[i] = this.offsets[i]! - first;
		return new ColumnArray(offsets, data);
	}

	slice(start: number, end: number): ColumnArray {
		if (start === 0 && end === this.size) return this;
		return new ColumnArray(this.offsets.subarray(start, end + 1), this.data);
	}

	filter(mask: Uint8Array, count: number): ColumnArray {
		if (count === mask.length) return this;
		const rows = new Uint32Array(count);
		let n = 0;
		for (let i = 0; i < mask.length; i++) if (mask[i] !== 0) rows[n++] = i;
		return this.gather(rows);
	}

	gather(rows: RowIndexes): ColumnArray {
		const offsets = new Uint32Array(rows.length + 1);
		let total = 0;
		for (let i = 0; i < rows.length; i++) {
			const row = rows[i]!;
			if (row >= 0) total += this.offsets[row + 1]! - this.offsets[row]!;
			offsets[i + 1] = total;
		}
		const elements = new Uint32Array(total);
		let n = 0;
		for (let i = 0; i < rows.length; i++) {
			const row = rows[i]!;
			if (row >= 0) for (let k = this.offsets[row]!; k < this.offsets[row + 1]!; k++) elements[n++] = k;
		}
		return new ColumnArray(offsets, this.data.gather(elements));
	}

	compare(row: number, other: Column, otherRow: number, nullsLast: number): number {
		const b = other as ColumnArray;
		const start = this.offsets[row]!;
		const otherStart = b.offsets[otherRow]!;
		const length = this.offsets[row + 1]! - start;
		const otherLength = b.offsets[otherRow + 1]! - otherStart;
		for (let i = 0; i < length && i < otherLength; i++) {
			const order = this.data.compare(start + i, b.data, otherStart + i, nullsLast);
			if (order !== 0) return order;
		}
		return Math.sign(length - otherLength);
	}

	isDefaultAt(row: number): boolean {
		return this.offsets[row] === this.offsets[row + 1];
	}

	byteSize(): number {
		return this.size * 8 + this.compact().data.byteSize();
	}

	builder(capacity = 16): ArrayBuilder {
		return new ArrayBuilder(this.data.builder(capacity), capacity);
	}
}

export class ArrayBuilder implements ColumnBuilder {
	readonly data: ColumnBuilder;
	readonly #offsets: OffsetsBuilder;

	constructor(data: ColumnBuilder, capacity = 16) {
		this.data = data;
		this.#offsets = new OffsetsBuilder(capacity);
	}

	get size(): number {
		return this.#offsets.size;
	}

	/** Ends a row with the elements that were put into {@link data} since the last row. */
	commit(): void {
		this.#offsets.push(this.data.size - this.#offsets.offsets[this.#offsets.size]!);
	}

	/** Takes back the end of the last row, so that more elements can go into it. */
	reopen(): void {
		this.#offsets.size--;
	}

	/** How many elements stand before a row. */
	elementsBefore(row: number): number {
		return this.#offsets.offsets[row]!;
	}

	append(value: Value): void {
		for (const element of value as Value[]) this.data.append(element);
		this.commit();
	}

	appendDefault(): void {
		this.#offsets.push(0);
	}

	appendFrom(source: Column, row: number): void {
		const column = source as ColumnArray;
		const start = column.offsets[row]!;
		const end = column.offsets[row + 1]!;
		if (end > start) this.data.appendRange(column.data, start, end);
		this.#offsets.push(end - start);
	}

	appendRange(source: Column, start: number, end: number): void {
		const column = source as ColumnArray;
		this.data.appendRange(column.data, column.offsets[start]!, column.offsets[end]!);
		for (let row = start; row < end; row++) this.#offsets.push(column.offsets[row + 1]! - column.offsets[row]!);
	}

	pop(count: number): void {
		const size = this.#offsets.size - count;
		this.data.pop(this.data.size - this.#offsets.offsets[size]!);
		this.#offsets.size = size;
	}

	finish(): ColumnArray {
		return new ColumnArray(this.#offsets.finish(), this.data.finish());
	}
}

/** Tuples, one column for each element. The number of rows is kept for the empty tuple. */
export class ColumnTuple extends Column {
	readonly kind = "tuple";
	readonly elements: readonly Column[];
	readonly size: number;

	constructor(elements: readonly Column[], size: number = elements[0]?.size ?? 0) {
		super();
		this.elements = elements.some((element) => element.isConst) ? elements.map((element) => element.full()) : elements;
		this.size = size;
	}

	get(row: number): Value[] {
		return this.elements.map((element) => element.get(row));
	}

	slice(start: number, end: number): ColumnTuple {
		return new ColumnTuple(
			this.elements.map((element) => element.slice(start, end)),
			end - start,
		);
	}

	filter(mask: Uint8Array, count: number): ColumnTuple {
		return new ColumnTuple(
			this.elements.map((element) => element.filter(mask, count)),
			count,
		);
	}

	gather(rows: RowIndexes): ColumnTuple {
		return new ColumnTuple(
			this.elements.map((element) => element.gather(rows)),
			rows.length,
		);
	}

	compare(row: number, other: Column, otherRow: number, nullsLast: number): number {
		const b = other as ColumnTuple;
		for (let i = 0; i < this.elements.length; i++) {
			const order = this.elements[i]!.compare(row, b.elements[i]!, otherRow, nullsLast);
			if (order !== 0) return order;
		}
		return 0;
	}

	isDefaultAt(row: number): boolean {
		return this.elements.every((element) => element.isDefaultAt(row));
	}

	byteSize(): number {
		let total = 0;
		for (const element of this.elements) total += element.byteSize();
		return total;
	}

	builder(capacity = 16): TupleBuilder {
		return new TupleBuilder(this.elements.map((element) => element.builder(capacity)));
	}
}

export class TupleBuilder implements ColumnBuilder {
	readonly elements: ColumnBuilder[];
	size = 0;

	constructor(elements: ColumnBuilder[]) {
		this.elements = elements;
	}

	/** Ends a row whose values were put into {@link elements} directly. */
	commit(): void {
		this.size++;
	}

	append(value: Value): void {
		const values = value as Value[];
		for (let i = 0; i < this.elements.length; i++) this.elements[i]!.append(values[i]!);
		this.size++;
	}

	appendDefault(): void {
		for (const element of this.elements) element.appendDefault();
		this.size++;
	}

	appendFrom(source: Column, row: number): void {
		const column = source as ColumnTuple;
		for (let i = 0; i < this.elements.length; i++) this.elements[i]!.appendFrom(column.elements[i]!, row);
		this.size++;
	}

	appendRange(source: Column, start: number, end: number): void {
		const column = source as ColumnTuple;
		for (let i = 0; i < this.elements.length; i++) this.elements[i]!.appendRange(column.elements[i]!, start, end);
		this.size += end - start;
	}

	pop(count: number): void {
		for (const element of this.elements) element.pop(count);
		this.size -= count;
	}

	finish(): ColumnTuple {
		const column = new ColumnTuple(
			this.elements.map((element) => element.finish()),
			this.size,
		);
		this.size = 0;
		return column;
	}
}

/** Maps, stored as arrays of (key, value) tuples. */
export class ColumnMap extends Column {
	readonly kind = "map";
	readonly nested: ColumnArray;

	constructor(nested: ColumnArray) {
		super();
		this.nested = nested;
	}

	static from(offsets: Uint32Array, keys: Column, values: Column): ColumnMap {
		return new ColumnMap(new ColumnArray(offsets, new ColumnTuple([keys, values])));
	}

	get size(): number {
		return this.nested.size;
	}

	get offsets(): Uint32Array {
		return this.nested.offsets;
	}

	get keys(): Column {
		return (this.nested.data as ColumnTuple).elements[0]!;
	}

	get values(): Column {
		return (this.nested.data as ColumnTuple).elements[1]!;
	}

	get(row: number): Value[] {
		return this.nested.get(row);
	}

	compact(): ColumnMap {
		return new ColumnMap(this.nested.compact());
	}

	slice(start: number, end: number): ColumnMap {
		return new ColumnMap(this.nested.slice(start, end));
	}

	filter(mask: Uint8Array, count: number): ColumnMap {
		return new ColumnMap(this.nested.filter(mask, count));
	}

	gather(rows: RowIndexes): ColumnMap {
		return new ColumnMap(this.nested.gather(rows));
	}

	compare(row: number, other: Column, otherRow: number, nullsLast: number): number {
		return this.nested.compare(row, (other as ColumnMap).nested, otherRow, nullsLast);
	}

	isDefaultAt(row: number): boolean {
		return this.nested.isDefaultAt(row);
	}

	byteSize(): number {
		return this.nested.byteSize();
	}

	builder(capacity = 16): MapBuilder {
		return new MapBuilder(this.nested.builder(capacity));
	}
}

export class MapBuilder implements ColumnBuilder {
	readonly nested: ArrayBuilder;

	constructor(nested: ArrayBuilder) {
		this.nested = nested;
	}

	get size(): number {
		return this.nested.size;
	}

	append(value: Value): void {
		this.nested.append(value);
	}

	appendDefault(): void {
		this.nested.appendDefault();
	}

	appendFrom(source: Column, row: number): void {
		this.nested.appendFrom((source as ColumnMap).nested, row);
	}

	appendRange(source: Column, start: number, end: number): void {
		this.nested.appendRange((source as ColumnMap).nested, start, end);
	}

	pop(count: number): void {
		this.nested.pop(count);
	}

	finish(): ColumnMap {
		return new ColumnMap(this.nested.finish());
	}
}

/** Values that can be null. Rows that are null hold a default value in {@link nested}, or any other value. */
export class ColumnNullable extends Column {
	readonly kind = "nullable";
	readonly nested: Column;
	/** 1 for null, 0 for a value. */
	readonly nulls: Uint8Array;

	constructor(nested: Column, nulls: Uint8Array) {
		super();
		this.nested = nested.full();
		this.nulls = nulls;
	}

	/** All rows null. */
	static allNull(emptyNested: Column, size: number): ColumnNullable {
		return new ColumnNullable(emptyNested.gather(new Int32Array(size).fill(-1)), new Uint8Array(size).fill(1));
	}

	get size(): number {
		return this.nulls.length;
	}

	override get isNullable(): boolean {
		return true;
	}

	override isNullAt(row: number): boolean {
		return this.nulls[row] !== 0;
	}

	/** True if any row is null. */
	hasNulls(): boolean {
		return this.nulls.includes(1);
	}

	get(row: number): Value {
		return this.nulls[row] !== 0 ? null : this.nested.get(row);
	}

	/** The null map as a column of uint8. */
	nullsColumn(): ColumnVector {
		return new ColumnVector("u8", this.nulls);
	}

	slice(start: number, end: number): ColumnNullable {
		return new ColumnNullable(this.nested.slice(start, end), this.nulls.subarray(start, end));
	}

	filter(mask: Uint8Array, count: number): ColumnNullable {
		return new ColumnNullable(this.nested.filter(mask, count), this.nullsColumn().filter(mask, count).data as Uint8Array);
	}

	gather(rows: RowIndexes): ColumnNullable {
		const nulls = new Uint8Array(rows.length);
		for (let i = 0; i < rows.length; i++) nulls[i] = rows[i]! < 0 ? 1 : this.nulls[rows[i]!]!;
		return new ColumnNullable(this.nested.gather(rows), nulls);
	}

	compare(row: number, other: Column, otherRow: number, nullsLast: number): number {
		const b = other as ColumnNullable;
		const isNull = this.nulls[row] !== 0;
		const otherIsNull = b.nulls[otherRow] !== 0;
		if (isNull || otherIsNull) return isNull && otherIsNull ? 0 : isNull ? nullsLast : -nullsLast;
		return this.nested.compare(row, b.nested, otherRow, nullsLast);
	}

	isDefaultAt(row: number): boolean {
		return this.nulls[row] !== 0;
	}

	byteSize(): number {
		return this.nested.byteSize() + this.nulls.length;
	}

	builder(capacity = 16): NullableBuilder {
		return new NullableBuilder(this.nested.builder(capacity), capacity);
	}
}

export class NullableBuilder implements ColumnBuilder {
	readonly nested: ColumnBuilder;
	#nulls: Uint8Array;

	constructor(nested: ColumnBuilder, capacity = 16) {
		this.nested = nested;
		this.#nulls = new Uint8Array(Math.max(capacity, 4));
	}

	get size(): number {
		return this.nested.size;
	}

	#reserve(rows: number): void {
		if (rows <= this.#nulls.length) return;
		const grown = new Uint8Array(Math.max(rows, this.#nulls.length * 2));
		grown.set(this.#nulls);
		this.#nulls = grown;
	}

	#mark(row: number, count: number, isNull: number): void {
		this.#reserve(row + count);
		this.#nulls.fill(isNull, row, row + count);
	}

	/** Marks the row that was just put into {@link nested} as null or not. */
	commit(isNull: boolean): void {
		const rows = this.nested.size;
		this.#reserve(rows);
		this.#nulls[rows - 1] = isNull ? 1 : 0;
	}

	append(value: Value): void {
		if (value === null) this.appendDefault();
		else {
			this.nested.append(value);
			this.commit(false);
		}
	}

	appendDefault(): void {
		this.nested.appendDefault();
		this.commit(true);
	}

	appendFrom(source: Column, row: number): void {
		const column = source as ColumnNullable;
		this.nested.appendFrom(column.nested, row);
		this.commit(column.nulls[row] !== 0);
	}

	appendRange(source: Column, start: number, end: number): void {
		const column = source as ColumnNullable;
		const size = this.nested.size;
		this.nested.appendRange(column.nested, start, end);
		this.#mark(size, end - start, 0);
		this.#nulls.set(column.nulls.subarray(start, end), size);
	}

	pop(count: number): void {
		this.nested.pop(count);
	}

	finish(): ColumnNullable {
		const nulls = this.#nulls.subarray(0, this.nested.size);
		this.#nulls = new Uint8Array(4);
		return new ColumnNullable(this.nested.finish(), nulls);
	}
}
