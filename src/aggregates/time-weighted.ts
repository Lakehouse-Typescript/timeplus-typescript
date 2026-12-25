import type { Column, ColumnBuilder, ColumnVector, Value } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { type DataType, isDecimal, types } from "../types/index.ts";
import type { AggregateFunction, GroupedStates } from "./aggregate-function.ts";
import { BoundAggregate, BoundStates, type MaskedStates, nestedGroups, type RowStep } from "./support.ts";
import { type ValueCodec, valueCodec } from "./value-codec.ts";

interface TimeWeightedState<S> {
	last: { value: Value; time: bigint } | undefined;
	start: bigint | undefined;
	end: bigint | undefined;
	nested: S;
}

function duration(start: bigint, end: bigint): bigint {
	if (end >= start) return end - start;
	throw new DbError("INVALID_DATA", `Illegal time argument, should be in ascending order, ${start} then ${end}`);
}

/** `_time_weighted`: each value weighs as much as the time until the next one. */
export class TimeWeightedFunction<S> extends BoundAggregate<TimeWeightedState<S>> {
	readonly resultType: DataType;
	readonly nested: AggregateFunction<S>;
	readonly #floatWeights: boolean;
	readonly #values: FieldCodec;
	readonly #times: ValueCodec;

	constructor(nested: AggregateFunction<S>, argumentTypes: readonly DataType[], parameters: readonly Value[]) {
		super(nested.name === "avg_weighted" ? "avg_time_weighted" : "median_time_weighted", argumentTypes, parameters);
		this.nested = nested;
		this.resultType = nested.resultType;
		this.#floatWeights = nested.argumentTypes[1]!.id === "float64";
		this.#values = new FieldCodec(argumentTypes[0]!);
		this.#times = valueCodec(argumentTypes[1]!);
	}

	create(): TimeWeightedState<S> {
		return { last: undefined, start: undefined, end: undefined, nested: this.nested.create() };
	}

	/** Columns of weights for the function inside. */
	weights(values: readonly bigint[]): Column {
		return this.#floatWeights ? types.float64.columnOf(values.map(Number)) : types.uint64.columnOf(values);
	}

