/** Runs aggregate functions on a few rows and gives type, value and state as Proton shows them. */
import { type AggregateFunction, type AggregateFunctionType, createGroups } from "../../src/aggregates/index.ts";
import type { Column, Value } from "../../src/columns/index.ts";
import { ByteReader, ByteWriter } from "../../src/common/bytes.ts";
import { Settings } from "../../src/common/settings.ts";
import { formatSettingsFrom } from "../../src/serialization/format-settings.ts";
import { getSerialization } from "../../src/serialization/index.ts";
import { ArrayType, type DataType, NullableType, parseType, TupleType } from "../../src/types/index.ts";

const format = formatSettingsFrom(new Settings());

/** Integers can be given as plain numbers for types of any size. */
function valueOf(type: DataType, value: Value): Value {
	if (value === null) return null;
	if (type instanceof NullableType) return valueOf(type.nested, value);
	if (type instanceof ArrayType) return (value as Value[]).map((one) => valueOf(type.nested, one));
	if (type instanceof TupleType) return type.elements.map((element, i) => valueOf(element, (value as Value[])[i]!));
	return typeof value === "number" && /^(u?int(64|128|256)|decimal(64|128|256)|datetime64)$/.test(type.id) ? BigInt(value) : value;
}

export function columnOf(type: DataType, values: readonly Value[]): Column {
	return type.columnOf(values.map((value) => valueOf(type, value)));
}

export function textOf(type: DataType, column: Column, row = 0): string {
	const output = new ByteWriter();
	getSerialization(type).writeText("escaped", column, row, output, format);
	return new TextDecoder().decode(output.view());
}

const hexOf = (bytes: Uint8Array): string =>
	Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"))
		.join("")
		.toUpperCase();

export function stateOf<S>(aggregate: AggregateFunction<S>, state: S): string {
	const output = new ByteWriter();
	aggregate.serialize(state, output);
	return hexOf(output.view());
}

/** `quantile(0.5)`, types of the arguments and their values. */
export type Sample = readonly [call: string, types: readonly string[], ...columns: (readonly Value[])[]];

export function functionOf([call, types]: Sample): AggregateFunction {
	return (parseType(`aggregate_function(${[call, ...types].join(", ")})`) as AggregateFunctionType).function;
}

/** Type, value and state for all rows together. */
export function run(sample: Sample): { type: string; value: string; state: string } {
	const aggregate = functionOf(sample);
	const [, , ...values] = sample;
	const columns = values.map((list, i) => columnOf(aggregate.argumentTypes[i]!, list));
	const rows = values[0]?.length ?? 0;
	const states = createGroups(aggregate);
	states.addToOne(0, columns, 0, rows);
	const state = stateOf(aggregate, states.get(0));
	return { type: aggregate.resultType.name, value: textOf(aggregate.resultType, states.results(new Uint32Array(1))), state };
}

/** The value after rows were added one by one, in groups, and in two parts that are merged as bytes, alone and in groups. */
export function runOtherwise(sample: Sample): string[] {
	const aggregate = functionOf(sample);
	const [, , ...values] = sample;
	const columns = values.map((list, i) => columnOf(aggregate.argumentTypes[i]!, list));
	const rows = values[0]?.length ?? 0;
	const { resultType } = aggregate;
	const resultOf = (state: unknown): string => {
		const output = resultType.builder(1);
		aggregate.result(state, output);
		return textOf(resultType, output.finish());
	};
	const single = aggregate.create();
	for (let row = 0; row < rows; row++) aggregate.add(single, columns, row);
	const groups = createGroups(aggregate);
	groups.ensure(3);
	groups.add(new Uint32Array(rows).fill(2), columns, 0, rows);
	const parts = [aggregate.create(), aggregate.create()] as const;
	for (let row = 0; row < rows; row++) aggregate.add(parts[row * 2 < rows ? 0 : 1], columns, row);
	const copyOf = (part: unknown): unknown => {
		const output = new ByteWriter();
		aggregate.serialize(part, output);
		return aggregate.deserialize(new ByteReader(output.view()));
	};
	for (const part of parts) groups.merge(1, copyOf(part));
	const both = copyOf(parts[0]);
	aggregate.merge(both, copyOf(parts[1]));
	const [merged, whole] = [1, 2].map((group) => textOf(resultType, groups.results(Uint32Array.of(group))));
	return [resultOf(single), whole!, resultOf(both), merged!];
}
