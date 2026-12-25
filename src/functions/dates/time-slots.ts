import { type Column, ColumnArray, ColumnVector } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { ArrayType, type DataType, DateTime64Type, DateTimeType, isDateTime, isDateTime64, isDecimal } from "../../types/index.ts";
import { dataOf, register } from "../core/define.ts";
import { type Argument, constantValue, type FunctionDefinition } from "../function.ts";
import { resultZone } from "./moments.ts";

const isDecimal64 = (type: DataType) => isDecimal(type) && type.kind === "i64";
const unsignedTypes = new Set(["bool", "uint8", "uint16", "uint32", "uint64"]);

function wrongType(type: DataType, which: string, what: string): never {
	const message = `Illegal type ${type.name} of ${which} argument of function time_slots. Must be ${what}.`;
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
}

/** Values of a column, and what to multiply the row with to find its value: 0 for a constant. */
function valuesOf<T>(column: Column): readonly [data: T, step: number] {
	return [(dataOf(column) as ColumnVector).data as T, column.isConst ? 0 : 1];
}

/** Collects values for arrays of numbers of 32 or 64 bits. */
function growing<T extends Uint32Array | BigInt64Array>(values: T): { push(value: T[number]): void; finish(): T; readonly size: number } {
	let data = values;
	let size = 0;
	return {
		push(value) {
			if (size === data.length) {
				const grown = new (data.constructor as new (length: number) => T)(size * 2);
				grown.set(data as never);
				data = grown;
			}
			data[size++] = value;
		},
		finish: () => data.slice(0, size) as T,
		get size() {
			return size;
		},
	};
}

function slots(args: readonly Argument[], rows: number): ColumnArray {
	const [starts, startStep] = valuesOf<Uint32Array>(args[0]!.column);
	const [durations, durationStep] = valuesOf<Uint32Array>(args[1]!.column);
	const width = args[2] ? Number(BigInt.asUintN(32, BigInt(constantValue(args[2]) as number | bigint))) : 1800;
	if (width === 0) mustBePositive();
	const result = growing(new Uint32Array(Math.max(rows, 16)));
	const offsets = new Uint32Array(rows + 1);
	for (let row = 0; row < rows; row++) {
		const start = starts[row * startStep]!;
		const end = Math.floor(((start + durations[row * durationStep]!) >>> 0) / width);
		for (let slot = Math.floor(start / width); slot <= end; slot++) result.push(slot * width);
		offsets[row + 1] = result.size;
	}
	return new ColumnArray(offsets, new ColumnVector("u32", result.finish()));
}

function mustBePositive(): never {
	throw new DbError("ILLEGAL_COLUMN", "Third argument for function time_slots must be greater than zero");
}

/** Works with as many digits as the most exact argument has. */
function slots64(args: readonly Argument[], rows: number): ColumnArray {
	const [starts, startStep] = valuesOf<BigInt64Array>(args[0]!.column);
	const [durations, durationStep] = valuesOf<BigInt64Array>(args[1]!.column);
	const scales = [0, 1, 2].map((i) => (args[i] ? (args[i].type as DateTime64Type).scale : 0));
	const most = Math.max(...scales);
	const [ofStart, ofDuration, ofWidth] = scales.map((scale) => 10n ** BigInt(most - scale)) as [bigint, bigint, bigint];
	const wrap = (value: bigint) => BigInt.asIntN(64, value);
	const given = args[2] ? (constantValue(args[2]) as bigint) : 1800n;
	if (given <= 0n) mustBePositive();
	const width = wrap(given * wrap(ofWidth));
	if (width === 0n) throw new DbError("BAD_ARGUMENTS", "Time slot size cannot be zero");
	const result = growing(new BigInt64Array(Math.max(rows, 16)));
	const offsets = new Uint32Array(rows + 1);
	for (let row = 0; row < rows; row++) {
		const start = wrap(starts[row * startStep]! * ofStart);
		const end = wrap(start + durations[row * durationStep]! * ofDuration) / width;
		for (let slot = start / width; slot <= end; slot++) result.push(slot * width);
		offsets[row + 1] = result.size;
	}
	return new ColumnArray(offsets, new ColumnVector("i64", result.finish()));
}

/** The starts of all slots, of half an hour if nothing else is given, that a stretch of time touches. */
const timeSlots: FunctionDefinition = {
	name: "time_slots",
	constantArguments: [2],
	returnType(args) {
		if (args.length !== 2 && args.length !== 3) {
			throw new DbError(
				"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
				`Number of arguments for function time_slots doesn't match: passed ${args.length}, should be 2 or 3`,
			);
		}
		const [start, duration, width] = args.map(({ type }) => type) as [DataType, DataType, DataType | undefined];
		if (isDateTime(start)) {
			if (duration.id !== "uint32") wrongType(duration, "second", "uint32 when first argument is DateTime");
			if (width && !unsignedTypes.has(width.id)) wrongType(width, "third", "uint32 when first argument is dateTime");
			return new ArrayType(new DateTimeType(resultZone(args, 3)));
		}
		if (!isDateTime64(start)) wrongType(start, "first", "dateTime or datetime64");
		if (!isDecimal64(duration)) wrongType(duration, "second", "decimal64 when first argument is datetime64");
		if (width && !isDecimal64(width)) wrongType(width, "third", "decimal64 when first argument is dateTime64");
		return new ArrayType(new DateTime64Type(Math.max(start.scale, (duration as DateTime64Type).scale), resultZone(args, 3)));
	},
	execute: (args, _type, rows) => (isDateTime(args[0]!.type) ? slots(args, rows) : slots64(args, rows)),
};

register(timeSlots);
