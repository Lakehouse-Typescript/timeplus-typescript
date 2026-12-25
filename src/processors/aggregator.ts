import {
	type AggregateFunction,
	createGroups,
	findAggregateFamily,
	type GroupedStates,
	mergeSaved,
	saveStates,
	wrapState,
} from "../aggregates/aggregate-function.ts";
import { resultsOfStates } from "../aggregates/support.ts";
import { type AggregateStateValue, type Column, ColumnAggregateState, ColumnConst, ColumnLate, ColumnVector } from "../columns/index.ts";
import type { Header } from "../common/block.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import type { DataType } from "../types/index.ts";
import type { AggregationParams } from "./aggregation-params.ts";
import { Chunk } from "./chunk.ts";
import type { AggregateDescription } from "./descriptions.ts";
import { aggregationTable } from "./hash-table/choose.ts";
import { KeyColumns, type KeyTable, NO_GROUP } from "./hash-table/key-table.ts";
import { type Buckets, bucketsOf } from "./hash-table/split.ts";
import { addInLanes, usesLanes } from "./lanes.ts";
import { keepsValues, stateBytes } from "./memory.ts";
import { plainColumn } from "./plain-column.ts";

/** Where the columns with some names are. */
export function positionsOf(header: Header, names: readonly string[]): number[] {
	return names.map((name) => {
		const position = header.findIndex((column) => column.name === name);
		if (position < 0) throw new DbError("NOT_FOUND_COLUMN_IN_BLOCK", `Not found column ${name} in block`);
		return position;
	});
}

/** Makes results out of the columns with states. */
export function finalizeStates(columns: readonly Column[], functions: readonly (AggregateFunction | undefined)[], copies = true): Column[] {
	return columns.map((column, i) => {
		const call = functions[i];
		const full = column.full();
		if (!call || !(full instanceof ColumnAggregateState)) return column;
		const states = full.states.map(({ state }) => state);
		return resultsOfStates(call, states, copies);
	});
}

/** The number of a grouping set as a column. */
export function groupingSetColumn(set: number, rows: number): Column {
	return new ColumnVector("u64", new BigUint64Array(rows).fill(BigInt(set)));
}

/** The aggregate function of each column of a header; nothing for keys. */
export function functionsOf(header: Header, aggregates: readonly AggregateDescription[]): (AggregateFunction | undefined)[] {
	return header.map(({ name }) => aggregates.find((aggregate) => aggregate.name === name)?.function);
}

/** Keys for which Proton has an array of 256 groups. */
function isByte(type: DataType): boolean {
	const column = type.createColumn();
	return column instanceof ColumnVector && column.data.BYTES_PER_ELEMENT === 1;
}

/** The last combinator of the function is `_array`. */
function hasArrays({ function: call }: AggregateDescription): boolean {
	return call.name.endsWith("_array") && !findAggregateFamily(call.name);
}

export interface AggregatorOptions {
	/** States come that were grouped before, so tables take other hashes. This changes only the order of groups. */
	readonly regrouping?: boolean;
	/** The states stay in use after they were given away, so they have to be copied. */
	readonly keepsStates?: boolean;
	/** Counts the bytes of values that states keep, for {@link Aggregator.heldBytes}. */
	readonly countsBytes?: boolean;
}

/** Hands rows to the states of the function at `index`: to one group or to the group of each row. `picked` are the rows if not all. */
type TakeRows = (states: GroupedStates, groups: Uint32Array | number, index: number, picked: Uint32Array | undefined) => void;

/** Groups rows by keys and keeps the states of aggregate functions for each group. */
export class Aggregator {
	readonly params: AggregationParams;
	readonly #functions: readonly AggregateFunction[];
	readonly #keyPositions: readonly number[];
	readonly #argumentPositions: readonly (readonly number[])[];
	readonly #keyTypes;
	readonly #options: AggregatorOptions;
	/** The functions that take rows in {@link addInLanes}. */
	readonly #inLanes: readonly boolean[];
	#table: KeyTable | undefined;
	#keys = new KeyColumns();
	#states: GroupedStates[];
	/** States of all rows that belong to no group, as one group each. */
	#overflow: GroupedStates[] | undefined;
	/** The limit was reached, and rows with new keys have no group any more. */
	#closed = false;
	#started = false;
	/** The order of the groups when their table was split into 256; nothing if it was not. */
	#beforeSplit: Uint32Array | undefined;
	#groups = new Uint32Array(0);
	/** Bytes of the values that the states of each function keep. */
	readonly #valueBytes: Float64Array;

