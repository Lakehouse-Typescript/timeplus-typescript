import {
	type Column,
	ColumnConst,
	ColumnLowCardinality,
	ColumnNullable,
	type ColumnTuple,
	ColumnVector,
	concatColumns,
} from "../columns/index.ts";
import { DbError } from "../common/errors.ts";
import { formatReadableQuantity, formatReadableSize } from "../common/readable.ts";
import type { Settings } from "../common/settings.ts";
import { type Argument, type FunctionContext, type FunctionDefinition, registerFunctions } from "../functions/function.ts";
import type { SizeLimits } from "../processors/descriptions.ts";
import { setBytes } from "../processors/hash-table/choose.ts";
import type { PlanStep } from "../processors/plan.ts";
import { ColumnSet, type FutureSet as PlanSet, type RowSet, type SetTarget } from "../processors/sets.ts";
import { type DataType, isTuple, removeLowCardinality, removeNullable, types } from "../types/index.ts";
import { castColumn } from "./cast.ts";
import { createKeySet, type KeySet } from "./key-set.ts";
import { TransferredRows } from "./transferred-rows.ts";

function setOptions(settings: Settings): SetOptions {
	return {
		limits: {
			maxRows: settings.number("max_rows_in_set"),
			maxBytes: settings.number("max_bytes_in_set"),
			overflow: settings.string("set_overflow_mode") === "break" ? "break" : "throw",
		},
		transformNull: settings.bool("transform_null_in"),
		mostElements: settings.number("use_index_for_in_with_subqueries_max_values"),
	};
}

/** Checks the size of a set and the like. Returns false if no more rows should be taken. */
export function checkSizeLimits(limits: SizeLimits, rows: number, bytes: number, what: string, code: "SET_SIZE_LIMIT_EXCEEDED"): boolean {
	const { maxRows, maxBytes } = limits;
	if (limits.overflow === "break") return !((maxRows && rows >= maxRows) || (maxBytes && bytes >= maxBytes));
	if (maxRows && rows > maxRows) {
		const [most, current] = [maxRows, rows].map(formatReadableQuantity);
		throw new DbError(code, `Limit for ${what} exceeded, max rows: ${most}, current rows: ${current}`);
	}
	if (maxBytes && bytes > maxBytes) {
		const [most, current] = [maxBytes, bytes].map(formatReadableSize);
		throw new DbError(code, `Limit for ${what} exceeded, max bytes: ${most}, current bytes: ${current}`);
	}
	return true;
}

/** The types that values of a set have, for the types on the left of `IN`. */
export function setElementTypes(list: readonly DataType[], transformNull: boolean): DataType[] {
	return list.map((type) => (transformNull ? removeLowCardinality(type) : removeNullable(removeLowCardinality(type))));
}

/** Takes nulls away: gives the columns below, and marks the rows where any of them is null. */
function splitNulls(columns: readonly Column[], rows: number): { columns: Column[]; nulls: Uint8Array | undefined } {
	let nulls: Uint8Array | undefined;
	const nested = columns.map((column) => {
		if (!(column instanceof ColumnNullable)) return column;
		if (!nulls) nulls = column.nulls.slice();
		else for (let row = 0; row < rows; row++) nulls[row]! |= column.nulls[row]!;
		return column.nested;
	});
	return { columns: nested, nulls };
}

interface SetOptions {
	readonly limits: SizeLimits;
	/** Nulls are values like others. */
	readonly transformNull: boolean;
	/** Beyond this many values they are not kept in columns; 0 means that all are. */
	readonly mostElements: number;
}

/** The right side of `IN`: a set of values, or of rows with several values. */
export class PreparedSet implements SetTarget, PlanSet, RowSet {
	readonly key: string;
	readonly types: readonly DataType[];
	readonly transformNull: boolean;
	ready = false;
	/** An expression of the query uses the set. */
	used = false;
	/** The rows come from a subquery while the query runs. Otherwise `IN` with a constant is a constant. */
	readonly future: boolean;
	readonly #limits: SizeLimits;
	readonly #mostElements: number;
	#isFull = false;
	#source: PlanStep | undefined;
	#transferred: TransferredRows | undefined;
	#keys: KeySet | undefined;
	#bytes: ((keys: number) => number) | undefined;
	#elements: Column[][] | undefined;

	constructor(key: string, sourceTypes: readonly DataType[], options: SetOptions, source?: PlanStep) {
		this.key = key;
		this.transformNull = options.transformNull;
		this.types = setElementTypes(sourceTypes, options.transformNull);
		this.future = source !== undefined;
		this.#limits = options.limits;
		this.#mostElements = options.mostElements;
		this.#source = source;
	}

	/** Values that were written in the query. */
	static ofValues(key: string, columns: readonly Column[], columnTypes: readonly DataType[], settings: Settings): PreparedSet {
		const set = new PreparedSet(key, columnTypes, setOptions(settings));
		set.keepElements();
		set.insert(columns, columns[0]!.size);
		set.finish();
		return set;
	}

