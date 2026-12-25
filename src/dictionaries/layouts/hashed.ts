import { type Column, ColumnNullable } from "../../columns/index.ts";
import type { Block } from "../../common/block.ts";
import { removeNullable } from "../../types/index.ts";
import type { DictionaryArguments, Found } from "../dictionary.ts";
import { type KeyIndex, type KeyTable, makeKeyIndex } from "../key-index.ts";
import { ArenaSize, addStrings, sumOf } from "../memory.ts";
import { SparseKeys } from "../sparse-keys.ts";
import { checkKind, layoutError, readShards, refuseRange } from "./checks.ts";
import { registerLayouts } from "./registry.ts";
import { type LoadedBlock, RowsDictionary } from "./rows.ts";

/** Bytes of what Proton has for each attribute besides its values, and for each of its tables. */
const ATTRIBUTE_BYTES = 104;
const TABLE_BYTES = 192;
const SPARSE_TABLE_BYTES = { simple: 88, complex: 96 };

/** Types whose values lie in tables without gaps in a sparse dictionary. */
const packedTypes = new Set(
	["int8", "int16", "int32", "int64", "uint8", "uint16", "uint32", "uint64", "float32", "float64", "bool"].concat(
		"date",
		"date32",
		"datetime",
	),
);

/** Where the keys of an attribute lie: those with values in one table for each shard, and those with nulls in others. */
interface AttributeTables {
	readonly values: KeyTable;
	readonly nulls: KeyTable | undefined;
	/** Bytes of the tables with values. */
	readonly bytes: number;
	order(): Uint32Array;
}

/** A hash table for each attribute. */
class HashedDictionary extends RowsDictionary {
	readonly #index: KeyIndex;
	readonly #isSparse: boolean;
	readonly #shards: number;
	readonly #maxLoad: number;
	readonly #tables: (AttributeTables | undefined)[] = [];
	/** With no attributes each row counts, even if its key was there before. */
	#rowCount = 0;

	constructor(args: DictionaryArguments, isSparse: boolean) {
		super(args);
		this.#isSparse = isSparse;
		this.#shards = readShards(args);
		this.#maxLoad = Math.fround(args.config.layoutOptions.float("max_load_factor", 0.5));
		if (this.#maxLoad < 0.5 || this.#maxLoad > Math.fround(0.99)) {
			const message = `max_load_factor parameter should be within [0.5, 0.99], got ${this.#maxLoad}`;
			throw layoutError("BAD_ARGUMENTS", args, message);
		}
		this.#index = this.#newIndex();
	}