	/** `header` is that of the rows to add, or for {@link merge} that of the keys and states. */
	constructor(header: Header, params: AggregationParams, options: AggregatorOptions = {}) {
		this.params = params;
		this.#options = options;
		this.#functions = params.aggregates.map((aggregate) => aggregate.function);
		this.#keyPositions = positionsOf(header, params.keys);
		this.#keyTypes = this.#keyPositions.map((position) => header[position]!.type);
		this.#argumentPositions = params.aggregates.map(({ name, arguments: args }) => positionsOf(header, params.onlyMerge ? [name] : args));
		const hasSmallKey = this.#keyTypes.length === 1 && isByte(this.#keyTypes[0]!) && !params.aggregates.some(hasArrays);
		this.#inLanes = this.#functions.map((call) => hasSmallKey && usesLanes(call));
		this.#states = this.#functions.map(createGroups);
		this.#valueBytes = new Float64Array(this.#functions.length);
		this.#clear();
	}

	#clear(): void {
		this.#table = this.#keyTypes.length > 0 ? aggregationTable(this.#keyTypes, this.#options.regrouping) : undefined;
	}

	/** Number of groups. Without keys there is one from the start. */
	get size(): number {
		return this.#table ? this.#table.size : 1;
	}

	/** Nothing was added yet. */
	get empty(): boolean {
		return !this.#started;
	}

	get byteSize(): number {
		return this.#table?.byteSize ?? 0;
	}

	/** Bytes of the keys and states, approximately. */
	get heldBytes(): number {
		if (!this.#started) return 0;
		const { size } = this;
		return this.#functions.reduce(
			(sum, call, i) => sum + stateBytes(call, this.#states[i]!, size, this.#valueBytes[i]!),
			this.byteSize + this.#keys.byteSize,
		);
	}

	#countValues(args: readonly (readonly Column[])[]): void {
		for (const [i, call] of this.#functions.entries()) {
			if (keepsValues(call)) for (const column of args[i]!) this.#valueBytes[i]! += column.byteSize();
		}
	}

	/** Takes rows in. `delta` is -1 for rows to take out again. Returns false if no more rows are wanted. */
	add(columns: readonly Column[], rows: number, delta?: Int8Array): boolean {
		const args = this.#argumentPositions.map((positions) => positions.map((position) => plainColumn(columns[position]!)));
		if (this.#options.countsBytes) this.#countValues(args);
		const keys = this.#keyPositions.map((position) => columns[position]!);
		return this.#insert(keys, rows, (states, groups, i, picked) => {
			const list = picked ? args[i]!.map((column) => column.gather(picked)) : args[i]!;
			const signs = delta && picked ? Int8Array.from(picked, (row) => delta[row]!) : delta;
			const count = picked ? picked.length : rows;
			if (typeof groups === "number") states.addToOne(groups, list, 0, count, signs);
			else if (this.#inLanes[i] && !picked && !delta) addInLanes(this.#functions[i]!, states, groups, this.size, list, count);
			else states.add(groups, list, 0, count, signs);
		});
	}

	/** Tells whether a chunk without rows makes a group: Proton takes the one row of constant keys then, whatever the number of rows. */
	addsEmpty(columns: readonly Column[]): boolean {
		if (!this.params.constantKeys || this.params.emptyResultForEmptySet || this.#keyPositions.length === 0) return false;
		return this.#keyPositions.every((position) => columns[position]!.isConst);
	}

	/** Takes states in, which are in the columns that have the names of the results. */
	merge(columns: readonly Column[], rows: number): boolean {
		const keys = this.#keyPositions.map((position) => columns[position]!);
		const args = this.#argumentPositions.map(([position]) => columns[position!]!.full() as ColumnAggregateState);
		return this.#insert(keys, rows, (states, groups, i, picked) => {
			const list = args[i]!.states;
			const count = picked ? picked.length : rows;
			for (let j = 0; j < count; j++) {
				states.merge(typeof groups === "number" ? groups : groups[j]!, list[picked ? picked[j]! : j]!.state);
			}
		});
	}

	/** Takes states in that {@link save} wrote. `keys` are the columns with the keys only. */
	mergeSaved(keys: readonly Column[], rows: number, input: ByteReader): void {
		this.#insert(keys, rows, (states, groups, i) => {
			mergeSaved(this.#functions[i]!, states, input, typeof groups === "number" ? Uint32Array.of(groups) : groups, rows);
		});
	}

	/** Takes the one state of each function in that {@link saveOverflow} wrote. */
	mergeSavedOverflow(input: ByteReader): void {
		for (const [i, states] of this.#overflowStates().entries()) mergeSaved(this.#functions[i]!, states, input, new Uint32Array(1), 1);
	}

	/** Writes the states of some groups. */
	save(groups: Uint32Array, output: ByteWriter): void {
		for (const [i, states] of this.#states.entries()) saveStates(this.#functions[i]!, states, groups, output);
	}

	saveOverflow(output: ByteWriter): void {
		for (const [i, states] of this.#overflowStates().entries()) saveStates(this.#functions[i]!, states, new Uint32Array(1), output);
	}

	/** Adds a row of states to the row of all that belongs to no group. */
	mergeOverflow(columns: readonly Column[], rows: number): void {
		for (const [i, states] of this.#overflowStates().entries()) {
			const list = (columns[this.#argumentPositions[i]![0]!]!.full() as ColumnAggregateState).states;
			for (let row = 0; row < rows; row++) states.merge(0, list[row]!.state);
		}
	}

	#overflowStates(): GroupedStates[] {
		if (!this.#overflow) {
			this.#overflow = this.#functions.map(createGroups);
			for (const states of this.#overflow) states.ensure(1);
		}
		return this.#overflow;
	}

	/** Finds the groups of all rows by their keys and calls `take` for each function, with one group for all rows or with the group of each row. */
	#insert(columns: readonly Column[], rows: number, take: TakeRows): boolean {
		this.#started = true;
		if (this.params.overflowRow) this.#overflowStates();
		const table = this.#table;
		if (!table) {
			for (const [i, states] of this.#states.entries()) {
				states.ensure(1);
				if (rows > 0) take(states, 0, i, undefined);
			}
			return true;
		}
		const constant = columns.every(({ isConst }) => isConst);
		if (rows === 0 && (!constant || this.#closed)) return true;
		const keys = columns.map((column) => (column instanceof ColumnConst && constant ? column.data : column.full()));
		if (this.#groups.length < rows) this.#groups = new Uint32Array(rows);
		const groups = this.#groups;
		const count = constant ? 1 : rows;
		if (this.#closed) {
			table.find(keys, count, groups);
			this.#addKnown(constant, groups, rows, take);
			return true;
		}
		if (table.insert(keys, count, groups) > 0) this.#keys.append(keys, table.fresh.subarray(0, table.added));
		for (const [i, states] of this.#states.entries()) {
			states.ensure(table.size);
			take(states, constant ? groups[0]! : groups, i, undefined);
		}
		return this.#checkLimit(table.size);
	}

	/** Adds the rows that have a group, and all others to the overflow if there is one. */
	#addKnown(constant: boolean, groups: Uint32Array, rows: number, take: TakeRows): void {
		const known = new Uint32Array(rows);
		const unknown = new Uint32Array(rows);
		let some = 0;
		let others = 0;
		for (let row = 0; row < rows; row++) {
			if (groups[constant ? 0 : row] === NO_GROUP) unknown[others++] = row;
			else known[some++] = row;
		}
		if (some > 0) {
			const picked = known.subarray(0, some);
			const list = picked.map((row) => groups[constant ? 0 : row]!);
			for (const [i, states] of this.#states.entries()) take(states, list, i, picked);
		}
		if (others > 0 && this.#overflow) for (const [i, states] of this.#overflow.entries()) take(states, 0, i, unknown.subarray(0, others));
	}

	/** Returns false if no more rows should be read. */
	#checkLimit(size: number): boolean {
		const { maxRowsToGroupBy, overflowMode, counters } = this.params;
		if (maxRowsToGroupBy === 0 || size <= maxRowsToGroupBy) return true;
		if (overflowMode === "throw") {
			throw new DbError("TOO_MANY_ROWS", `Limit for rows to GROUP BY exceeded: has ${size} rows, maximum: ${maxRowsToGroupBy}`);
		}
		counters?.add(overflowMode === "break" ? "OverflowBreak" : "OverflowAny");
		if (overflowMode === "break") return false;
		this.#closed = true;
		return true;
	}

	/** All groups in the order in which Proton gives them. */
	order(): Uint32Array {
		return this.#table ? this.#table.order() : new Uint32Array(1);
	}

	/** From now on groups come in the order of 256 tables, as in Proton when there are many. Does nothing for keys that it never splits. */
	split(): void {
		if (this.#table?.splitGrowth) this.#beforeSplit ??= this.#table.order();
	}

	get isSplit(): boolean {
		return this.#beforeSplit !== undefined;
	}

	/** The groups after a {@link split}. */
	buckets(): Buckets {
		return bucketsOf(this.#table!, this.#beforeSplit!);
	}

	/** The keys of some groups. Those that `late` names may be a {@link ColumnLate}. */
	keys(groups: Uint32Array, late?: ReadonlySet<string>): Column[] {
		const known = this.#table ? (this.#keys.columns ?? this.#keyTypes.map((type) => type.createColumn())) : [];
		return known.map((column, i) =>
			column.kind === "string" && late?.has(this.params.keys[i]!) ? new ColumnLate(column, groups) : column.gather(groups),
		);
	}

	/** The keys and then the results or states of some groups. */
	columns(groups: Uint32Array, final: boolean, late?: ReadonlySet<string>): Column[] {
		return [...this.keys(groups, late), ...this.#states.map((states, i) => this.#values(states, i, groups, final))];
	}

	#values(states: GroupedStates, index: number, groups: Uint32Array, final: boolean): Column {
		if (final) return states.results(groups);
		const call = this.#functions[index]!;
		const copies = this.#options.keepsStates === true;
		const values = Array.from(groups, (group): AggregateStateValue => {
			const state = states.get(group);
			return wrapState(copies ? call.clone(state) : state);
		});
		return new ColumnAggregateState(values, () => wrapState(call.create()));
	}

	/** Some groups as a chunk. */
	chunk(groups: Uint32Array, final: boolean, late?: ReadonlySet<string>): Chunk {
		return new Chunk(this.columns(groups, final, late), groups.length);
	}

	/** All groups in chunks of up to `maxBlockSize` rows and one more. Keys that `late` names may be a {@link ColumnLate}. */
	*blocks(final: boolean, late?: ReadonlySet<string>): Generator<Chunk> {
		if (!this.#table) {
			// The number of rows is that of the columns, so without any there are none.
			if (this.#functions.length > 0) yield new Chunk(this.columns(new Uint32Array(1), final), 1);
			return;
		}
		const order = this.order();
		const step = Math.min(this.params.maxBlockSize, order.length) + 1;
		// null does not count in the first chunk
		let end = step + (final && this.#table.hasNull ? 1 : 0);
		for (let start = 0; start < order.length; start = end, end += step) {
			yield this.chunk(order.subarray(start, end), final, late);
		}
	}

	/** All groups as they were made. That saves looking for each of them all over the memory. */
	*blocksAsMade(final: boolean): Generator<Chunk> {
		const { size } = this;
		const known = this.#keys.columns ?? [];
		const step = Math.max(1, this.params.maxBlockSize);
		for (let start = 0; start < size; start += step) {
			const groups = Uint32Array.from({ length: Math.min(step, size - start) }, (_, i) => start + i);
			const keys = known.map((column) => column.slice(start, start + groups.length));
			yield new Chunk([...keys, ...this.#states.map((states, i) => this.#values(states, i, groups, final))], groups.length);
		}
	}

	/** All groups in one chunk. */
	block(final: boolean): Chunk {
		return this.chunk(this.order(), final);
	}

	/** One row with default keys for all rows that belong to no group; nothing if this is not asked for. */
	overflowBlock(final: boolean): Chunk | undefined {
		if (!this.#overflow) return undefined;
		const keys = this.#keyTypes.map((type) => type.defaults(1));
		const values = this.#overflow.map((states, i) => this.#values(states, i, new Uint32Array(1), final));
		return new Chunk([...keys, ...values], 1, { overflow: true });
	}

	/** Lets go of all groups, which are kept elsewhere now. What was decided for new ones stays: whether they count, and how they lie. */
	release(): void {
		this.#clear();
		this.#keys = new KeyColumns();
		this.#states = this.#functions.map(createGroups);
		this.#overflow = undefined;
		this.#valueBytes.fill(0);
		if (this.#beforeSplit) this.#beforeSplit = new Uint32Array(0);
	}

	/** Forgets all groups. */
	reset(): void {
		this.release();
		this.#closed = false;
		this.#started = false;
		this.#beforeSplit = undefined;
	}
}
