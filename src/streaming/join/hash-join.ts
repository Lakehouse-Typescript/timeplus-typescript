import { type Column, ColumnLowCardinality, ColumnVector, ColumnWide, concatColumns } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import type { ByteReader, ByteWriter } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import { intHash64Words, updateWeakHash } from "../../common/hash/index.ts";
import type { SavingSteps } from "../../processors/checkpoint.ts";
import type { JoinDescription } from "../../processors/descriptions.ts";
import { joinMethod } from "../../processors/hash-table/choose.ts";
import { checkJoin, findColumn, positionOf } from "../../processors/join/join.ts";
import { adaptColumn, joinKeys } from "../../processors/join/keys.ts";
import { type DataType, isNullable, removeLowCardinality, removeNullable, types } from "../../types/index.ts";
import type { ColdRules, ColdSettings } from "../cold/cold-store.ts";
import { Buffers } from "../cold/expiry.ts";
import { StateFiles } from "../cold/state-files.ts";
import { RangeJoin, type RangePart, tickRange } from "./range-buckets.ts";
import { NO_ROW, type RowStore, Selection } from "./row-store.ts";
import { AllRows, ChangingRows, LatestRows, NearestRows } from "./row-tables.ts";
import type { Matches, SearchedRows, SideTable, TableShape } from "./side-table.ts";

/** What the rows of one side of a join mean. */
export interface SideSemantic {
	/** Name of the semantic of the stream, or of what comes closest to it for a subquery. */
	readonly storage: string;
	/** Rows can be taken back by later rows with a negative `_tp_delta`. */
	readonly changelog: boolean;
}

/** How far apart rows may be, with bounds in seconds. */
export interface SecondsRange {
	readonly type: string;
	readonly lower: number;
	readonly upper: number;
	readonly lowerInequality: string;
	readonly upperInequality: string;
	readonly maxBuckets: number;
}

export interface HashJoinOptions {
	/** Rows with the same key come in another order, and there is no limit for their bytes. */
	readonly hybrid: boolean;
	/** For {@link hybrid} joins: the rows of keys that are not used for a while leave the memory. */
	readonly cold?: ColdSettings | undefined;
	/** The right side is a table, all rows of which are there before the first one of the left side comes. */
	readonly withTable?: boolean;
	/** The result is a changelog, with a `_tp_delta` of its own. */
	readonly changelog: boolean;
	readonly left: SideSemantic;
	readonly right: SideSemantic;
	readonly range?: SecondsRange | undefined;
	/** How many rows with the same key are kept for `ASOF`. */
	readonly versions: number;
	/** The most bytes that the rows of both sides may take. */
	readonly maxBytes: number;
}

/** Rows of a result, with the columns of the output. */
export interface JoinedRows {
	readonly columns: readonly Column[];
	readonly rows: number;
}

/** What comes out of one chunk. */
export interface JoinResult {
	/** Rows that take back earlier ones. They come first. */
	readonly retracted?: JoinedRows | undefined;
	readonly joined: readonly JoinedRows[];
}

export const deltaColumn = "_tp_delta";
/** Columns that say when a row came, and not what it is. */
const reservedColumns = /_tp_(time|sn|append_time|index_time)$/;

const nothing: JoinResult = { joined: [] };

type Strictness = "all" | "multiple" | "latest" | "anti" | "asof" | "range";

function strictnessOf({ strictness }: JoinDescription, { range, right }: HashJoinOptions): Strictness {
	if (strictness === "asof" || strictness === "anti") return strictness;
	if (strictness === "any" || strictness === "latest" || strictness === "right_any") return "latest";
	if (!range) return right.changelog ? "multiple" : "all";
	if (right.changelog) throw new DbError("UNSUPPORTED", "Range join keyed stream or changelog stream is not supported");
	return "range";
}

/** Where a column of the result comes from when rows of one side are joined with those kept of the other. */
interface Source {
	readonly from: "own" | "other" | "key" | "delta";
	readonly position: number;
	readonly type: DataType;
	readonly target: DataType;
}

