import type { Column, ColumnBuilder, Value } from "../columns/index.ts";
import { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError, fail } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import type { DataType } from "../types/index.ts";
import {
	type AggregateFunction,
	type AggregateFunctionFamily,
	createGroups,
	type GroupedStates,
	registerAggregateFunctions,
} from "./aggregate-function.ts";
import { argumentsKey, parameterText } from "./parameters.ts";

export {
	argumentsKey,
	badGet,
	getArray,
	getFloat,
	getSigned,
	getString,
	getUnsigned,
	isIntegerParameter,
	numberParameter,
	parameterKind,
	parameterText,
	parameterType,
	parameterValue,
	plainParameter,
	unsignedParameter,
	wordParameter,
} from "./parameters.ts";

/** What {@link BoundAggregate.withNulls} is told. */
export interface NullOptions {
	readonly argumentTypes: readonly DataType[];
	readonly parameters: readonly Value[];
	/** From {@link AggregateFunctionFamily.defaultWhenEmpty}. */
	readonly defaultWhenEmpty: boolean;
}

/** Takes one row of columns that were given before into a state. */
export type RowStep<S> = (state: S, row: number) => void;

/** Base of the functions here. They look at their columns once for many rows. */
export abstract class BoundAggregate<S> implements AggregateFunction<S> {
	readonly name: string;
	readonly parameters: readonly Value[];
	readonly argumentTypes: readonly DataType[];
	abstract readonly resultType: DataType;
	negate?: (state: S, args: readonly Column[], row: number) => void;
	#args: readonly Column[] = [];
	#step: RowStep<S> | undefined;
	#backArgs: readonly Column[] = [];
	#backStep: RowStep<S> | undefined;

	constructor(name: string, argumentTypes: readonly DataType[], parameters: readonly Value[] = []) {
		this.name = name;
		this.argumentTypes = argumentTypes;
		this.parameters = parameters;
		if (this.bindNegate) this.negate = (state, args, row) => this.#negate(state, args, row);
	}

	abstract create(): S;
	/** Gives the step that takes rows of these columns in. */
	abstract bind(args: readonly Column[]): RowStep<S>;
	/** Gives the step that takes rows out again; absent if the function cannot do that. */
	bindNegate?(args: readonly Column[]): RowStep<S>;
	abstract merge(state: S, other: S): void;
	abstract result(state: S, output: ColumnBuilder): void;
	abstract serialize(state: S, output: ByteWriter): void;
	abstract deserialize(input: ByteReader): S;

	add(state: S, args: readonly Column[], row: number): void {
		if (!this.#step || !sameColumns(this.#args, args)) {
			this.#step = this.bind(args);
			this.#args = args.slice();
		}
		this.#step(state, row);
	}

	#negate(state: S, args: readonly Column[], row: number): void {
		if (!this.#backStep || !sameColumns(this.#backArgs, args)) {
			this.#backStep = this.bindNegate!(args);
			this.#backArgs = args.slice();
		}
		this.#backStep(state, row);
	}

	/** Functions with the same key can read and merge the states of each other, as `sum_if` and `sum` can. */
	get stateKey(): string {
		const { name, parameters, argumentTypes } = this;
		return `${name}(${parameters.map(parameterText).join(", ")})(${argumentsKey(argumentTypes)})`;
	}

	/** The type of states, if it is not made from the name and the arguments. */
	readonly stateType?: DataType;
	/** The version of the bytes of states, for functions that have written them in another way before. */
	readonly version?: number;
	/** The same function with states in another version. */
	withVersion?(version: number): AggregateFunction;

	/** Takes the version of the function that this one is made around. `make` makes this one again around the other one. */
	adoptVersion(nested: AggregateFunction, make: (nested: AggregateFunction) => AggregateFunction): void {
		if (!(nested instanceof BoundAggregate) || nested.version === undefined || this.version !== undefined) return;
		(this as { version?: number }).version = nested.version;
		this.withVersion = (version) => make(nested.withVersion!(version));
	}

	/** Makes the function that takes nullable arguments in place of the usual one. */
	withNulls?(options: NullOptions): AggregateFunction | undefined;

	clone(state: S): S {
		const output = new ByteWriter();
		this.serialize(state, output);
		return this.deserialize(new ByteReader(output.view()));
	}

	createGroups(): GroupedStates<S> {
		return new BoundStates(this);
	}

	/** Like {@link createGroups} for use in another function, where some functions do not take in blocks as a whole. */
	createNestedGroups(): GroupedStates<S> {
		return this.createGroups();
	}
}

export function nestedGroups<S>(aggregate: AggregateFunction<S>): GroupedStates<S> {
	return aggregate instanceof BoundAggregate ? aggregate.createNestedGroups() : createGroups(aggregate);
}