	/** The rows of a subquery or a table. */
	static ofSubquery(key: string, source: PlanStep, settings: Settings): PreparedSet {
		const sourceTypes = source.header.map(({ type }) => type);
		return new PreparedSet(key, sourceTypes, setOptions(settings), source);
	}

	/** Asks for all rows, for other servers. Undefined if there is no subquery that has yet to run. */
	transfer(limits: SizeLimits): TransferredRows | undefined {
		if (this.#source) this.#transferred ??= new TransferredRows(this.#source.header, limits);
		return this.#transferred;
	}

	/** Asks for {@link elements}. Must be called before the first row comes. */
	keepElements(): void {
		this.#elements ??= [];
	}

	/** The different values as columns, one for each type, in the order in which they came; to look things up in an index. */
	get elements(): readonly Column[] | undefined {
		if (!this.#elements) return undefined;
		return this.types.map((type, i) => {
			const parts = this.#elements!.map((columns) => columns[i]!);
			return parts.length === 0 ? type.createColumn() : concatColumns(parts);
		});
	}

	get size(): number {
		return this.#keys?.size ?? 0;
	}

	/** The bytes that Proton takes for the keys. */
	get byteSize(): number {
		return this.#bytes?.(this.size) ?? 0;
	}

	get heldBytes(): number {
		return Math.max(this.#keys?.byteSize ?? 0, this.byteSize);
	}

	get target(): PreparedSet {
		return this;
	}

	/** The steps that fill the set, if nobody has asked for them before. */
	plan(): PlanStep | undefined {
		if (this.ready) return undefined;
		const source = this.#source;
		this.#source = undefined;
		return source;
	}

	/**
	 * Makes the set with its values in columns if that is worth it, so that an index can use it. Undefined if there are too many
	 * values or the settings are against it. `run` puts the rows of a plan into the set.
	 */
	async forIndex(settings: Settings, run: (step: PlanStep, target: PreparedSet) => Promise<void>): Promise<PreparedSet | undefined> {
		if (this.future && !settings.bool("use_index_for_in_with_subqueries")) return undefined;
		if (!this.ready) {
			if (this.#source?.streaming) {
				throw new DbError("NOT_IMPLEMENTED", "Building ordered set for subquery in streaming mode is not supported");
			}
			const source = this.plan();
			if (!source) return undefined;
			this.keepElements();
			await run(source, this);
		}
		return this.ready && this.#elements ? this : undefined;
	}

	insert(columns: readonly Column[], rows: number): boolean {
		if (!this.#isFull) this.#isFull = !this.#add(columns, rows);
		const wantsAll = this.#transferred?.add(columns, rows) ?? false;
		return !this.#isFull || wantsAll;
	}

	#add(input: readonly Column[], rows: number): boolean {
		let columns = input.map((column) => {
			const full = column.full();
			return full instanceof ColumnLowCardinality ? full.decode() : full;
		});
		let nulls: Uint8Array | undefined;
		if (!this.transformNull) ({ columns, nulls } = splitNulls(columns, rows));
		if (!this.#keys) {
			const types = this.transformNull ? this.types : this.types.map(removeNullable);
			this.#keys = createKeySet(columns, types);
			this.#bytes = setBytes(columns, types);
		}
		const added = this.#elements && new Uint8Array(rows);
		this.#keys.insert(columns, rows, nulls, added);
		if (added) {
			if (this.#mostElements && this.#keys.size > this.#mostElements) this.#elements = undefined;
			else {
				let count = 0;
				for (const flag of added) count += flag;
				if (count > 0) this.#elements!.push(columns.map((column) => column.filter(added, count)));
			}
		}
		return checkSizeLimits(this.#limits, this.size, this.byteSize, "IN-set", "SET_SIZE_LIMIT_EXCEEDED");
	}

	finish(): void {
		this.ready = true;
	}

	/** Columns must be of the types of the set, but may be nullable. */
	contains(input: readonly Column[], rows: number): Uint8Array {
		const found = new Uint8Array(rows);
		const { columns, nulls } = this.transformNull ? { columns: input, nulls: undefined } : splitNulls(input, rows);
		this.#keys?.find(columns, rows, found);
		if (nulls) for (let row = 0; row < rows; row++) if (nulls[row] !== 0) found[row] = 0;
		return found;
	}

	/** Tells for each row whether it is in the set. */
	has(args: readonly Argument[], rows: number, negative: boolean, context: FunctionContext): ColumnVector {
		if (args.length !== this.types.length) {
			throw new DbError(
				"NUMBER_OF_COLUMNS_DOESNT_MATCH",
				`Number of columns in section IN doesn't match. ${args.length} at left, ${this.types.length} at right.`,
			);
		}
		const columns = args.map((arg, i): Column => {
			const type = this.types[i]!;
			if (arg.type.equals(type)) return arg.column.full();
			const orNull = !this.transformNull && type.canBeNullable;
			return castColumn(arg.column.full(), arg.type, type, context, orNull ? "accurate_or_null" : "accurate").full();
		});
		const found = this.contains(columns, rows);
		if (negative) for (let row = 0; row < rows; row++) found[row]! ^= 1;
		return new ColumnVector("u8", found);
	}

	/** True if `NULL IN` the set. */
	hasNull(context: FunctionContext): boolean {
		const [type] = this.types;
		if (!this.transformNull || this.types.length !== 1 || type!.id !== "nullable") return false;
		return this.has([{ column: type!.columnOf([null]), type: type!, name: "" }], 1, false, context).data[0] === 1;
	}
}

/** All sets of a query, so that the same `IN` in several places has just one. */
export class PreparedSets {
	readonly #lists = new Map<string, PreparedSet[]>();
	readonly #others = new Map<string, PreparedSet>();

	/** The set of a list of values, for the types on the left of `IN`. */
	findList(key: string, wanted: readonly DataType[]): PreparedSet | undefined {
		return this.#lists.get(key)?.find((set) => set.types.length === wanted.length && set.types.every((type, i) => type.equals(wanted[i]!)));
	}

	addList(key: string, set: PreparedSet): void {
		const list = this.#lists.get(key);
		if (list) list.push(set);
		else this.#lists.set(key, [set]);
	}

	/** The set of a subquery or a table. */
	find(key: string): PreparedSet | undefined {
		return this.#others.get(key);
	}

	add(key: string, set: PreparedSet): void {
		this.#others.set(key, set);
	}

	/** Sets that expressions use and that a subquery has to fill. */
	get subqueries(): PreparedSet[] {
		return [...this.#others.values()].filter((set) => set.used && set.future);
	}
}

/** The set in the constant that stands on the right of `in`. */
export function setOf(column: Column | undefined): PreparedSet | undefined {
	const inner = column instanceof ColumnConst ? column.data : column;
	return inner instanceof ColumnSet ? (inner.set as PreparedSet) : undefined;
}

function defineIn(name: string, negative: boolean, skipsNulls: boolean): FunctionDefinition {
	return {
		name,
		anyCase: true,
		arity: 2,
		ownNulls: !skipsNulls,
		ownConstants: true,
		category: "Other",
		returnType: () => types.bool,
		dynamicResult: types.uint8,
		execute([left, right], _resultType, rows, context) {
			const set = setOf(right!.column);
			// A set of values that were written in the query is a constant as well.
			const isConstant = left!.column.isConst && set !== undefined && !set.future;
			if (isConstant && rows !== 1) {
				const one = this.execute([{ ...left!, column: (left!.column as ColumnConst).data }, right!], types.bool, 1, context);
				return new ColumnConst(one.full(), rows);
			}
			if (rows === 0) return types.bool.createColumn();
			if (!set) throw new DbError("ILLEGAL_COLUMN", `Second argument for function '${name}' must be set; found ${right!.column.kind}`);
			if (!set.ready) throw new DbError("LOGICAL_ERROR", `Not-ready Set is passed as the second argument for function '${name}'`);
			const { column, type } = left!;
			if (column.isConst && !isTuple(type)) {
				const one = set.has([{ ...left!, column: (column as ColumnConst).data }], 1, negative, context);
				return new ColumnConst(one, rows).full();
			}
			if (!isTuple(type) || set.types.length === 1 || set.types.length !== type.elements.length) {
				return set.has([left!], rows, negative, context);
			}
			const tuple = column.full() as ColumnTuple;
			const args = tuple.elements.map((element, i): Argument => ({ column: element, type: type.elements[i]!, name: `_${i}` }));
			return set.has(args, rows, negative, context);
		},
	};
}

/** Has the type of `in` but computes nothing, for expressions that are looked at without being run. */
function defineIgnoreSet(name: string, skipsNulls: boolean): FunctionDefinition {
	return {
		name: `${name}_ignore_set`,
		anyCase: true,
		arity: 2,
		ownNulls: !skipsNulls,
		ownConstants: true,
		foldable: false,
		category: "Other",
		returnType: () => types.bool,
		dynamicResult: types.uint8,
		execute: (_args, _resultType, rows) => new ColumnVector("u8", new Uint8Array(rows)),
	};
}

for (const scope of ["", "global_"]) {
	for (const [name, negative, skipsNulls] of [
		["in", false, true],
		["not_in", true, true],
		["null_in", false, false],
		["not_null_in", true, false],
	] as const) {
		registerFunctions(defineIn(scope + name, negative, skipsNulls), defineIgnoreSet(scope + name, skipsNulls));
	}
}

/** `in` and all of its relatives. */
export const inFunctions: ReadonlySet<string> = new Set(
	["in", "not_in", "null_in", "not_null_in"].flatMap((name) => [name, `global_${name}`]),
);