/** One side of a join: what comes in, and how the result is made of it. */
interface Side {
	readonly header: Header;
	readonly types: readonly DataType[];
	readonly isLeft: boolean;
	/** Positions of the keys that have to be equal. */
	readonly keys: readonly number[];
	/** Position of the key for `ASOF` and ranges, or -1. */
	readonly order: number;
	/** Position of `_tp_delta` if the rows are a changelog, or -1. */
	readonly delta: number;
	/** Rows of this side come up in the result without a partner. */
	readonly keepsAll: boolean;
	readonly shape: TableShape;
	/** Columns by which a row that is taken back is found. */
	readonly compared: readonly number[];
	readonly sources: readonly Source[];
	/** The rows that are kept, unless they are in buckets, or nothing is kept of this side. */
	readonly table: SideTable | undefined;
}

/** Throws if the keys of a streaming join do not fit together. */
export function checkStreamingKeys(left: Header, right: Header, join: JoinDescription, options: HashJoinOptions): void {
	const { leftKeys, rightKeys } = join.clauses[0]!;
	const strictness = strictnessOf(join, options);
	if (strictness === "asof" || strictness === "range") {
		if (join.kind !== "left" && join.kind !== "inner") {
			throw new DbError("NOT_IMPLEMENTED", "Wrong ASOF JOIN type. Only ASOF and LEFT ASOF joins are supported");
		}
		if (rightKeys.length <= 1) throw new DbError("SYNTAX_ERROR", "ASOF join needs at least one equal-join column");
		const { type } = findColumn(right, rightKeys.at(-1)!);
		if (isNullable(type)) throw new DbError("NOT_IMPLEMENTED", "ASOF join over right stream Nullable column is not implemented");
		const sample = type.createColumn();
		if (!(sample instanceof ColumnVector || (sample instanceof ColumnWide && type.id === "decimal128")) || /^(uuid|ipv)/.test(type.id)) {
			const family = sample instanceof ColumnLowCardinality ? "ColumnLowCardinality" : type.id;
			throw new DbError("BAD_TYPE_OF_FIELD", `ASOF join not supported for type: ${family}`);
		}
	}
	if (strictness === "range") {
		if (options.range!.type !== "interval") {
			const text =
				"Only time interval range join is supported in stream to stream join. Use `date_diff(...) or date_diff_within(...) function.";
			throw new DbError("NOT_IMPLEMENTED", text);
		}
		const leftType = findColumn(left, leftKeys.at(-1)!).type;
		const rightType = findColumn(right, rightKeys.at(-1)!).type;
		for (const { id } of [leftType, rightType]) {
			if (id === "datetime" || id === "datetime64") continue;
			const text = "The range column in stream to stream join only supports datetime64 or datetime column types";
			throw new DbError("NOT_IMPLEMENTED", text);
		}
		if (leftType.id !== rightType.id) {
			throw new DbError("NOT_IMPLEMENTED", "The columns in stream to stream range join have different column types");
		}
		if (scaleOf(leftType) !== scaleOf(rightType)) {
			throw new DbError("NOT_IMPLEMENTED", "The datetime64 columns in stream to stream range join have different scales");
		}
	}
	checkJoin(left, right, { ...join, strictness: "all" });
}

/** Digits after the point of a time. */
export function scaleOf(type: DataType): number {
	return (type as { scale?: number }).scale ?? 0;
}

/** Joins rows of two inputs as they come. Rows are kept to be joined with later ones of the other side. */
export class StreamingHashJoin {
	readonly join: JoinDescription;
	readonly options: HashJoinOptions;
	readonly output: Header;
	/** Both sides can cause results. Otherwise only rows of the left side do, and those of the right one are just kept. */
	readonly isBidirectional: boolean;
	readonly #strictness: Strictness;
	readonly #left: Side;
	readonly #right: Side;
	readonly #range: RangeJoin | undefined;
	/** For rows that are not in memory. */
	readonly files: StateFiles;
	readonly #cold: ColdRules | undefined;

