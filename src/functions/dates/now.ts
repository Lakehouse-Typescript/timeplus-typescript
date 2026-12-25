import { type Column, ColumnConst, ColumnVector } from "../../columns/index.ts";
import { ticksPerSecond } from "../../common/date-text.ts";
import { epochIndex } from "../../common/days.ts";
import { DbError } from "../../common/errors.ts";
import { DateTime64Type, DateTimeType, isStringOrFixedString, types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import { type ArgumentInfo, constantValue, type FunctionContext, type FunctionDefinition } from "../function.ts";
import { isWholeNumber, resultZone, typeZone } from "./moments.ts";

/** Nanoseconds since 1970, as exact as the clock is. */
export function currentNanoseconds(): bigint {
	const milliseconds = performance.timeOrigin + performance.now();
	const whole = Math.floor(milliseconds);
	return BigInt(whole) * 1_000_000n + BigInt(Math.floor((milliseconds - whole) * 1e6));
}

const wholeSeconds = (nanoseconds: bigint): number => Number(nanoseconds / 1_000_000_000n);

/** The type `datetime` with the time zone that the only argument gives. */
function timeInZone(name: string, args: readonly ArgumentInfo[]): DateTimeType {
	if (args.length > 1) {
		throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `Arguments size of function ${name} should be 0 or 1`);
	}
	if (args.length === 0) return new DateTimeType();
	if (!isStringOrFixedString(args[0]!.type)) {
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Arguments of function ${name} should be string or fixed_string`);
	}
	return new DateTimeType(resultZone(args, 0));
}

function time64InZone(name: string, args: readonly ArgumentInfo[]): DateTime64Type {
	if (args.length > 2) {
		throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `Arguments size of function ${name} should be 0, or 1, or 2`);
	}
	const [scaleArgument] = args;
	if (!scaleArgument) return new DateTime64Type(3);
	const scale = constantValue(scaleArgument);
	if (!isWholeNumber(scaleArgument.type) || scale === undefined) {
		const message = `Illegal type ${scaleArgument.type.name} of 0 argument of function ${name}. Expected const integer.`;
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
	}
	// A number below 0 counts as a large one with as many bits.
	const bits = Math.min(32, Number(/\d+$/.exec(scaleArgument.type.id)?.[0] ?? 8));
	return new DateTime64Type(Number(BigInt.asUintN(bits, BigInt(scale as number | bigint))), args.length === 2 ? resultZone(args, 1) : "");
}

const constantTime = (seconds: number, rows: number) => new ColumnConst(new ColumnVector("u32", Uint32Array.of(seconds)), rows);

function constantTicks(nanoseconds: bigint, { scale }: DateTime64Type, rows: number): Column {
	const ticks = nanoseconds / BigInt(ticksPerSecond[9 - scale]!);
	return new ColumnConst(new ColumnVector("i64", BigInt64Array.of(ticks)), rows);
}

/** The time of the clock in each of `rows` rows. */
export const clockColumn = (type: DateTime64Type, rows: number): Column => constantTicks(currentNanoseconds(), type, rows).full();

/** The day `later` days after the one in which the query started. */
function constantDay(context: FunctionContext, later: number, rows: number): Column {
	const day = typeZone(undefined).dayAt(wholeSeconds(context.queryStart)) - epochIndex + later;
	return new ColumnConst(new ColumnVector("u16", Uint16Array.of(day)), rows);
}

/** Functions of the start of the query give the same value for all of it. */
const ofQuery: readonly FunctionDefinition[] = [
	{
		name: "now",
		ownNulls: true,
		ownLowCardinality: true,
		returnType: (args) => timeInZone("now", args),
		execute: (_args, _type, rows, context) => constantTime(wholeSeconds(context.queryStart), rows),
	},
	{
		name: "now64",
		returnType: (args) => time64InZone("now64", args),
		execute: (_args, type, rows, context) => constantTicks(context.queryStart, type as DateTime64Type, rows),
	},
	{
		name: "utc_timestamp",
		arity: 0,
		category: "Dates and Times",
		returnType: () => new DateTimeType("UTC"),
		execute: (_args, _type, rows, context) => constantTime(wholeSeconds(context.queryStart), rows),
	},
	{
		name: "today",
		arity: 0,
		returnType: () => types.date,
		execute: (_args, _type, rows, context) => constantDay(context, 0, rows),
	},
	{
		name: "yesterday",
		arity: 0,
		returnType: () => types.date,
		execute: (_args, _type, rows, context) => constantDay(context, -1, rows),
	},
];

/** Functions of the clock give another value for each block. Their columns are not constant, or else a filter would be computed only once. */
const ofBlock: readonly FunctionDefinition[] = [
	{
		name: "now_in_block",
		returnType: (args) => timeInZone("now_in_block", args),
		execute: (_args, _type, rows) => constantTime(wholeSeconds(currentNanoseconds()), rows).full(),
	},
	{
		name: "__streaming_now",
		foldable: false,
		returnType: (args) => timeInZone("__streaming_now", args),
		execute: (_args, _type, rows) => constantTime(wholeSeconds(currentNanoseconds()), rows).full(),
	},
	{
		name: "__streaming_now64",
		foldable: false,
		returnType: (args) => time64InZone("__streaming_now64", args),
		execute: (_args, type, rows) => clockColumn(type as DateTime64Type, rows),
	},
];

const earliestTimestamp: FunctionDefinition = {
	name: "earliest_timestamp",
	aliases: ["earliest_ts"],
	returnType: (args) => timeInZone("earliest_timestamp", args),
	execute: (_args, _type, rows) => constantTime(0, rows),
};

register(
	...ofQuery.map((definition) => ({ ...definition, deterministic: false })),
	...ofBlock.map((definition) => ({ ...definition, deterministic: false, deterministicInQuery: false, ownConstants: true })),
	earliestTimestamp,
);
