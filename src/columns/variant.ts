import { DbError } from "../common/errors.ts";
import { Column, type ColumnBuilder, type RowIndexes, type Value, VariantValue } from "./column.ts";

/** Value of {@link ColumnVariant.discriminators} for null. */
export const NULL_DISCRIMINATOR = 255;

/** The most types that a dynamic column keeps apart from the others. */
export const dynamicTypesLimit = 254;

/** Stands for the types in the shared data where the types of a dynamic column are listed. */
export const sharedTypesName = "shared_variant";

const nothingShared: ReadonlySet<number> = new Set();

/** How many values the parts of a json or dynamic column had where it was read or merged from. */
export interface ColumnStatistics {
	readonly source: "read" | "merge";
	/** Values by name of the type, or by path. */
	readonly values: ReadonlyMap<string, number>;
	/** The same for what has no column of its own. */
	readonly shared: Iterable<readonly [string, number]>;
}

export interface DynamicOptions {
	/** Types beyond this number are written together, as "shared data". */
	readonly maxTypes?: number;
	/** Numbers of the types that belong there. */
	readonly shared?: ReadonlySet<number>;
	readonly statistics?: ColumnStatistics;
}

/** Rows of several types. `variants[discriminators[i]]` holds row `i` at `offsets[i]`. */
export class ColumnVariant extends Column {
	readonly kind: "variant" | "dynamic";
	/** Names of the types of {@link variants}; sorted by name for a variant. */
	readonly types: readonly string[];
	readonly variants: readonly Column[];
	readonly discriminators: Uint8Array;
	readonly offsets: Uint32Array;
	readonly maxTypes: number;
	/** Types of a dynamic column that are written as shared data. One of the same name can be there without that. */
	readonly shared: ReadonlySet<number>;
	readonly statistics: ColumnStatistics | undefined;

