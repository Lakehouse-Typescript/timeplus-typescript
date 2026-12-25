/** `top_k`, `approx_top_k`, `top_k_exact` and their variants with weights. */
import type { ArrayBuilder, Column, ColumnBuilder, TupleBuilder, Value } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { fail } from "../common/errors.ts";
import { ArrayType, type DataType, DateTimeType, isInteger, TupleType, types } from "../types/index.ts";
import {
	AllCounters,
	areNumberKeys,
	type Count,
	type Counters,
	countOf,
	type Keys,
	keysOf,
	MOST_COUNTERS,
	type NumberKeys,
	newKey,
	SomeCounters,
} from "./counters.ts";
import { NumberCounters } from "./number-counters.ts";
import { unsignedWords } from "./quantile-base.ts";
import {
	BoundAggregate,
	type Call,
	defineAggregate,
	illegalType,
	oneArgument,
	plainParameter,
	type RowStep,
	twoArguments,
	unsignedParameter,
	wordParameter,
	wrongCount,
} from "./support.ts";
import { numberWords } from "./unique-hashes.ts";

interface TopState {
	readonly size: number;
	appendTop(count: number, values: ColumnBuilder, counts?: ColumnBuilder, errors?: ColumnBuilder): void;
	write(output: ByteWriter): void;
}

abstract class TopFunction<S extends TopState> extends BoundAggregate<S> {
	readonly resultType: DataType;
	readonly #count: number;
	readonly #hasCounts: boolean;

	constructor(call: Call, valueType: DataType, count: number, columns: number) {
		super(call.name, call.types, call.parameters);
		this.#count = count;
		this.#hasCounts = columns > 0;
		const counts = Array.from({ length: columns }, () => types.uint64);
		this.resultType = new ArrayType(columns > 0 ? new TupleType([valueType, ...counts]) : valueType);
	}

	/** Gives how often a row counts. */
	protected countsOf(weights: Column | undefined): (row: number) => Count {
		if (!weights) return () => 1;
		const words = unsignedWords(this.argumentTypes[1]!, weights);
		return (row) => countOf(words[2 * row]!, words[2 * row + 1]!);
	}