	constructor(left: Header, right: Header, output: Header, join: JoinDescription, options: HashJoinOptions, files = new StateFiles()) {
		this.join = join;
		this.options = options;
		this.output = output;
		this.files = files;
		const { cold } = options;
		this.#cold = cold && { ...cold, now: () => Date.now(), makeTape: files.open, buffers: new Buffers(cold.options) };
		const strictness = strictnessOf(join, options);
		this.#strictness = strictness;
		const isEnrichment =
			(!options.left.changelog && options.right.changelog) ||
			strictness === "asof" ||
			strictness === "anti" ||
			(strictness === "latest" && join.kind !== "full") ||
			options.withTable;
		this.isBidirectional = !isEnrichment;
		this.#left = this.#side(left, right, true);
		this.#right = this.#side(right, left, false);
		if (strictness === "range") {
			const scale = scaleOf(left[this.#left.order]!.type);
			this.#range = new RangeJoin(tickRange(options.range!, scale), this.#left.shape, this.#right.shape);
		}
	}

	/** Rows are joined with those whose times are within a range. */
	get isRange(): boolean {
		return this.#range !== undefined;
	}

	/** Several versions of the rows of the right side are kept, for `ASOF`. */
	get keepsVersions(): boolean {
		return this.#strictness === "asof";
	}

	#side(header: Header, other: Header, isLeft: boolean): Side {
		const { join, options } = this;
		const strictness = this.#strictness;
		const { leftKeys, rightKeys } = join.clauses[0]!;
		const positions = (isLeft ? leftKeys : rightKeys).map((name) => positionOf(header, name));
		const isOrdered = strictness === "asof" || strictness === "range";
		const order = isOrdered ? positions.at(-1)! : -1;
		const keys = isOrdered ? positions.slice(0, -1) : positions;
		// The right side decides how keys are looked up, on both sides.
		const samples = rightKeys.slice(0, keys.length).map((name) => {
			const type = removeNullable(removeLowCardinality(findColumn(isLeft ? other : header, name).type));
			return { type, column: type.createColumn() };
		});
		const keyTypes = samples.map(({ type }) => type);
		const method = joinMethod(
			samples.map(({ column }) => column),
			keyTypes,
		);
		const shape: TableShape = { header, keys, keyTypes, method, order, cold: this.#cold };
		const semantic = isLeft ? options.left : options.right;
		const delta = this.#deltaOf(header, semantic);
		const compared = header.flatMap(({ name }, i) => (i === delta || reservedColumns.test(name) ? [] : [i]));
		const { kind } = join;
		return {
			header,
			types: header.map(({ type }) => type),
			isLeft,
			keys,
			order,
			delta,
			// A join that keeps all rows of the left side keeps none of the right one for itself.
			keepsAll: kind === "full" || (kind === "left" && isLeft),
			shape,
			compared,
			sources: this.#sourcesOf(header, other, isLeft, delta),
			table: strictness === "range" || (isLeft && !this.isBidirectional) ? undefined : this.#makeTable(shape, semantic),
		};
	}

	#deltaOf(header: Header, { changelog }: SideSemantic): number {
		if (!changelog || this.#strictness === "latest" || this.#strictness === "asof") return -1;
		let position = header.findIndex(({ name }) => name === deltaColumn);
		if (position < 0) position = header.findIndex(({ name }) => name.endsWith(`.${deltaColumn}`));
		if (position >= 0) return position;
		const text = "The changelog data stream requires '_tp_delta' column or 'primary key + version column' in the pipeline's input";
		throw new DbError("LOGICAL_ERROR", text);
	}

	#makeTable(shape: TableShape, { storage }: SideSemantic): SideTable {
		const { join, options } = this;
		switch (this.#strictness) {
			case "latest":
				return new LatestRows(shape, false);
			case "anti":
				return new LatestRows(shape, true);
			case "asof":
				return new NearestRows(shape, join.asofInequality, options.versions);
			case "multiple":
				return new ChangingRows(shape, storage === "changelog_kv");
			default:
				return options.hybrid ? new ChangingRows(shape, false) : new AllRows(shape);
		}
	}

	#sourcesOf(header: Header, other: Header, isLeft: boolean, delta: number): Source[] {
		const { addedColumns, rightKeysFromLeft, clauses } = this.join;
		const { leftKeys, rightKeys } = clauses[0]!;
		const isOrdered = this.#strictness === "asof" || this.#strictness === "range";
		const last = leftKeys.length - 1;
		const [left, right] = isLeft ? [header, other] : [other, header];
		const added = new Map(addedColumns.map(({ name, source }) => [name, source ?? name]));
		const keyNames = new Map(rightKeysFromLeft.map(({ name, leftName }) => [name, leftName]));
		const own = (name: string): Omit<Source, "target"> => {
			const position = positionOf(header, name);
			return { from: "own", position, type: header[position]!.type };
		};
		const others = (name: string): Omit<Source, "target"> => {
			const position = positionOf(other, name);
			return { from: "other", position, type: other[position]!.type };
		};
		const find = (name: string): Omit<Source, "target"> => {
			if (name === deltaColumn && this.options.changelog) return { from: "delta", position: delta, type: types.int8 };
			if (left.some((column) => column.name === name)) {
				if (isLeft) return own(name);
				const key = leftKeys.indexOf(name);
				if (key < 0 || (isOrdered && key === last)) return others(name);
				return { ...own(rightKeys[key]!), from: "key" };
			}
			const source = added.get(name);
			if (source !== undefined) return isLeft ? others(source) : own(source);
			const leftName = keyNames.get(name);
			if (leftName === undefined) positionOf(right, name);
			if (!isLeft) return own(name);
			if (isOrdered && name === rightKeys[last]) return others(name);
			return { ...own(leftName!), from: "key" };
		};
		return this.output.map(({ name, type }) => ({ ...find(name), target: type }));
	}

