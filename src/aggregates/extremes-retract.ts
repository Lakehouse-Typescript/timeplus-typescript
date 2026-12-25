/** `min`, `max`, `arg_min` and `arg_max` for changelogs. They keep more values than the best one, so that rows can go away again. */
import type { Column, ColumnBuilder, Value } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import type { DataType } from "../types/index.ts";
import type { AggregateFunction } from "./aggregate-function.ts";
import { CountedArgumentMap, CountedMap } from "./counted-map.ts";
import { notComparable } from "./extremes.ts";
import { BoundAggregate, type Call, defineAggregate, type NullOptions, noParameters, type RowStep, twoArguments } from "./support.ts";
import { type ValueCodec, valueCodec } from "./value-codec.ts";

function zigzag(value: number): number {
	return value * 2;
}

/** How many values are kept (`retract_max`). */
const mostValues = ({ settings }: Call): number => settings?.number("retract_max") ?? 10000;

class RetractableExtreme extends BoundAggregate<CountedMap<Value>> {
	readonly resultType: DataType;
	readonly #limit: number;
	readonly #codec: ValueCodec;
	readonly #compare: (a: Value, b: Value) => number;

	constructor(choice: "min" | "max", type: DataType, limit: number) {
		super(choice, [type]);
		this.resultType = type;
		this.#limit = limit;
		this.#codec = valueCodec(type);
		const { compare } = this.#codec;
		this.#compare = choice === "min" ? compare : (a, b) => compare(b, a);
	}

	create(): CountedMap<Value> {
		return new CountedMap(this.#limit, this.#compare);
	}

	bind(args: readonly Column[]): RowStep<CountedMap<Value>> {
		const [column] = args as [Column];
		return (state, row) => state.add(column.get(row));
	}

	override bindNegate(args: readonly Column[]): RowStep<CountedMap<Value>> {
		const [column] = args as [Column];
		return (state, row) => state.remove(column.get(row));
	}

	merge(state: CountedMap<Value>, other: CountedMap<Value>): void {
		state.merge(other);
	}

	result(state: CountedMap<Value>, output: ColumnBuilder): void {
		if (state.size > 0) output.append(state.keys[0]!);
		else output.appendDefault();
	}

	serialize(state: CountedMap<Value>, output: ByteWriter): void {
		output.varUInt(zigzag(state.size));
		for (let i = 0; i < state.size; i++) {
			this.#codec.write(state.keys[i]!, output);
			output.varUInt(state.counts[i]!);
		}
	}

	deserialize(input: ByteReader): CountedMap<Value> {
		const state = this.create();
		const size = input.varUInt() / 2;
		state.limit = Math.max(size, state.limit);
		for (let i = 0; i < size; i++) state.insert(this.#codec.read(input), input.varUInt());
		return state;
	}

	override clone(state: CountedMap<Value>): CountedMap<Value> {
		return state.clone();
	}
}

type ArgumentMap = CountedArgumentMap<Value, Value>;

class RetractableArgument extends BoundAggregate<ArgumentMap> {
	readonly resultType: DataType;
	readonly choice: "min" | "max";
	readonly #limit: number;
	readonly #argument: ValueCodec;
	readonly #value: ValueCodec;

	constructor(choice: "min" | "max", argument: DataType, value: DataType, limit: number) {
		super(`arg_${choice}`, [argument, value]);
		if (!argument.isComparable) notComparable(argument, "first argument", this.name);
		if (!value.isComparable) notComparable(value, "second argument", this.name);
		this.choice = choice;
		this.resultType = argument;
		this.#limit = limit;
		this.#argument = valueCodec(argument);
		this.#value = valueCodec(value);
	}

	override withNulls({ argumentTypes }: NullOptions): AggregateFunction | undefined {
		const [argument, value] = argumentTypes as [DataType, DataType];
		if (argument.id !== "nullable") return undefined;
		return new RetractableArgument(this.choice, argument, value, this.#limit) as AggregateFunction;
	}

	create(): ArgumentMap {
		return new CountedArgumentMap(this.#limit, this.choice === "max", this.#value.compare, this.#argument.equals);
	}

	bind(args: readonly Column[]): RowStep<ArgumentMap> {
		const [argument, value] = args as [Column, Column];
		return (state, row) => state.add(value.get(row), argument.get(row));
	}

	override bindNegate(args: readonly Column[]): RowStep<ArgumentMap> {
		const [argument, value] = args as [Column, Column];
		return (state, row) => state.remove(value.get(row), argument.get(row));
	}

	merge(state: ArgumentMap, other: ArgumentMap): void {
		state.merge(other);
	}

	result(state: ArgumentMap, output: ColumnBuilder): void {
		if (state.size > 0) output.append(state.first()!);
		else output.appendDefault();
	}

	serialize(state: ArgumentMap, output: ByteWriter): void {
		output.varUInt(zigzag(state.size));
		for (const [i, value] of state.values.entries()) {
			this.#value.write(value, output);
			const entries = state.entries[i]!;
			output.varUInt(entries.length);
			for (const { argument, count } of entries) {
				this.#argument.write(argument, output);
				output.varUInt(count);
			}
		}
	}

	deserialize(input: ByteReader): ArgumentMap {
		const state = this.create();
		// The size counts pairs, but Proton takes it for the number of values.
		const size = input.varUInt() / 2;
		state.limit = Math.max(size, state.limit);
		for (let i = 0; i < size; i++) {
			const value = this.#value.read(input);
			const count = input.varUInt();
			for (let j = 0; j < count; j++) state.insert(value, this.#argument.read(input), input.varUInt());
		}
		return state;
	}

	override clone(state: ArgumentMap): ArgumentMap {
		return state.clone();
	}
}

export function registerRetractableExtremes(): void {
	for (const choice of ["min", "max"] as const) {
		defineAggregate(`__${choice}_retract`, (call) => {
			noParameters(call);
			const [type] = twoArguments(call);
			if (!type.isComparable) notComparable(type, "argument", choice);
			return new RetractableExtreme(choice, type, mostValues(call));
		});
		defineAggregate(
			`__arg_${choice}_retract`,
			(call) => {
				noParameters(call);
				if (call.types.length < 2) twoArguments(call);
				const [argument, value] = call.types as [DataType, DataType];
				return new RetractableArgument(choice, argument, value, mostValues(call));
			},
			{ dependsOnOrder: true },
		);
	}
}

