import type { Column, ColumnBuilder, Value } from "../columns/index.ts";
import { bytesToString, stringToBytes } from "../common/bstr.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import type { DataType } from "../types/index.ts";
import type { AggregateFunction } from "./aggregate-function.ts";
import { arenaColumns, arenaRows } from "./arena-values.ts";
import { BoundAggregate, nestedGroups, type RowStep } from "./support.ts";
import { type RowKey, type RowSets, rowSets } from "./value-tables.ts";

/** Hands rows on to a function in one go, as Proton does for the values of a set, and returns the state with them. */
function withRows<S>(nested: AggregateFunction<S>, state: S, columns: readonly Column[], delta?: Int8Array): S {
	if (nested.isUserDefined) return state;
	const groups = nestedGroups(nested);
	groups.ensure(1);
	groups.merge(0, state);
	groups.addToOne(0, columns, 0, columns[0]!.size, delta);
	return groups.get(0);
}

/** `_distinct`: collects different rows, and the function gets them only for the result. */
export class DistinctFunction<S> extends BoundAggregate<unknown> {
	readonly resultType: DataType;
	readonly nested: AggregateFunction<S>;
	readonly #sets: RowSets;

	constructor(nested: AggregateFunction<S>, argumentTypes: readonly DataType[], parameters: readonly Value[]) {
		super(`${nested.name}_distinct`, argumentTypes, parameters);
		this.nested = nested;
		this.resultType = nested.resultType;
		this.#sets = rowSets(argumentTypes);
	}

	create(): unknown {
		return this.#sets.create();
	}

	bind(args: readonly Column[]): RowStep<unknown> {
		return this.#sets.bind(args);
	}

	merge(state: unknown, other: unknown): void {
		this.#sets.addAll(state, other);
	}