	/** Takes rows of the right side that only wait for those of the left one. */
	insertRight(columns: readonly Column[], rows: number): void {
		const side = this.#right;
		if (this.#range) {
			this.#range.fill(
				columns.map((column) => column.full()),
				rows,
			);
			this.#checkSize();
		} else if (!this.#takesBack(side, columns)) this.#insert(side, columns, rows);
		else if (side.table instanceof ChangingRows) this.#erase(side, columns, rows);
		this.#spill();
	}

	/** Moves rows out of memory if there are those of too many keys. To be called when the rows that were found are not needed any more. */
	#spill(): void {
		if (!this.#cold) return;
		if (this.#range) this.#range.spill();
		else for (const { table } of [this.#left, this.#right]) table?.spill();
	}

	/** Joins rows of the left side with those that the right side has now. */
	joinLeft(columns: readonly Column[], rows: number): JoinResult {
		const result = this.#joinLeft(columns, rows);
		this.#spill();
		return result;
	}

	#joinLeft(columns: readonly Column[], rows: number): JoinResult {
		if (this.#range) {
			const full = columns.map((column) => column.full());
			const joined = this.#showPart(this.#left, this.#range.search(full, rows, this.#left.keepsAll));
			return { joined: joined ? [joined] : [] };
		}
		return { joined: this.#joinWith(this.#left, columns, rows, this.#left.keepsAll) };
	}

	/** Keeps rows of a side, and joins them with those that the other side has now. Only for joins that are {@link isBidirectional}. */
	take(isLeft: boolean, columns: readonly Column[], rows: number): JoinResult {
		const result = this.#take(isLeft ? this.#left : this.#right, columns, rows);
		this.#spill();
		return result;
	}

	#take(side: Side, columns: readonly Column[], rows: number): JoinResult {
		if (this.#range) return { joined: this.#joinRange(side, columns, rows) };
		if (this.#takesBack(side, columns)) {
			this.#erase(side, columns, rows);
			if (!this.options.changelog) return nothing;
			return { retracted: this.#joinWith(side, columns, rows, side.keepsAll)[0], joined: [] };
		}
		const other = this.#otherOf(side);
		let retracted: JoinedRows | undefined;
		if (this.options.changelog && other.keepsAll) {
			// The other side has shown rows without a partner that have one now.
			const fresh = new Uint8Array(rows);
			this.#insert(side, columns, rows, fresh);
			retracted = this.#takeBackUnmatched(side, columns, fresh);
		} else this.#insert(side, columns, rows);
		return { retracted, joined: this.#joinWith(side, columns, rows, side.keepsAll) };
	}

	#otherOf(side: Side): Side {
		return side.isLeft ? this.#right : this.#left;
	}

	/** All rows of a chunk are taken back if the first one is. */
	#takesBack({ delta }: Side, columns: readonly Column[]): boolean {
		return delta >= 0 && ((columns[delta]!.full() as ColumnVector).data[0] as number) < 0;
	}

	#insert({ table }: Side, columns: readonly Column[], rows: number, fresh?: Uint8Array): void {
		const full = columns.map((column) => column.full());
		table!.add(full, rows, fresh);
		this.#checkSize();
	}

	#checkSize(): void {
		if (this.options.hybrid) return;
		const [left, right] = this.byteSizes;
		const { maxBytes } = this.options;
		if (left + right < maxBytes) return;
		throw new DbError(
			"SET_SIZE_LIMIT_EXCEEDED",
			`Streaming join's memory reaches max size: ${maxBytes}, current total: ${left + right}, left total: ${left}, right total: ${right}`,
		);
	}

	get byteSizes(): [left: number, right: number] {
		return this.#range?.byteSizes ?? [this.#left.table?.byteSize ?? 0, this.#right.table?.byteSize ?? 0];
	}

	#erase(side: Side, columns: readonly Column[], rows: number): void {
		const { table } = side;
		if (!(table instanceof ChangingRows)) {
			throw new DbError("LOGICAL_ERROR", "Internal error. Expecting hash value to point to multiple values");
		}
		const full = columns.map((column) => column.full());
		table.erase(full, this.#searched(side, full, rows), side.compared);
	}

	#searched({ keys, order }: Side, columns: readonly Column[], rows: number): SearchedRows {
		const { columns: plain, nulls } = joinKeys(keys.map((position) => columns[position]!));
		return { rows, keys: plain, nulls, order: order < 0 ? undefined : columns[order]!.full() };
	}

