import { type Column, ColumnConst, ColumnNullable } from "../columns/index.ts";
import type { Block } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import { selectRows } from "../functions/core/select.ts";
import { castColumn } from "../interpreter/cast.ts";
import type { Engine, QueryContext } from "../interpreter/context.ts";
import type { KeyValueMatches } from "../processors/join/key-value-join.ts";
import { nameWithUuid, type TableId } from "../storage/table.ts";
import type { DataType } from "../types/index.ts";
import type { DictionaryConfig } from "./definition.ts";
import type { HierarchyTree } from "./hierarchy.ts";
import type { DictionarySource } from "./sources/source.ts";
import type { DictionaryStructure } from "./structure.ts";

/** What a dictionary is made with. */
export interface DictionaryArguments {
	/** Whose name the dictionary has. */
	readonly table: { readonly id: TableId };
	readonly config: DictionaryConfig;
	readonly source: DictionarySource;
	readonly engine: Engine;
	/** The version that this one takes the place of. */
	readonly previous?: Dictionary | undefined;
}

/** Where the values for some keys are. */
export interface Found {
	/** By key the row of the columns, or -1 for keys that are not there. */
	readonly places: Int32Array;
	/** An attribute by its place in the structure. */
	column(attribute: number): Column;
}

function countFound(places: Int32Array): number {
	let count = 0;
	for (let i = 0; i < places.length; i++) if (places[i]! >= 0) count++;
	return count;
}

/** 1 for keys that are not there. */
export function missingMask(places: Int32Array): Uint8Array {
	const mask = new Uint8Array(places.length);
	for (let i = 0; i < mask.length; i++) mask[i] = places[i]! < 0 ? 1 : 0;
	return mask;
}

/** 1 for keys that are there. */
function foundMask(places: Int32Array): Uint8Array {
	const mask = new Uint8Array(places.length);
	for (let i = 0; i < mask.length; i++) mask[i] = places[i]! < 0 ? 0 : 1;
	return mask;
}

export const defaultReader = "DictionarySource";

/** Rows that can be looked up by key. Each layout keeps them in another way. */
export abstract class Dictionary {
	readonly #table: DictionaryArguments["table"];
	readonly config: DictionaryConfig;
	readonly structure: DictionaryStructure;
	readonly source: DictionarySource;
	protected readonly engine: Engine;
	/** Name of the layout as `system.dictionaries` has it. */
	abstract readonly typeName: string;
	/** Keys that were asked for, and those that were there. */
	protected queryCount = 0;
	protected foundCount = 0;

	constructor({ table, config, source, engine }: DictionaryArguments) {
		this.#table = table;
		this.config = config;
		this.structure = config.structure;
		this.source = source;
		this.engine = engine;
	}