	result(state: unknown, output: ColumnBuilder): void {
		this.nested.result(withRows(this.nested, this.nested.create(), this.#sets.columns(state)), output);
	}

	serialize(state: unknown, output: ByteWriter): void {
		this.#sets.write(state, output);
	}

	deserialize(input: ByteReader): unknown {
		return this.#sets.read(input);
	}

	override clone(state: unknown): unknown {
		return this.#sets.clone(state);
	}
}

/** State of the variants for streams. Results are asked for many times there, and only new rows go to the function each time. */
interface RunningState<S, T> {
	seen: T;
	/** Rows that the function has not got yet. */
	fresh: T extends Map<string, number> ? [key: string, delta: number][] : RowKey[];
	/** States that were merged into this one since the last result. They get what this one gives to the function. */
	sources: RunningState<S, T>[];
	nested: S;
}

function writeFlag(output: ByteWriter): void {
	// a flag that Proton keeps for older versions and never sets
	output.text("0");
}

/** `_distinct_streaming`: like `_distinct`, for results that are asked for again and again. */
export class StreamingDistinctFunction<S> extends BoundAggregate<RunningState<S, unknown>> {
	readonly resultType: DataType;
	readonly nested: AggregateFunction<S>;
	readonly #sets: RowSets;

	constructor(nested: AggregateFunction<S>, argumentTypes: readonly DataType[], parameters: readonly Value[]) {
		super(`${nested.name}_distinct_streaming`, argumentTypes, parameters);
		this.nested = nested;
		this.resultType = nested.resultType;
		this.#sets = rowSets(argumentTypes);
	}

	create(): RunningState<S, unknown> {
		return { seen: this.#sets.create(), fresh: [], sources: [], nested: this.nested.create() };
	}

	bind(args: readonly Column[]): RowStep<RunningState<S, unknown>> {
		const add = this.#sets.bind(args);
		const key = this.#sets.keys(args);
		return (state, row) => {
			if (add(state.seen, row)) (state.fresh as RowKey[]).push(key(row));
		};
	}

	#merge(state: RunningState<S, unknown>, other: RunningState<S, unknown>): void {
		const sets = this.#sets;
		const others = new Set(other.fresh as RowKey[]);
		const fresh = (state.fresh as RowKey[]).filter((key) => others.has(key) || !sets.has(other.seen, key));
		for (const key of other.fresh as RowKey[]) if (sets.add(state.seen, key)) fresh.push(key);
		state.fresh = fresh;
		sets.addAll(state.seen, other.seen);
		this.nested.merge(state.nested, other.nested);
	}

	merge(state: RunningState<S, unknown>, other: RunningState<S, unknown>): void {
		this.#merge(state, other);
		if (!state.sources.includes(other)) state.sources.push(other);
	}

	result(state: RunningState<S, unknown>, output: ColumnBuilder): void {
		const columns = this.#sets.columnsOfKeys(state.fresh as RowKey[]);
		giveFresh(this.nested, state, columns);
		this.nested.result(state.nested, output);
	}

	serialize(state: RunningState<S, unknown>, output: ByteWriter): void {
		this.#sets.write(state.seen, output);
		this.#sets.writeKeys(state.fresh as RowKey[], output);
		writeFlag(output);
		this.nested.serialize(state.nested, output);
	}

	deserialize(input: ByteReader): RunningState<S, unknown> {
		const seen = this.#sets.read(input);
		const fresh = this.#sets.readKeys(input);
		input.u8();
		return { seen, fresh, sources: [], nested: this.nested.deserialize(input) };
	}

	override clone(state: RunningState<S, unknown>): RunningState<S, unknown> {
		const copy = this.create();
		this.#merge(copy, state);
		return copy;
	}
}

/** Gives the new rows to the function, also in the first of the states that were merged into this one. */
function giveFresh<S, T>(nested: AggregateFunction<S>, state: RunningState<S, T>, columns: readonly Column[], delta?: Int8Array): void {
	if (columns[0]!.size > 0) {
		state.nested = withRows(nested, state.nested, columns, delta);
		const [first] = state.sources;
		if (first) first.nested = withRows(nested, first.nested, columns, delta);
	}
	for (const source of state.sources) source.fresh.length = 0;
	state.fresh.length = 0;
	state.sources = [];
}

/** Rows as byte strings that hold all values with their lengths. */
function rowTexts(args: readonly Column[]): (row: number) => string {
	const rows = arenaRows(args);
	return (row) => {
		rows.load(row);
		return bytesToString(rows.bytes.subarray(rows.start, rows.end));
	};
}

/** Adds counts as Proton does: keys that are new here are counted only once. */
function mergeCounts(counts: Map<string, number>, others: ReadonlyMap<string, number>): void {
	const wasEmpty = counts.size === 0;
	for (const [key, count] of others) {
		const known = counts.get(key);
		counts.set(key, known === undefined ? (wasEmpty ? count : 1) : known + count);
	}
}

/** `_distinct_retract`: like `_distinct_streaming` for changelogs. The last argument is the change, 1 or -1. */
export class RetractableDistinctFunction<S> extends BoundAggregate<RunningState<S, Map<string, number>>> {
	readonly resultType: DataType;
	readonly nested: AggregateFunction<S>;
	/** All rows as bytes with lengths. */
	readonly #types: readonly DataType[];

	constructor(nested: AggregateFunction<S>, argumentTypes: readonly DataType[], parameters: readonly Value[]) {
		super(`${nested.name}_distinct_retract`, argumentTypes, parameters);
		this.nested = nested;
		this.resultType = nested.resultType;
		this.#types = argumentTypes.slice(0, -1);
	}

	create(): RunningState<S, Map<string, number>> {
		return { seen: new Map(), fresh: [], sources: [], nested: this.nested.create() };
	}

	bind(args: readonly Column[]): RowStep<RunningState<S, Map<string, number>>> {
		const keyOf = rowTexts(args.slice(0, -1));
		return ({ seen, fresh }, row) => {
			const key = keyOf(row);
			const count = (seen.get(key) ?? 0) + 1;
			seen.set(key, count);
			if (count > 1) return;
			const removed = fresh.findIndex(([one, delta]) => one === key && delta === -1);
			if (removed < 0) fresh.push([key, 1]);
			else fresh.splice(removed, 1);
		};
	}

	override bindNegate(args: readonly Column[]): RowStep<RunningState<S, Map<string, number>>> {
		const keyOf = rowTexts(args.slice(0, -1));
		return ({ seen, fresh }, row) => {
			const key = keyOf(row);
			const count = (seen.get(key) ?? 0) - 1;
			if (count > 0) seen.set(key, count);
			else {
				seen.delete(key);
				fresh.push([key, -1]);
			}
		};
	}

	#merge(state: RunningState<S, Map<string, number>>, other: RunningState<S, Map<string, number>>): void {
		state.fresh = state.fresh.filter(
			([key, delta]) => !other.seen.has(key) || other.fresh.some(([one, change]) => one === key && change === delta),
		);
		for (const [key, delta] of other.fresh) {
			if (state.seen.has(key)) continue;
			state.seen.set(key, delta >>> 0);
			state.fresh.push([key, delta]);
		}
		mergeCounts(state.seen, other.seen);
		this.nested.merge(state.nested, other.nested);
	}

	merge(state: RunningState<S, Map<string, number>>, other: RunningState<S, Map<string, number>>): void {
		this.#merge(state, other);
		if (!state.sources.includes(other)) state.sources.push(other);
	}

	result(state: RunningState<S, Map<string, number>>, output: ColumnBuilder): void {
		const delta = Int8Array.from(state.fresh, ([, change]) => change);
		const columns = arenaColumns(
			this.#types,
			state.fresh.map(([key]) => stringToBytes(key)),
		);
		columns.push(this.argumentTypes[this.argumentTypes.length - 1]!.columnOf(delta));
		giveFresh(this.nested, state, columns, delta);
		this.nested.result(state.nested, output);
	}

	serialize({ seen, fresh, nested }: RunningState<S, Map<string, number>>, output: ByteWriter): void {
		output.varUInt(seen.size);
		for (const key of [...seen.keys()].sort()) {
			output.string(key);
			output.varUInt(seen.get(key)!);
		}
		output.varUInt(fresh.length);
		for (const [key, delta] of fresh) {
			output.string(key);
			output.u8(delta & 255);
		}
		writeFlag(output);
		this.nested.serialize(nested, output);
	}

	deserialize(input: ByteReader): RunningState<S, Map<string, number>> {
		const seen = new Map<string, number>();
		for (let rest = input.varUInt(); rest > 0; rest--) {
			const key = input.string();
			seen.set(key, input.varUInt());
		}
		const fresh: [string, number][] = [];
		for (let rest = input.varUInt(); rest > 0; rest--) {
			const key = input.string();
			fresh.push([key, (input.u8() << 24) >> 24]);
		}
		input.u8();
		return { seen, fresh, sources: [], nested: this.nested.deserialize(input) };
	}

	override clone(state: RunningState<S, Map<string, number>>): RunningState<S, Map<string, number>> {
		return { seen: new Map(state.seen), fresh: state.fresh.slice(), sources: [], nested: this.nested.clone(state.nested) };
	}
}