	#joinWith(side: Side, columns: readonly Column[], rows: number, keepsAll: boolean): JoinedRows[] {
		const table = this.#otherOf(side).table!;
		const matches = table.match(this.#searched(side, columns, rows), keepsAll);
		if (matches.count === 0) return [];
		return [this.#show(side, columns, matches, [table.store], this.#strictness !== "anti")];
	}

	/** Puts the columns of the result together. `masksKeys` is false if keys of the other side are shown for rows without a partner too. */
	#show(side: Side, columns: readonly Column[], matches: Matches, stores: readonly RowStore[], masksKeys: boolean): JoinedRows {
		const { own, other, from, count } = matches;
		const selection = new Selection(this.#otherOf(side).types, stores, other, from);
		const isWhole = masksKeys && !other.includes(NO_ROW);
		let matched: Int32Array | undefined;
		if (masksKeys && !isWhole) matched = other.map((row, i) => (row === NO_ROW ? NO_ROW : own ? own[i]! : i));
		const result = side.sources.map(({ from: source, position, type, target }) => {
			if (source === "other") return adaptColumn(selection.column(position), type, target);
			const column = columns[position]!;
			if (source === "key") {
				const plain = adaptColumn(column.full(), type, target);
				if (matched) return plain.gather(matched);
				return own ? plain.gather(own) : plain;
			}
			const taken = own ? column.full().gather(own) : column;
			return source === "delta" ? taken : adaptColumn(taken, type, target);
		});
		return { columns: result, rows: count };
	}

	/** Takes back what was shown of the other side as long as it had no partner with these keys, which are new. */
	#takeBackUnmatched(side: Side, columns: readonly Column[], fresh: Uint8Array): JoinedRows | undefined {
		const rows = Int32Array.from({ length: fresh.length }, (_, row) => row).filter((row) => fresh[row] === 1);
		if (rows.length === 0) return undefined;
		const keys = columns.map((column) => column.full().gather(rows));
		const table = this.#otherOf(side).table!;
		const { own, other, count } = table.match(this.#searched(side, keys, rows.length), false);
		if (count === 0) return undefined;
		const selection = new Selection(table.store.types, [table.store], other);
		const result = side.sources.map(({ from, position, type, target }) => {
			if (from === "other") return adaptColumn(selection.column(position), type, target);
			if (from === "delta") return ColumnVector.of("i8", new Int8Array(count).fill(-1));
			if (from === "own") return target.fillers(count).full();
			const key = adaptColumn(keys[position]!, type, target);
			return own ? key.gather(own) : key;
		});
		return { columns: result, rows: count };
	}

	#joinRange(side: Side, columns: readonly Column[], rows: number): JoinedRows[] {
		const full = columns.map((column) => column.full());
		const result: JoinedRows[] = [];
		for (const part of this.#range!.take(side.isLeft, full, rows, side.keepsAll, () => this.#checkSize())) {
			const shown = this.#showPart(side, part);
			if (shown && shown.rows > 0) result.push(shown);
		}
		return result;
	}