	#newIndex(): KeyIndex {
		return makeKeyIndex(this.isSimple, { maxLoad: this.#maxLoad }, this.#shards);
	}

	get typeName(): string {
		return `${this.isSimple ? "" : "ComplexKey"}${this.#isSparse ? "Sparse" : ""}Hashed`;
	}

	get elementCount(): number {
		return this.columns.length === 0 ? this.#rowCount : this.#index.size;
	}

	protected addKeys(keys: readonly Column[], { rows }: Block): Int32Array {
		this.#rowCount += rows;
		this.#index.reserve(this.#index.size + rows);
		return this.#index.add(keys, rows);
	}

	find(keys: readonly Column[]): Found {
		return this.foundRows(this.#index.find(keys, keys[0]!.size));
	}

	/** Nulls that were found do not count, unless the values for missing keys are worked out later. */
	protected override countLookups(names: readonly string[], found: Found, isLazy: boolean): void {
		super.countLookups(names, found, isLazy);
		if (isLazy) return;
		for (const name of names) this.count(0, -HashedDictionary.nullsAmong(this.columnOf(name, found), found.places));
	}

	protected order(): Uint32Array {
		return this.#tablesOf(0).order();
	}

	protected override hierarchyOrder(): Uint32Array {
		return this.#tablesOf(this.structure.indexOf(this.structure.hierarchy!.name)).order();
	}

	/** The tables of an attribute, or of the keys if there are no attributes. */
	#tablesOf(attribute: number): AttributeTables {
		this.#tables[attribute] ??= this.#makeTables(attribute);
		return this.#tables[attribute];
	}

	#makeTables(attribute: number): AttributeTables {
		const definition = this.structure.attributes[attribute];
		if (!definition) {
			const cellBytes = this.isSimple ? 8 : this.#isSparse ? 16 : 24;
			const bytes = this.#index.capacity * cellBytes + this.#shards * TABLE_BYTES;
			return { values: this.#index, nulls: undefined, bytes, order: () => this.#index.order() };
		}
		const valueSize = this.valueSizes[attribute]!;
		const keySize = this.isSimple ? 8 : 16;
		const column = this.columns[attribute]!;
		const nullMask = column instanceof ColumnNullable ? column.nulls : undefined;
		const isPacked = !this.#isSparse || (this.isSimple && packedTypes.has(removeNullable(definition.type).id));
		const tableBytes = isPacked ? TABLE_BYTES : SPARSE_TABLE_BYTES[this.isSimple ? "simple" : "complex"];
		if (isPacked && !nullMask) {
			return {
				values: this.#index,
				nulls: undefined,
				bytes: this.#index.capacity * this.#cellBytes(valueSize) + this.#shards * tableBytes,
				order: () => this.#index.order(),
			};
		}
		const values = isPacked ? this.#newIndex() : new SparseKeys(this.isSimple, this.#maxLoad, this.#shards);
		const nulls = nullMask && makeKeyIndex(this.isSimple, "fast", this.#shards);
		this.#replay(nullMask ?? new Uint8Array(column.size), (block, keys, hasNulls) => {
			if (!hasNulls) values.reserve(values.size + block.rows);
			(hasNulls ? nulls : values)?.add(keys, keys[0]!.size);
		});
		return {
			values,
			nulls,
			bytes:
				(isPacked ? values.capacity * this.#cellBytes(valueSize) : values.size * (keySize + Math.max(8, valueSize))) +
				this.#shards * tableBytes,
			order: () => (nulls ? joinOrders(values, nulls, nullMask!) : values.order()),
		};
	}

	/** Bytes of a cell with a value of an attribute. */
	#cellBytes(valueSize: number): number {
		if (this.#isSparse) return (this.isSimple ? 8 : 16) + valueSize;
		return Math.max(8, valueSize) + (this.isSimple ? 8 : 24);
	}

	/** Goes through the rows as they were loaded, for each block first those with values and then those with nulls. */
	#replay(nulls: Uint8Array, visit: (block: LoadedBlock, keys: readonly Column[], hasNulls: boolean) => void): void {
		let start = 0;
		for (const block of this.blocks) {
			const end = start + block.added;
			const keys = this.keys.map((key) => key.slice(start, end));
			const isNull = nulls.subarray(start, end);
			const count = isNull.reduce((sum, one) => sum + (one ? 1 : 0), 0);
			const isValue = isNull.map((one) => (one ? 0 : 1));
			for (const [mask, size, hasNulls] of [
				[isValue, block.added - count, false],
				[isNull, count, true],
			] as const) {
				visit(
					block,
					keys.map((key) => key.filter(mask, size)),
					hasNulls,
				);
			}
			start = end;
		}
	}

	override get loadFactor(): number {
		const last = this.#tablesOf(Math.max(0, this.columns.length - 1));
		return this.elementCount / last.values.capacity;
	}

	get bytesAllocated(): number {
		const count = this.columns.length;
		let bytes = count * ATTRIBUTE_BYTES;
		for (let i = 0; i < Math.max(1, count); i++) {
			const { bytes: tableBytes, nulls } = this.#tablesOf(i);
			bytes += tableBytes + (nulls ? nulls.capacity * (this.isSimple ? 8 : 16) : 0);
		}
		return bytes + this.extraBytes + this.#stringBytes();
	}

	/** Bytes of the strings, among them the keys that are not numbers. Each attribute has the keys once more. */
	#stringBytes(): number {
		const arenas = Array.from({ length: this.#shards }, () => new ArenaSize());
		const tables = this.#index.tablesOfKeys();
		const keys = this.writtenKeys();
		const columns = this.columns.length === 0 ? [[keys]] : this.columns.map((column) => [keys, column]);
		let start = 0;
		for (const { added } of this.blocks) {
			for (const ofAttribute of columns) addStrings(arenas, tables, ofAttribute, start, start + added);
			start += added;
		}
		return sumOf(arenas);
	}
}

/** Numbers of the keys with values, then those with nulls. */
function joinOrders(values: KeyTable, missing: KeyTable, nulls: Uint8Array): Uint32Array {
	const withValue: number[] = [];
	const withNull: number[] = [];
	for (let row = 0; row < nulls.length; row++) (nulls[row] ? withNull : withValue).push(row);
	const order = new Uint32Array(nulls.length);
	let at = 0;
	for (const number of values.order()) order[at++] = withValue[number]!;
	for (const number of missing.order()) order[at++] = withNull[number]!;
	return order;
}

for (const [name, isSparse] of [
	["hashed", false],
	["sparse_hashed", true],
] as const) {
	registerLayouts(name, (args) => {
		checkKind(args, "hashed");
		refuseRange(args);
		return new HashedDictionary(args, isSparse);
	});
}
