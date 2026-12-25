import { type AggregateStateValue, type Column, ColumnAggregateState, type ColumnBuilder, type Value } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import { DataType } from "../types/index.ts";

/** An aggregate function with fixed parameters and argument types. `S` is the state of one group. */
export interface AggregateFunction<S = unknown> {
	/** With combinators, such as `sum_if`. */
	readonly name: string;
	readonly parameters: readonly Value[];
	readonly argumentTypes: readonly DataType[];
	readonly resultType: DataType;

	create(): S;
	/** Takes one row in. Columns are never constant, and nulls reach only functions that ask for them. */
	add(state: S, args: readonly Column[], row: number): void;
	/** Takes one row out again; needed for changelog streams. Absent if the function cannot do that. */
	negate?(state: S, args: readonly Column[], row: number): void;
	/** Adds `other` to `state`. `other` must stay as it is. */
	merge(state: S, other: S): void;
	/** Appends the result. The state stays usable, because streaming queries ask for results again and again. */
	result(state: S, output: ColumnBuilder): void;
	/** The bytes that Proton writes for the state. */
	serialize(state: S, output: ByteWriter): void;
	deserialize(input: ByteReader): S;
	/** A deep copy. */
	clone(state: S): S;
	/** States of many groups in typed arrays; much faster where it exists. */
	createGroups?(): GroupedStates<S>;
	/** The result for no rows at all is null, as for `sum_or_null`. */
	readonly nullForEmpty?: boolean;
	/** It takes all rows of a block at once, and has its states elsewhere. */
	readonly isUserDefined?: boolean;
	/** The results of many states at once, which stay as they are. */
	resultsOfCopies?(states: readonly S[]): Column;
	/** Gives a state away for good, where others give a copy. */
	giveAway?(state: S): S;
	/** The function says itself when a query over a stream gives results; only functions of users do. */
	readonly ownEmit?: boolean;
	/**
	 * For {@link ownEmit}: called after some rows were added. Returns how many results are ready; {@link result} then appends all of them.
	 */
	flush?(state: S): number;
	/** Rows can be taken out again only as a part of a block, and not one by one as for `EMIT PER EVENT`. */
	readonly negatesOnlyBlocks?: boolean;
}

/** The states of groups that are numbered from 0. */
export interface GroupedStates<S = unknown> {
	/** Makes sure that there are at least `count` groups. */
	ensure(count: number): void;
	/** Takes rows `[start, end)` in; row `i` belongs to group `groups[i]`. `delta[i]` is -1 for rows to take out. */
	add(groups: Uint32Array, args: readonly Column[], start: number, end: number, delta?: Int8Array): void;
	/** Takes rows `[start, end)` into one group. */
	addToOne(group: number, args: readonly Column[], start: number, end: number, delta?: Int8Array): void;
	/** Results of the given groups, in that order. */
	results(groups: Uint32Array): Column;
	/** The state of one group in the form of {@link AggregateFunction.create}. */
	get(group: number): S;
	/** Adds a state to that of a group. */
	merge(group: number, state: S): void;
	/** Takes a state for a group that has got nothing yet; see {@link restoreState}. */
	restore?(group: number, state: S): void;
	/** Writes the states of many groups at once. Without this they are written one by one; see {@link saveStates}. */
	save?(groups: Uint32Array, output: ByteWriter): void;
	/** Reads what {@link save} wrote for `count` groups and adds the state at `i` to that of `groups[i]`. */
	mergeSaved?(input: ByteReader, groups: Uint32Array, count: number): void;
	/** Puts a group back to the start. */
	reset(group: number): void;
}

/** Writes the states of groups for {@link mergeSaved}, to a temporary file or for another thread. */
export function saveStates<S>(aggregate: AggregateFunction<S>, states: GroupedStates<S>, groups: Uint32Array, output: ByteWriter): void {
	if (states.save) states.save(groups, output);
	else for (const group of groups) aggregate.serialize(states.get(group), output);
}

/** Adds states that {@link saveStates} wrote to those of `groups`, one after the other. The groups must be there already. */
export function mergeSaved<S>(
	aggregate: AggregateFunction<S>,
	states: GroupedStates<S>,
	input: ByteReader,
	groups: Uint32Array,
	count: number,
): void {
	if (states.mergeSaved) states.mergeSaved(input, groups, count);
	else for (let i = 0; i < count; i++) states.merge(groups[i]!, aggregate.deserialize(input));
}