	#showPart(side: Side, { columns, rows, matches, stores }: RangePart): JoinedRows | undefined {
		if (matches) return matches.count > 0 ? this.#show(side, columns, matches, stores, true) : undefined;
		if (!side.keepsAll) return undefined;
		const other = new Int32Array(rows).fill(NO_ROW);
		return this.#show(side, columns, { own: undefined, other, count: rows }, [], false);
	}

	/** Everything that a saved state must agree with, by name in messages. */
	get #facts(): readonly (readonly [name: string, value: string])[] {
		const { join, options } = this;
		const { clauses, kind, asofInequality } = join;
		const describe = (header: Header, { storage }: SideSemantic): string => {
			const columns = header.map(({ name, type }) => `${name} ${type.name}`).join(", ");
			return `header=${columns}, semantic=${storage}, keep_versions=${options.versions}`;
		};
		const { leftKeys, rightKeys } = clauses[0]!;
		const { header: leftHeader, shape } = this.#left;
		return [
			["The ON clauses of join", `Left keys: [${leftKeys.join(", ")}] Right keys: [${rightKeys.join(", ")}]`],
			["The description of left join stream", describe(leftHeader, options.left)],
			["The description of right join stream", describe(this.#right.header, options.right)],
			["The kind of join", kind.toUpperCase()],
			["The strictness of join", this.#strictness.toUpperCase()],
			["The hash method type of join", shape.method],
			["The asof inequality of join", asofInequality],
			["The order of rows", options.hybrid ? "hybrid" : "memory"],
		];
	}

	*save(output: ByteWriter): SavingSteps {
		const facts = this.#facts;
		output.varUInt(facts.length);
		for (const [name, value] of facts) {
			output.string(name);
			output.string(value);
		}
		if (this.#range) yield* this.#range.save(output);
		for (const { table } of [this.#left, this.#right]) if (table) yield* table.save(output);
	}

	/** `version` is that of the operator, which was 1 before rows could leave the memory. */
	load(input: ByteReader, version: number): void {
		const facts = new Map(this.#facts);
		for (let count = input.varUInt(); count > 0; count--) {
			const [name, saved] = [input.string(), input.string()];
			const current = facts.get(name);
			if (saved === current) continue;
			const text = `Failed to recover hash join checkpoint. ${name} are not the same, checkpointed=${saved}, current=${current}`;
			throw new DbError("RECOVER_CHECKPOINT_FAILED", text);
		}
		this.#range?.load(input, version);
		for (const { table } of [this.#left, this.#right]) table?.load(input, version);
	}

	close(): void {
		this.#range?.close();
		for (const { table } of [this.#left, this.#right]) table?.close();
		this.files.close();
	}
}

/** Several joins side by side, each for a part of the keys. The rows of a chunk come out in the order of the joins. */
export class ConcurrentHashJoin {
	readonly joins: readonly StreamingHashJoin[];
	readonly files = new StateFiles();
	readonly #keys: readonly [left: readonly number[], right: readonly number[]];
	readonly #types: readonly [left: Header, right: Header];

	/** `lanes` is rounded up to a power of two. */
	constructor(lanes: number, left: Header, right: Header, output: Header, join: JoinDescription, options: HashJoinOptions) {
		const count = 2 ** Math.ceil(Math.log2(Math.min(lanes, 256)));
		this.joins = Array.from({ length: count }, () => new StreamingHashJoin(left, right, output, join, options, this.files));
		const { leftKeys, rightKeys } = join.clauses[0]!;
		const end = this.joins[0]!.isRange || join.strictness === "asof" ? -1 : undefined;
		this.#keys = [
			leftKeys.slice(0, end).map((name) => positionOf(left, name)),
			rightKeys.slice(0, end).map((name) => positionOf(right, name)),
		];
		this.#types = [left, right];
	}

	get isBidirectional(): boolean {
		return this.joins[0]!.isBidirectional;
	}

	get isRange(): boolean {
		return this.joins[0]!.isRange;
	}

	get keepsVersions(): boolean {
		return this.joins[0]!.keepsVersions;
	}

	#split(
		isLeft: boolean,
		columns: readonly Column[],
		rows: number,
	): { join: StreamingHashJoin; columns: readonly Column[]; rows: number }[] {
		const side = isLeft ? 0 : 1;
		const hash = new Uint32Array(rows).fill(0xffffffff);
		for (const key of this.#keys[side]) {
			const column = columns[key]!.full();
			const plain = column instanceof ColumnLowCardinality ? column.decode() : column;
			updateWeakHash(plain, hash, removeLowCardinality(this.#types[side][key]!.type));
		}
		const mask = this.joins.length - 1;
		const lists = this.joins.map((): number[] => []);
		for (let row = 0; row < rows; row++) lists[intHash64Words(hash[row]!, 0) & mask]!.push(row);
		return lists.flatMap((list, i) => {
			const join = this.joins[i]!;
			if (list.length === 0) return [];
			if (list.length === rows) return { join, columns, rows };
			const numbers = Int32Array.from(list);
			return { join, columns: columns.map((column) => column.full().gather(numbers)), rows: list.length };
		});
	}

	insertRight(columns: readonly Column[], rows: number): void {
		for (const part of this.#split(false, columns, rows)) part.join.insertRight(part.columns, part.rows);
	}

	joinLeft(columns: readonly Column[], rows: number): JoinResult {
		return concatResults(this.#split(true, columns, rows).map((part) => part.join.joinLeft(part.columns, part.rows)));
	}

	take(isLeft: boolean, columns: readonly Column[], rows: number): JoinResult {
		const results = this.#split(isLeft, columns, rows).map((part) => part.join.take(isLeft, part.columns, part.rows));
		return this.isRange ? { joined: results.flatMap(({ joined }) => joined) } : concatResults(results);
	}

	*save(output: ByteWriter): SavingSteps {
		output.varUInt(this.joins.length);
		for (const join of this.joins) yield* join.save(output);
	}

	load(input: ByteReader, version: number): void {
		const saved = input.varUInt();
		if (saved !== this.joins.length) {
			throw new DbError(
				"RECOVER_CHECKPOINT_FAILED",
				"Failed to recover concurrent hash join checkpoint. The concurrent number of hash join are not the same, " +
					`checkpointed=${saved}, current=${this.joins.length}`,
			);
		}
		for (const join of this.joins) join.load(input, version);
	}

	close(): void {
		for (const join of this.joins) join.close();
	}
}

function concatResults(results: readonly JoinResult[]): JoinResult {
	const joined = concatRows(results.flatMap((result) => result.joined));
	return { retracted: concatRows(results.flatMap(({ retracted }) => retracted ?? [])), joined: joined ? [joined] : [] };
}

function concatRows(parts: readonly JoinedRows[]): JoinedRows | undefined {
	if (parts.length <= 1) return parts[0];
	const columns = parts[0]!.columns.map((_, i) => concatColumns(parts.map((part) => part.columns[i]!.full())));
	return { columns, rows: parts.reduce((sum, { rows }) => sum + rows, 0) };
}