	result(state: S, output: ColumnBuilder): void {
		const array = output as ArrayBuilder;
		if (this.#hasCounts) {
			const tuple = array.data as TupleBuilder;
			const [values, counts, errors] = tuple.elements as [ColumnBuilder, ColumnBuilder, ColumnBuilder?];
			state.appendTop(this.#count, values, counts, errors);
			for (let i = Math.min(state.size, this.#count); i > 0; i--) tuple.commit();
		} else state.appendTop(this.#count, array.data);
		array.commit();
	}

	serialize(state: S, output: ByteWriter): void {
		state.write(output);
	}
}

abstract class SortedTopFunction<S extends Counters> extends TopFunction<S> {
	protected readonly keys: Keys;

	constructor(call: Call, valueType: DataType, count: number, columns: number, keys: Keys) {
		super(call, valueType, count, columns);
		this.keys = keys;
	}

	/** Called before values are added to a state. */
	protected prepare(_state: S): void {}

	bind([values, weights]: readonly Column[]): RowStep<S> {
		const key = newKey();
		const load = this.keys.rows(values!, key);
		const countOfRow = this.countsOf(weights);
		return (state, row) => {
			this.prepare(state);
			load(row);
			state.insert(key, countOfRow(row), 0);
		};
	}
}

class TopKFunction extends SortedTopFunction<SomeCounters> {
	readonly #reserved: number;

	constructor(call: Call, count: number, reserved: number, withCounts: boolean) {
		const [type] = call.types as [DataType];
		super(call, type, count, withCounts ? 2 : 0, keysOf(type, /^(date|datetime|ipv4)$/));
		this.#reserved = reserved;
	}

	create(): SomeCounters {
		return new SomeCounters(this.keys);
	}

	protected override prepare(state: SomeCounters): void {
		state.resize(this.#reserved);
	}

	merge(state: SomeCounters, other: SomeCounters): void {
		if (other.size === 0 && !this.keys.areNumbers) return;
		state.resize(this.#reserved);
		state.merge(other);
	}

	deserialize(input: ByteReader): SomeCounters {
		const state = this.create();
		if (this.keys.areNumbers) state.resize(this.#reserved);
		return state.read(input, this.name);
	}

	override clone(state: SomeCounters): SomeCounters {
		return state.clone();
	}
}

class TopKExactFunction extends SortedTopFunction<AllCounters> {
	readonly #limit: number;

	constructor(call: Call, valueType: DataType, count: number, columns: number, keys: Keys, limit: number) {
		super(call, valueType, count, columns, keys);
		this.#limit = limit;
	}

	create(): AllCounters {
		return new AllCounters(this.keys, this.#limit);
	}

	merge(state: AllCounters, other: AllCounters): void {
		state.merge(other);
	}

	deserialize(input: ByteReader): AllCounters {
		return this.create().read(input);
	}

	override clone(state: AllCounters): AllCounters {
		return state.clone();
	}
}

class TopNumbersFunction extends TopFunction<NumberCounters> {
	readonly #keys: NumberKeys;
	readonly #limit: number;

	constructor(call: Call, valueType: DataType, count: number, columns: number, keys: NumberKeys, limit: number) {
		super(call, valueType, count, columns);
		this.#keys = keys;
		this.#limit = limit;
	}

	create(): NumberCounters {
		return new NumberCounters(this.#keys, this.#limit);
	}

	bind([values, weights]: readonly Column[]): RowStep<NumberCounters> {
		const words = numberWords(values!, false);
		const countOfRow = this.countsOf(weights);
		return (state, row) => state.add(words[2 * row]!, words[2 * row + 1]!, countOfRow(row));
	}

	merge(state: NumberCounters, other: NumberCounters): void {
		state.merge(other);
	}

	deserialize(input: ByteReader): NumberCounters {
		return this.create().read(input);
	}

	override clone(state: NumberCounters): NumberCounters {
		return state.clone();
	}
}

/** `FieldVisitorConvertToNumber<bool>` */
function flagParameter(value: Value): boolean {
	const plain = plainParameter(value);
	if (typeof plain === "number" || typeof plain === "bigint" || typeof plain === "boolean") return Number.isNaN(plain) || Boolean(plain);
	const kind = plain === null ? "NULL" : typeof plain === "string" ? "String" : Array.isArray(plain) ? "Array" : "Object";
	return fail("CANNOT_CONVERT_TYPE", `Cannot convert ${kind} to bool`);
}

function checkArguments(call: Call, isWeighted: boolean): void {
	if (!isWeighted) oneArgument(call);
	else if (!isInteger(twoArguments(call)[1]) && call.types[1]!.id !== "bool") {
		illegalType("The second argument for aggregate function 'top_k_weighted' must have integer type");
	}
	if (call.parameters.length > 3) wrongCount(`Aggregate function '${call.name}' requires three parameters or less`);
}

function topK(call: Call, isWeighted: boolean, isApproximate: boolean): TopKFunction {
	const { name, parameters } = call;
	checkArguments(call, isWeighted);
	const [first, second, third] = parameters;
	const outOfBounds = (message: string) => fail("ARGUMENT_OUT_OF_BOUND", message);
	const checkSize = (what: string, size: number) => {
		if (size < 1) outOfBounds(`Too small parameter '${what}' for aggregate function '${name}' (got ${size}, minimum is 1)`);
	};
	if (first === undefined) return new TopKFunction(call, 10, 10000, isApproximate);
	const count = unsignedParameter(first);
	let reserved = 10000;
	let withCounts = isApproximate;
	let factor = 1000;
	if (second !== undefined) {
		if (isApproximate) {
			reserved = unsignedParameter(second);
			checkSize("reserved", reserved);
		} else withCounts = flagParameter(second);
	}
	if (third !== undefined) {
		factor = unsignedParameter(third);
		checkSize("load_factor", factor);
	}
	const product = Number(BigInt.asUintN(64, wordParameter(first) * BigInt(factor)));
	if (!isApproximate) reserved = product;
	if (reserved > MOST_COUNTERS || factor > MOST_COUNTERS || product > MOST_COUNTERS) {
		outOfBounds(`Too large parameter(s) for aggregate function '${name}' (maximum is ${MOST_COUNTERS})`);
	}
	if (count === 0 || reserved === 0) outOfBounds(`Parameter 0 is illegal for aggregate function '${name}'`);
	return new TopKFunction(call, count, reserved, withCounts);
}

function topKExact(call: Call, isWeighted: boolean): TopKExactFunction | TopNumbersFunction {
	const { name, parameters } = call;
	checkArguments(call, isWeighted);
	const [first, second, third] = parameters;
	const withCounts = second === undefined || flagParameter(second);
	const limit = third === undefined ? 100 * 1024 * 1024 : unsignedParameter(third);
	const count = first === undefined ? 10 : unsignedParameter(first);
	if (count === 0) fail("ARGUMENT_OUT_OF_BOUND", `Parameter 0 is illegal for aggregate function '${name}'`);
	const named = { ...call, name: withCounts ? `${name}_with_count` : name };
	const [type] = call.types as [DataType];
	// the time zone gets lost
	const valueType = type.id === "datetime" ? new DateTimeType() : type;
	const columns = withCounts ? 1 : 0;
	const keys = keysOf(type, /^(date|datetime)$/);
	if (areNumberKeys(keys)) return new TopNumbersFunction(named, valueType, count, columns, keys, limit);
	return new TopKExactFunction(named, valueType, count, columns, keys, limit);
}

export function registerTopK(): void {
	const options = { dependsOnOrder: true };
	defineAggregate("top_k", (call) => topK(call, false, false), options);
	defineAggregate("top_k_weighted", (call) => topK(call, true, false), options);
	defineAggregate("approx_top_k", (call) => topK(call, false, true), { ...options, aliases: "approx_top_k_count" });
	defineAggregate("approx_top_k_sum", (call) => topK(call, true, true), options);
	defineAggregate("top_k_exact", (call) => topKExact(call, false), options);
	defineAggregate("top_k_exact_weighted", (call) => topKExact(call, true), options);
}
