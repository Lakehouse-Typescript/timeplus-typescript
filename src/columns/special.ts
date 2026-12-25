import { DbError } from "../common/errors.ts";
import { type AggregateStateValue, Column, type ColumnBuilder, type RowIndexes, type Value, VariantValue } from "./column.ts";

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
		this.indexes = indexes instanceof Uint32Array ? indexes : Uint32Array.from(indexes);
	}

	/** Makes a dictionary out of a plain column. */
	static encode(column: Column): ColumnLowCardinality {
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
		let n = 0;
		for (let i = 0; i < mask.length; i++) if (mask[i] !== 0) indexes[n++] = this.indexes[i]!;
		return new ColumnLowCardinality(this.dictionary, indexes);
	}

	gather(rows: RowIndexes): ColumnLowCardinality {
		let dictionary = this.dictionary;
		let missing = -1;
		const indexes = new Uint32Array(rows.length);
		for (let i = 0; i < rows.length; i++) {
			const row = rows[i]!;
			if (row >= 0) indexes[i] = this.indexes[row]!;
			else {
				if (missing < 0) {
					missing = dictionary.size;
					const grown = new Int32Array(missing + 1);
					for (let k = 0; k < missing; k++) grown[k] = k;
					grown[missing] = -1;
					dictionary = dictionary.gather(grown);
				}
				indexes[i] = missing;
			}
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

	byteSize(): number {
		return this.dictionary.byteSize() + this.indexes.byteLength;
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
			this.#dictionary.append(value);
			this.#known.set(value, index);
		}
		this.#push(index);
	}

	appendDefault(): void {
		this.#dictionary.appendDefault();
		this.#push(this.#dictionary.size - 1);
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
		const translated = new Map<number, number>();
		for (let row = start; row < end; row++) {
			const index = column.indexes[row]!;
			const known = translated.get(index);
			if (known !== undefined) this.#push(known);
			else {
				this.append(column.dictionary.get(index));
				translated.set(index, this.#indexes[this.size - 1]!);
			}
		}
	}

	pop(count: number): void {
		this.size -= count;
	}

	finish(): ColumnLowCardinality {
		const column = new ColumnLowCardinality(this.#dictionary.finish(), this.#indexes.subarray(0, this.size));
		this.#known.clear();
		this.#indexes = new Uint32Array(4);
		this.size = 0;
		return column;
	}
}

/** Value of {@link ColumnVariant.discriminators} for null. */
export const NULL_DISCRIMINATOR = 255;

/** Rows of several types. `variants[discriminators[i]]` holds row `i` at `offsets[i]`. */
export class ColumnVariant extends Column {
	readonly kind: "variant" | "dynamic";
	/** Names of the types of {@link variants}; sorted by name for a variant. */
	readonly types: readonly string[];
	readonly variants: readonly Column[];
	readonly discriminators: Uint8Array;
	readonly offsets: Uint32Array;

	constructor(
		types: readonly string[],
		variants: readonly Column[],
		discriminators: Uint8Array,
		offsets: Uint32Array,
		kind: "variant" | "dynamic" = "variant",
	) {
		super();
		this.kind = kind;
		this.types = types;
		this.variants = variants;
		this.discriminators = discriminators;
		this.offsets = offsets;
	}

	get size(): number {
		return this.discriminators.length;
	}

	override get isNullable(): boolean {
		return true;
	}

	override isNullAt(row: number): boolean {
		return this.discriminators[row] === NULL_DISCRIMINATOR;
	}

	get(row: number): Value {
		const discriminator = this.discriminators[row]!;
		if (discriminator === NULL_DISCRIMINATOR) return null;
		return new VariantValue(this.types[discriminator]!, this.variants[discriminator]!.get(this.offsets[row]!));
	}

	#with(discriminators: Uint8Array, offsets: Uint32Array): ColumnVariant {
		return new ColumnVariant(this.types, this.variants, discriminators, offsets, this.kind);
	}

	slice(start: number, end: number): ColumnVariant {
		return this.#with(this.discriminators.subarray(start, end), this.offsets.subarray(start, end));
	}

	filter(mask: Uint8Array, count: number): ColumnVariant {
		const rows = new Uint32Array(count);
		let n = 0;
		for (let i = 0; i < mask.length; i++) if (mask[i] !== 0) rows[n++] = i;
		return this.gather(rows);
	}

	gather(rows: RowIndexes): ColumnVariant {
		const discriminators = new Uint8Array(rows.length);
		const offsets = new Uint32Array(rows.length);
		for (let i = 0; i < rows.length; i++) {
			const row = rows[i]!;
			discriminators[i] = row < 0 ? NULL_DISCRIMINATOR : this.discriminators[row]!;
			offsets[i] = row < 0 ? 0 : this.offsets[row]!;
		}
		return this.#with(discriminators, offsets);
	}

	compare(row: number, other: Column, otherRow: number, nullsLast: number): number {
		const b = other as ColumnVariant;
		const x = this.discriminators[row]!;
		const y = b.discriminators[otherRow]!;
		if (x === NULL_DISCRIMINATOR || y === NULL_DISCRIMINATOR) return x === y ? 0 : x === NULL_DISCRIMINATOR ? nullsLast : -nullsLast;
		const typeX = this.types[x]!;
		const typeY = b.types[y]!;
		if (typeX !== typeY) return typeX < typeY ? -1 : 1;
		return this.variants[x]!.compare(this.offsets[row]!, b.variants[y]!, b.offsets[otherRow]!, nullsLast);
	}

	isDefaultAt(row: number): boolean {
		return this.discriminators[row] === NULL_DISCRIMINATOR;
	}

	byteSize(): number {
		let total = this.size * 9;
		for (const variant of this.variants) total += variant.byteSize();
		return total;
	}

	builder(): VariantBuilder {
		return new VariantBuilder(
			this.types,
			this.variants.map((variant) => variant.builder()),
			this.kind,
		);
	}
}

let emptyColumnOfType: ((typeName: string) => Column) | undefined;

/** Set by the type registry, so that a dynamic column can take types that it has not seen yet. */
export function setColumnFactory(factory: (typeName: string) => Column): void {
	emptyColumnOfType = factory;
}

export class VariantBuilder implements ColumnBuilder {
	readonly #kind: "variant" | "dynamic";
	readonly #types: string[];
	readonly #byType = new Map<string, number>();
	readonly #variants: ColumnBuilder[];
	#discriminators: number[] = [];
	#offsets: number[] = [];

	constructor(types: readonly string[], variants: ColumnBuilder[], kind: "variant" | "dynamic") {
		this.#kind = kind;
		this.#types = [...types];
		this.#variants = variants;
		for (let i = 0; i < types.length; i++) this.#byType.set(types[i]!, i);
	}

	get size(): number {
		return this.#discriminators.length;
	}

	#variant(type: string): number {
		const known = this.#byType.get(type);
		if (known !== undefined) return known;
		if (this.#kind === "variant")
			throw new DbError("TYPE_MISMATCH", `Type ${type} is not a part of the variant (${this.#types.join(", ")})`);
		if (!emptyColumnOfType) throw new DbError("LOGICAL_ERROR", "The type registry is not loaded");
		const index = this.#types.length;
		if (index >= NULL_DISCRIMINATOR) throw new DbError("TOO_LARGE_ARRAY_SIZE", "Too many types in one dynamic column");
		this.#types.push(type);
		this.#variants.push(emptyColumnOfType(type).builder());
		this.#byType.set(type, index);
		return index;
	}

	append(value: Value): void {
		if (value === null) {
			this.appendDefault();
			return;
		}
		const { type, value: inner } = value as VariantValue;
		const index = this.#variant(type);
		this.#discriminators.push(index);
		this.#offsets.push(this.#variants[index]!.size);
		this.#variants[index]!.append(inner);
	}

	appendDefault(): void {
		this.#discriminators.push(NULL_DISCRIMINATOR);
		this.#offsets.push(0);
	}

	appendFrom(source: Column, row: number): void {
		const column = source as ColumnVariant;
		const discriminator = column.discriminators[row]!;
		if (discriminator === NULL_DISCRIMINATOR) {
			this.appendDefault();
			return;
		}
		const index = this.#variant(column.types[discriminator]!);
		this.#discriminators.push(index);
		this.#offsets.push(this.#variants[index]!.size);
		this.#variants[index]!.appendFrom(column.variants[discriminator]!, column.offsets[row]!);
	}

	appendRange(source: Column, start: number, end: number): void {
		for (let row = start; row < end; row++) this.appendFrom(source, row);
	}

	pop(count: number): void {
		for (let i = 0; i < count; i++) {
			const discriminator = this.#discriminators.pop()!;
			this.#offsets.pop();
			if (discriminator !== NULL_DISCRIMINATOR) this.#variants[discriminator]!.pop(1);
		}
	}

	finish(): ColumnVariant {
		const column = new ColumnVariant(
			[...this.#types],
			this.#variants.map((variant) => variant.finish()),
			Uint8Array.from(this.#discriminators),
			Uint32Array.from(this.#offsets),
			this.#kind,
		);
		this.#discriminators = [];
		this.#offsets = [];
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