function sameColumns(a: readonly Column[], b: readonly Column[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

/** The step of any aggregate function. */
export function bindAdd<S>(aggregate: AggregateFunction<S>, args: readonly Column[]): RowStep<S> {
	return aggregate instanceof BoundAggregate ? aggregate.bind(args) : (state, row) => aggregate.add(state, args, row);
}

export function bindNegate<S>(aggregate: AggregateFunction<S>, args: readonly Column[]): RowStep<S> {
	if (!aggregate.negate) cannotNegate(aggregate.name);
	return aggregate instanceof BoundAggregate ? aggregate.bindNegate!(args) : (state, row) => aggregate.negate!(state, args, row);
}

export function cannotNegate(name: string): never {
	throw new DbError("NOT_IMPLEMENTED", `Method negate is not supported for ${name}`);
}

/** For functions that cannot take rows out again. `mask[0]` stands for row `start`. */
export function checkNoneRemoved(name: string, delta: Int8Array, start: number, end: number, mask?: Uint8Array): void {
	for (let row = start; row < end; row++) if (delta[row]! < 0 && mask?.[row - start] !== 0) cannotNegate(name);
}

/** States of groups whose functions also take rows of one group in a way of their own. */
export interface MaskedStates<S> extends GroupedStates<S> {
	/** Like {@link GroupedStates.addToOne} for the rows whose mask byte is 1. `mask[0]` stands for row `start`. */
	addToOneWhere?(group: number, args: readonly Column[], start: number, end: number, mask: Uint8Array, delta?: Int8Array): void;
}

/** One object for the state of each group. */
export class BoundStates<S> implements MaskedStates<S> {
	protected readonly aggregate: AggregateFunction<S>;
	protected readonly states: S[] = [];

	constructor(aggregate: AggregateFunction<S>) {
		this.aggregate = aggregate;
	}

	ensure(count: number): void {
		while (this.states.length < count) this.states.push(this.aggregate.create());
	}

	add(groups: Uint32Array, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		const { states } = this;
		if (start >= end) return;
		const step = bindAdd(this.aggregate, args);
		if (!delta) {
			for (let row = start; row < end; row++) step(states[groups[row]!]!, row);
			return;
		}
		let back: RowStep<S> | undefined;
		for (let row = start; row < end; row++) {
			if (delta[row]! >= 0) step(states[groups[row]!]!, row);
			else (back ??= bindNegate(this.aggregate, args))(states[groups[row]!]!, row);
		}
	}

	addToOne(group: number, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		if (start >= end) return;
		const state = this.states[group]!;
		const step = bindAdd(this.aggregate, args);
		if (!delta) {
			for (let row = start; row < end; row++) step(state, row);
			return;
		}
		let back: RowStep<S> | undefined;
		for (let row = start; row < end; row++) {
			if (delta[row]! >= 0) step(state, row);
			else (back ??= bindNegate(this.aggregate, args))(state, row);
		}
	}

	results(groups: Uint32Array): Column {
		const output = this.aggregate.resultType.builder(groups.length);
		for (let i = 0; i < groups.length; i++) this.aggregate.result(this.states[groups[i]!]!, output);
		return output.finish();
	}

	get(group: number): S {
		return this.states[group]!;
	}

	merge(group: number, state: S): void {
		this.aggregate.merge(this.states[group]!, state);
	}

	restore(group: number, state: S): void {
		this.states[group] = state;
	}

	reset(group: number): void {
		this.states[group] = this.aggregate.create();
	}
}

/** The results of states. `copies` is false if nobody needs the states any more, which only the code of users can see. */
export function resultsOfStates<S>(aggregate: AggregateFunction<S>, states: readonly S[], copies = true): Column {
	if (copies && aggregate.resultsOfCopies) return aggregate.resultsOfCopies(states);
	const output = aggregate.resultType.builder(states.length);
	for (const state of states) aggregate.result(state, output);
	return output.finish();
}

/** Bigger arrays with the same start, for states that need room for more groups. */
export function grown<T extends { length: number; set(source: T): void; constructor: unknown }>(data: T, length: number): T {
	if (data.length >= length) return data;
	const result = new (data.constructor as new (length: number) => T)(Math.max(length, data.length * 2, 16));
	result.set(data);
	return result;
}

/** What the types and parameters of a function are checked with. */
export interface Call {
	readonly name: string;
	readonly types: readonly DataType[];
	readonly parameters: readonly Value[];
	readonly settings: Settings | undefined;
}

type FamilyOptions = Partial<Omit<AggregateFunctionFamily, "name" | "create" | "aliases">> & { aliases?: string };

/** Registers a function. `aliases` are separated by blanks. Every name of Proton may be written in any case. */
export function defineAggregate(name: string, make: (call: Call) => AggregateFunction, options: FamilyOptions = {}): void {
	const { aliases, ...rest } = options;
	registerAggregateFunctions({
		name,
		...(aliases ? { aliases: aliases.split(" ") } : {}),
		anyCase: true,
		...rest,
		create: (_, types, parameters, settings) => make({ name, types, parameters, settings }) as AggregateFunction,
	});
}

export function wrongCount(message: string): never {
	throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", message);
}

export function noParameters({ name, parameters }: Call): void {
	if (parameters.length > 0)
		throw new DbError("AGGREGATE_FUNCTION_DOESNT_ALLOW_PARAMETERS", `Aggregate function ${name} cannot have parameters`);
}

export function oneArgument({ name, types }: Call): DataType {
	if (types.length !== 1) wrongCount(`Aggregate function ${name} requires single argument`);
	return types[0]!;
}

export function twoArguments({ name, types }: Call): readonly [DataType, DataType] {
	if (types.length !== 2) wrongCount(`Aggregate function ${name} requires two arguments`);
	return types as unknown as readonly [DataType, DataType];
}

export function illegalType(message: string): never {
	return fail("ILLEGAL_TYPE_OF_ARGUMENT", message);
}