	constructor(
		types: readonly string[],
		variants: readonly Column[],
		discriminators: Uint8Array,
		offsets: Uint32Array,
		kind: "variant" | "dynamic" = "variant",
		{ maxTypes = dynamicTypesLimit, shared = nothingShared, statistics }: DynamicOptions = {},
	) {
		super();
		this.kind = kind;
		this.types = types;
		this.variants = variants;
		this.discriminators = discriminators;
		this.offsets = offsets;
		this.maxTypes = maxTypes;
		this.shared = shared;
		this.statistics = statistics;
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

	/** Name of the type of a value, or undefined for null. */
	typeAt(row: number): string | undefined {
		return this.types[this.discriminators[row]!];
	}

	get(row: number): Value {
		const discriminator = this.discriminators[row]!;
		if (discriminator === NULL_DISCRIMINATOR) return null;
		return new VariantValue(this.types[discriminator]!, this.variants[discriminator]!.get(this.offsets[row]!));
	}

	/** Other rows of the same types. */
	withRows(discriminators: Uint8Array, offsets: Uint32Array): ColumnVariant {
		return new ColumnVariant(this.types, this.variants, discriminators, offsets, this.kind, this);
	}

	slice(start: number, end: number): ColumnVariant {
		return this.withRows(this.discriminators.subarray(start, end), this.offsets.subarray(start, end));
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
		return this.withRows(discriminators, offsets);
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

	builder(capacity?: number): VariantBuilder {
		const variants = this.variants.map((variant) => variant.builder());
		return new VariantBuilder(this.types, variants, this.kind, this, capacity);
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
	readonly #variants: ColumnBuilder[];
	/** Types with a place of their own. */
	readonly #own = new Map<string, number>();
	/** Types in the shared data. */
	readonly #shared = new Map<string, number>();
	readonly #maxTypes: number;
	#discriminators: Uint8Array;
	#offsets: Uint32Array;
	size = 0;

	constructor(
		types: readonly string[],
		variants: ColumnBuilder[],
		kind: "variant" | "dynamic",
		{ maxTypes = dynamicTypesLimit, shared = nothingShared }: DynamicOptions = {},
		capacity = 16,
	) {
		this.#kind = kind;
		this.#types = [...types];
		this.#variants = variants;
		this.#maxTypes = maxTypes;
		for (let i = 0; i < types.length; i++) (shared.has(i) ? this.#shared : this.#own).set(types[i]!, i);
		this.#discriminators = new Uint8Array(Math.max(4, capacity));
		this.#offsets = new Uint32Array(this.#discriminators.length);
	}

	/** Where values of a type go. Types that are new become shared data if there are too many or if they were that before. */
	indexOf(type: string, wasShared = false): number {
		const own = this.#own.get(type);
		if (own !== undefined) return own;
		if (this.#kind === "variant")
			throw new DbError("TYPE_MISMATCH", `Type ${type} is not a part of the variant (${this.#types.join(", ")})`);
		const list = wasShared || this.#own.size >= this.#maxTypes ? this.#shared : this.#own;
		const known = list.get(type);
		if (known !== undefined) return known;
		if (!emptyColumnOfType) throw new DbError("LOGICAL_ERROR", "The type registry is not loaded");
		const index = this.#types.length;
		if (index >= NULL_DISCRIMINATOR) throw new DbError("TOO_LARGE_ARRAY_SIZE", "Too many types in one dynamic column");
		this.#types.push(type);
		this.#variants.push(emptyColumnOfType(type).builder());
		list.set(type, index);
		return index;
	}

	/** How many types have a place of their own. */
	get ownCount(): number {
		return this.#own.size;
	}

	/** The types with a place of their own and their numbers, sorted by name. */
	ownTypes(): [type: string, index: number][] {
		return [...this.#own].sort((a, b) => (a[0] < b[0] ? -1 : 1));
	}

	/** Collects the values of one type. Rows for them are added with {@link commit}. */
	variant(index: number): ColumnBuilder {
		return this.#variants[index]!;
	}

	/** Adds a row for the value that was last put into a variant. */
	commit(index: number): void {
		this.#push(index, this.#variants[index]!.size - 1);
	}

	#push(discriminator: number, offset: number): void {
		if (this.size === this.#discriminators.length) {
			const discriminators = new Uint8Array(this.size * 2);
			discriminators.set(this.#discriminators);
			this.#discriminators = discriminators;
			const offsets = new Uint32Array(this.size * 2);
			offsets.set(this.#offsets);
			this.#offsets = offsets;
		}
		this.#discriminators[this.size] = discriminator;
		this.#offsets[this.size++] = offset;
	}

	append(value: Value): void {
		if (value === null) {
			this.appendDefault();
			return;
		}
		const { type, value: inner } = value as VariantValue;
		const index = this.indexOf(type);
		this.#variants[index]!.append(inner);
		this.commit(index);
	}

	appendDefault(): void {
		this.#push(NULL_DISCRIMINATOR, 0);
	}

	#appendVariant(index: number, source: ColumnVariant, discriminator: number, row: number): void {
		this.#variants[index]!.appendFrom(source.variants[discriminator]!, source.offsets[row]!);
		this.commit(index);
	}

	appendFrom(source: Column, row: number): void {
		const column = source as ColumnVariant;
		const discriminator = column.discriminators[row]!;
		if (discriminator === NULL_DISCRIMINATOR) {
			this.appendDefault();
			return;
		}
		// All types of the other column are taken over if there is room for them.
		const isShared = column.shared.has(discriminator);
		if (this.#kind === "dynamic" && !isShared) this.#addTypes(column, false);
		this.#appendVariant(this.indexOf(column.types[discriminator]!, isShared), column, discriminator, row);
	}

	appendRange(source: Column, start: number, end: number): void {
		const column = source as ColumnVariant;
		if (this.#kind === "dynamic") this.#addTypes(column, true);
		const indexes = column.types.map(() => -1);
		for (let row = start; row < end; row++) {
			const discriminator = column.discriminators[row]!;
			if (discriminator === NULL_DISCRIMINATOR) {
				this.appendDefault();
				continue;
			}
			let index = indexes[discriminator]!;
			if (index < 0) {
				index = this.indexOf(column.types[discriminator]!, column.shared.has(discriminator));
				indexes[discriminator] = index;
			}
			this.#appendVariant(index, column, discriminator, row);
		}
	}

	/** Makes places for the types of a column: for all of them, or if `some` for those with the most values. */
	#addTypes({ types, variants, shared }: ColumnVariant, some: boolean): void {
		const added = [...types.keys()].filter((index) => !shared.has(index) && !this.#own.has(types[index]!));
		if (added.length === 0) return;
		const room = this.#maxTypes - this.#own.size;
		if (added.length > room) {
			if (!some || room <= 0) return;
			added.sort((a, b) => variants[b]!.size - variants[a]!.size || (types[a]! < types[b]! ? 1 : -1));
		}
		for (const index of added.slice(0, room)) this.indexOf(types[index]!);
	}

	pop(count: number): void {
		for (let left = count; left > 0; left--) {
			const discriminator = this.#discriminators[--this.size]!;
			if (discriminator !== NULL_DISCRIMINATOR) this.#variants[discriminator]!.pop(1);
		}
	}

	finish(): ColumnVariant {
		const column = new ColumnVariant(
			[...this.#types],
			this.#variants.map((variant) => variant.finish()),
			this.#discriminators.slice(0, this.size),
			this.#offsets.slice(0, this.size),
			this.#kind,
			{ maxTypes: this.#maxTypes, shared: new Set(this.#shared.values()) },
		);
		this.size = 0;
		return column;
	}
}