/**
 * Gives a group that has got nothing yet a state that nobody else needs. Some functions, such as `top_k`, have values in an order that
 * changes when states are merged; so the state is taken as it is, unless the function says that it does not matter.
 */
export function restoreState<S>(states: GroupedStates<S>, group: number, state: S): void {
	if (states.restore) states.restore(group, state);
	else states.merge(group, state);
}

/** {@link GroupedStates} for functions that have none of their own. */
export class ObjectStates<S> implements GroupedStates<S> {
	readonly #function: AggregateFunction<S>;
	readonly #states: S[] = [];

	constructor(aggregate: AggregateFunction<S>) {
		this.#function = aggregate;
	}

	ensure(count: number): void {
		while (this.#states.length < count) this.#states.push(this.#function.create());
	}

	#row(group: number, args: readonly Column[], row: number, delta: Int8Array | undefined): void {
		const state = this.#states[group]!;
		if (!delta || delta[row]! >= 0) this.#function.add(state, args, row);
		else if (this.#function.negate) this.#function.negate(state, args, row);
		else throw new DbError("NOT_IMPLEMENTED", `Method negate is not supported for ${this.#function.name}`);
	}

	add(groups: Uint32Array, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		for (let row = start; row < end; row++) this.#row(groups[row]!, args, row, delta);
	}

	addToOne(group: number, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		for (let row = start; row < end; row++) this.#row(group, args, row, delta);
	}

	results(groups: Uint32Array): Column {
		const output = this.#function.resultType.builder(groups.length);
		for (const group of groups) this.#function.result(this.#states[group]!, output);
		return output.finish();
	}

	get(group: number): S {
		return this.#states[group]!;
	}

	merge(group: number, state: S): void {
		this.#function.merge(this.#states[group]!, state);
	}

	restore(group: number, state: S): void {
		this.#states[group] = state;
	}

	reset(group: number): void {
		this.#states[group] = this.#function.create();
	}
}

/** The states always have a first group, because a query without any rows needs a result as well. */
export function createGroups<S>(aggregate: AggregateFunction<S>): GroupedStates<S> {
	const states = aggregate.createGroups?.() ?? new ObjectStates(aggregate);
	states.ensure(1);
	return states;
}

/** The type of states, as made by `sum_state(x)`. */
export class AggregateFunctionType extends DataType {
	readonly id = "aggregate_function";
	readonly name: string;
	readonly function: AggregateFunction;

	constructor(aggregate: AggregateFunction, name: string) {
		super();
		this.function = aggregate;
		this.name = name;
	}

	override get canBeNullable(): boolean {
		return false;
	}

	override get isComparable(): boolean {
		return false;
	}

	#create = (): AggregateStateValue => wrapState(this.function.create());

	createColumn(): Column {
		return new ColumnAggregateState([], this.#create);
	}

	defaultValue(): Value {
		return this.#create();
	}
}

export function wrapState(state: unknown): AggregateStateValue {
	return { aggregateState: true, state };
}

/** How `system.functions` and the planner see an aggregate function, before its types are known. */
export interface AggregateFunctionFamily {
	readonly name: string;
	readonly aliases?: readonly string[];
	readonly anyCase?: boolean;
	/** Makes the function for argument types without `nullable` (unless {@link ownNulls}). Throws if they do not fit. */
	create(name: string, argumentTypes: readonly DataType[], parameters: readonly Value[], settings: Settings | undefined): AggregateFunction;
	/** The function wants to see nulls. By default rows with a null argument are left out. */
	readonly ownNulls?: boolean;
	/** The result for no rows is a default value and not null, as for `count`. */
	readonly defaultWhenEmpty?: boolean;
	/** The result depends on the order of rows. */
	readonly dependsOnOrder?: boolean;
	/** Works only with `OVER`. */
	readonly windowOnly?: boolean;
}

const families = new Map<string, AggregateFunctionFamily>();
const anyCaseFamilies = new Map<string, AggregateFunctionFamily>();

export function registerAggregateFunctions(...list: readonly AggregateFunctionFamily[]): void {
	for (const family of list) {
		for (const name of [family.name, ...(family.aliases ?? [])]) {
			families.set(name, family);
			if (family.anyCase) anyCaseFamilies.set(name.toLowerCase(), family);
		}
	}
}

/** A family by its exact name, without looking at combinators. */
export function findAggregateFamily(name: string): AggregateFunctionFamily | undefined {
	return families.get(name) ?? anyCaseFamilies.get(name.toLowerCase());
}

export function aggregateFunctionNames(): Iterable<string> {
	return families.keys();
}