	/** Its name as messages have it. */
	get fullName(): string {
		return nameWithUuid(this.#table.id);
	}

	/** Reads the rows, if the layout keeps all of them. */
	abstract load(): void | Promise<void>;

	/** Throws if there has to be something and there is nothing. */
	protected checkRows(): void {
		if (!this.config.needsRows || this.elementCount > 0) return;
		const message = `${this.fullName}: dictionary source is empty and 'require_nonempty' property is set.`;
		throw new DbError("DICTIONARY_IS_EMPTY", message);
	}

	/** Called when it is not needed any more. */
	close(): void {}

	/** Looks up keys, whose columns have the types of the key; the point in the ranges comes behind them if there are any. Throws `NotReady` if the values have to be asked for. */
	abstract find(keys: readonly Column[], context: QueryContext): Found;

	/** All rows, in blocks with at least the columns that are asked for. */
	abstract read(
		names: readonly string[],
		maxBlockSize: number,
		context: QueryContext,
	): AsyncIterable<Block> | Iterable<Block> | Promise<AsyncIterable<Block>>;

	abstract get elementCount(): number;
	abstract get bytesAllocated(): number;

	get loadFactor(): number {
		return 0;
	}

	/** Why the source could not be asked the last time, if the dictionary does that while it is in use. */
	get lastError(): DbError | undefined {
		return undefined;
	}

	get hierarchicalIndexBytes(): number {
		return 0;
	}

	get queries(): number {
		return this.queryCount;
	}

	get foundRate(): number {
		return this.queryCount === 0 ? 0 : Math.min(1, this.foundCount / this.queryCount);
	}

	/** Part of the keys that were there without asking the source. */
	get hitRate(): number {
		return 1;
	}

	/** Loaded again after its lifetime. */
	get canBeUpdated(): boolean {
		return true;
	}

	/** Lookups have a value for the range behind the key. */
	get hasRange(): boolean {
		return false;
	}

	/** Can be joined by key. */
	get canBeJoined(): boolean {
		return !this.hasRange;
	}

	/** The operator that reads all rows. Proton has as many of these as there are threads, but only one of any other. */
	readonly readerName: string = defaultReader;

	/** Throws if the rows cannot be read. */
	checkRead(): void {}

	/** Throws if lookups are bound to fail, or `NotReady` until that is known. */
	checkJoin(_context: QueryContext): void {}

	/** Gives the columns of a lookup the types of the key. */
	convertKeys(columns: readonly Column[], types: readonly DataType[], context: QueryContext): Column[] {
		const wanted = this.structure.keyTypes;
		if (types.length !== wanted.length) {
			throw new DbError(
				"TYPE_MISMATCH",
				`Dictionary ${this.fullName} key lookup structure does not match, expected ${this.structure.keyDescription}`,
			);
		}
		return columns.map((column, i) => {
			const [from, to] = [types[i]!, wanted[i]!];
			return from.equals(to) ? column : castColumn(column, from, to, context, "accurate");
		});
	}

	/** Gives the point of a lookup in ranges the type of their ends. */
	convertRange(column: Column, type: DataType, context: QueryContext): Column {
		return castColumn(column, type, this.structure.range!.min.type, context, "accurate");
	}

	protected count(asked: number, found: number): void {
		this.queryCount += asked;
		this.foundCount += found;
	}

	/** Counts a lookup of keys, whatever was wanted of them. */
	protected countKeys({ places }: Found): void {
		this.count(places.length, countFound(places));
	}

	/** 1 for keys that are there. */
	hasKeys(keys: readonly Column[], context: QueryContext): Uint8Array {
		const found = this.find(keys, context);
		this.countKeys(found);
		return foundMask(found.places);
	}

	/** The values of an attribute for what was found, with nothing in particular where there is no key. */
	protected columnOf(name: string, found: Found): Column {
		return found.column(this.structure.indexOf(name));
	}

	/** Counts a lookup of some attributes. `isLazy` is true if the values for missing keys are worked out later. */
	protected countLookups(names: readonly string[], { places }: Found, _isLazy: boolean): void {
		this.count(names.length * places.length, names.length * countFound(places));
	}

	/** Values of attributes. Keys that are not there get those of `defaults`, or what the definition of the dictionary says. */
	values(names: readonly string[], keys: readonly Column[], defaults: readonly Column[] | undefined, context: QueryContext): Column[] {
		const found = this.find(keys, context);
		const { places } = found;
		const missing = missingMask(places);
		const isComplete = !missing.includes(1);
		this.countLookups(names, found, false);
		return names.map((name, i) => {
			const values = this.columnOf(name, found).gather(places);
			if (isComplete) return values;
			const { nullValue } = this.structure.attribute(name);
			if (!defaults && nullValue.isDefaultAt(0)) return values;
			return selectRows(missing, [values, defaults?.[i] ?? new ColumnConst(nullValue, places.length)], places.length);
		});
	}

	/** Values of attributes and a mask with 1 for keys that are not there, whose values are to be filled in by the caller. */
	valuesAndMissing(
		names: readonly string[],
		keys: readonly Column[],
		context: QueryContext,
	): { readonly values: Column[]; readonly missing: Uint8Array } {
		const found = this.find(keys, context);
		this.countLookups(names, found, true);
		const values = names.map((name) => this.columnOf(name, found).gather(found.places));
		return { values, missing: missingMask(found.places) };
	}

	/** Values of attributes for the right side of a join. */
	matches(names: readonly string[], keys: readonly Column[], context: QueryContext): KeyValueMatches {
		const found = this.find(keys, context);
		this.countKeys(found);
		this.countLookups(names, found, false);
		const columns = names.map((name) => this.columnOf(name, found).gather(found.places));
		return { columns, found: foundMask(found.places) };
	}

	/** Parents of keys, at least of the given ones. */
	protected treeAbove(_keys: Column, _context: QueryContext): HierarchyTree {
		throw this.cannot("getHierarchy");
	}

	/** The children of all keys. */
	protected treeBelow(_context: QueryContext): HierarchyTree {
		throw this.cannot("getHierarchicalIndex");
	}

	/** Throws unless there is an attribute with the parent of each key. */
	checkHierarchy(): void {
		if (this.hasHierarchy) return;
		throw new DbError("UNSUPPORTED_METHOD", `Dictionary ${this.fullName} does not support hierarchy`);
	}

	protected get hasHierarchy(): boolean {
		return this.structure.hierarchy !== undefined;
	}

	/** Each key with its parents, up to the root. */
	ancestors(keys: Column, context: QueryContext): Column {
		const { column, found } = this.treeAbove(keys, context).ancestors(keys);
		this.count(keys.size, found);
		return column;
	}

	/** 1 if the key is below the other one or the same. */
	isIn(keys: Column, parents: Column, context: QueryContext): Uint8Array {
		const { mask, found } = this.treeAbove(keys, context).isIn(keys, parents);
		this.count(keys.size, found);
		return mask;
	}

	/** Keys below others. `level` is how far below, or 0 for all of them. */
	descendants(keys: Column, level: number, context: QueryContext): Column {
		const { column, found } = this.treeBelow(context).descendants(keys, level);
		this.count(keys.size, found);
		return column;
	}

	/** The error for something that the layout does not have. */
	cannot(method: string): DbError {
		return new DbError("NOT_IMPLEMENTED", `Method ${method} is not supported for ${this.fullName} dictionary.`);
	}

	/** Number of nulls among the values that were found. */
	protected static nullsAmong(column: Column, places: Int32Array): number {
		if (!(column instanceof ColumnNullable)) return 0;
		let count = 0;
		for (let i = 0; i < places.length; i++) if (places[i]! >= 0 && column.nulls[places[i]!] !== 0) count++;
		return count;
	}
}