	#addOne(nested: S, value: Value, weight: bigint): void {
		this.nested.add(nested, [this.argumentTypes[0]!.columnOf([value]), this.weights([weight])], 0);
	}

	/** Ends the interval of the last value. */
	close(state: TimeWeightedState<S>, end: bigint): void {
		if (state.last) this.#addOne(state.nested, state.last.value, duration(state.last.time, end));
	}

	/** Remembers the last row. */
	keep(state: TimeWeightedState<S>, args: readonly Column[], row: number): void {
		state.last = { value: args[0]!.get(row), time: BigInt(args[1]!.get(row) as number) };
		if (args.length === 3) state.end = BigInt(args[2]!.get(row) as number);
	}

	bind(args: readonly Column[]): RowStep<TimeWeightedState<S>> {
		const times = args[1] as ColumnVector;
		return (state, row) => {
			const time = BigInt(times.get(row) as number);
			state.start ??= time;
			this.close(state, time);
			this.keep(state, args, row);
		};
	}

	merge(state: TimeWeightedState<S>, other: TimeWeightedState<S>): void {
		if (state.last && other.start !== undefined && state.last.time < other.start) this.close(state, other.start);
		else if (other.last && state.start !== undefined && other.last.time < state.start)
			this.#addOne(state.nested, other.last.value, duration(other.last.time, state.start));
		this.nested.merge(state.nested, other.nested);
		if (other.start !== undefined && (state.start === undefined || other.start < state.start)) state.start = other.start;
		if (takesLast(state, other)) {
			state.last = other.last;
			state.end = other.end;
		} else state.end ??= other.end;
	}

	result(state: TimeWeightedState<S>, output: ColumnBuilder): void {
		const { nested, last, end } = state;
		if (!last || end === undefined) {
			this.nested.result(nested, output);
			return;
		}
		const complete = this.nested.create();
		this.nested.merge(complete, nested);
		this.#addOne(complete, last.value, duration(last.time, end));
		this.nested.result(complete, output);
	}

	serialize({ last, start, end, nested }: TimeWeightedState<S>, output: ByteWriter): void {
		const times = this.#times;
		const number = this.argumentTypes[1]!.id === "datetime64" ? (time: bigint): Value => time : Number;
		output.u8(last ? 1 : 0);
		if (last) {
			this.#values.write(last.value, output);
			times.write(number(last.time), output);
		}
		for (const time of [start, end]) {
			output.u8(time === undefined ? 0 : 1);
			if (time !== undefined) times.write(number(time), output);
		}
		this.nested.serialize(nested, output);
	}

	deserialize(input: ByteReader): TimeWeightedState<S> {
		const time = (): bigint => BigInt(this.#times.read(input) as number);
		const last = input.u8() !== 0 ? { value: this.#values.read(input), time: time() } : undefined;
		const start = input.u8() !== 0 ? time() : undefined;
		const end = input.u8() !== 0 ? time() : undefined;
		return { last, start, end, nested: this.nested.deserialize(input) };
	}

	override clone(state: TimeWeightedState<S>): TimeWeightedState<S> {
		return { ...state, nested: this.nested.clone(state.nested) };
	}

	override createGroups(): GroupedStates<TimeWeightedState<S>> {
		return new TimeWeightedStates(this);
	}
}

/** Whether the last value of `other` is the later one. */
function takesLast<S>(state: TimeWeightedState<S>, other: TimeWeightedState<S>): boolean {
	if (!other.last) return false;
	if (!state.last || other.last.time > state.last.time) return true;
	if (other.last.time < state.last.time) return false;
	if (other.start === undefined || state.start === undefined) return other.start !== undefined && state.start === undefined;
	return other.start > state.start;
}

/** Rows of one group go to the function inside all at once. */
class TimeWeightedStates<S> extends BoundStates<TimeWeightedState<S>> implements MaskedStates<TimeWeightedState<S>> {
	readonly #function: TimeWeightedFunction<S>;

	constructor(aggregate: TimeWeightedFunction<S>) {
		super(aggregate);
		this.#function = aggregate;
	}

	override addToOne(group: number, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		if (end - start <= 1 || delta) {
			super.addToOne(group, args, start, end, delta);
			return;
		}
		const { nested } = this.#function;
		const state = this.states[group]!;
		const times: bigint[] = [];
		for (let row = start; row < end; row++) times.push(BigInt(args[1]!.get(row) as number));
		const weights: bigint[] = [];
		for (let i = 1; i < times.length; i++) weights.push(duration(times[i - 1]!, times[i]!));
		state.start ??= times[0]!;
		this.#function.close(state, times[0]!);
		const groups = nestedGroups(nested);
		groups.ensure(1);
		groups.merge(0, state.nested);
		groups.addToOne(0, [args[0]!.slice(start, end - 1), this.#function.weights(weights)], 0, weights.length);
		state.nested = groups.get(0);
		this.#function.keep(state, args, end - 1);
	}
}

const DECIMAL_FIELDS: Record<string, number> = { decimal32: 19, decimal64: 20, decimal128: 21, decimal256: 23 };
const WIDE_FIELDS: Record<string, number> = { uint128: 4, int128: 5, uint256: 24, int256: 25 };

/** Numbers as Proton writes a `Field`: a byte for the kind and the value. */
class FieldCodec {
	readonly #type: DataType;
	readonly #codec: ValueCodec;

	constructor(type: DataType) {
		this.#type = type;
		this.#codec = valueCodec(type);
	}

	write(value: Value, output: ByteWriter): void {
		const { id } = this.#type;
		if (isDecimal(this.#type)) {
			output.u8(DECIMAL_FIELDS[id]!);
			this.#codec.write(value, output);
			// the scale is not known here
			output.varUInt(0);
		} else if (id in WIDE_FIELDS) {
			output.u8(WIDE_FIELDS[id]!);
			this.#codec.write(value, output);
		} else if (id.startsWith("float")) {
			output.u8(3);
			output.f64(value as number);
		} else if (id.startsWith("uint")) {
			output.u8(1);
			output.varUInt(value as number | bigint);
		} else {
			output.u8(2);
			const signed = BigInt(value as number | bigint);
			output.varUInt(BigInt.asUintN(64, (signed << 1n) ^ (signed >> 63n)));
		}
	}

	read(input: ByteReader): Value {
		const { id } = this.#type;
		const kind = input.u8();
		if (kind === 3) return input.f64();
		if (kind === 1 || kind === 2) {
			let value = input.varUInt64();
			if (kind === 2) value = (value >> 1n) ^ -(value & 1n);
			return id.endsWith("64") ? value : Number(value);
		}
		const value = this.#codec.read(input);
		if (isDecimal(this.#type)) input.varUInt();
		return value;
	}
}
