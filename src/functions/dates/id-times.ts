/** Times in identifiers that start with the time at which they were made: ULIDs, UUIDs of version 7 and the "snowflakes" of Twitter. */
import { ColumnVector, type ColumnWide } from "../../columns/index.ts";
import { bytesToString } from "../../common/bstr.ts";
import { ticksPerSecond } from "../../common/date-text.ts";
import { DbError } from "../../common/errors.ts";
import { DateTime64Type, DateTimeType, FixedStringType, types } from "../../types/index.ts";
import { textsOf } from "../core/convert-text.ts";
import { register } from "../core/define.ts";
import type { ArgumentInfo, FunctionContext, FunctionDefinition } from "../function.ts";
import { putTicks, resultZone } from "./moments.ts";

/** Milliseconds, in the time zone of the second argument if there is one. */
function millisecondsType(name: string, args: readonly ArgumentInfo[]): DateTime64Type {
	if (args.length === 1) return new DateTime64Type(3);
	const zone = resultZone(args, 1);
	if (zone !== "") return new DateTime64Type(3, zone);
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Function ${name} supports a 2nd argument (optional) that must be a valid time zone`);
}

function checkCount(name: string, args: readonly ArgumentInfo[]): void {
	if (args.length === 1 || args.length === 2) return;
	throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `Wrong number of arguments for function ${name}: should be 1 or 2`);
}

const ulidLength = 26;
/** What a character stands for in a ULID, by its code. 255 if it is none of them. */
const ulidDigits = new Uint8Array(256).fill(255);
for (const [i, letter] of [..."0123456789ABCDEFGHJKMNPQRSTVWXYZ"].entries()) {
	ulidDigits[letter.charCodeAt(0)] = i;
	ulidDigits[letter.toLowerCase().charCodeAt(0)] = i;
}
for (const letter of "Oo") ulidDigits[letter.charCodeAt(0)] = 0;
for (const letter of "IiLl") ulidDigits[letter.charCodeAt(0)] = 1;

function ulidTime(chars: Uint8Array, start: number): number {
	let isValid = ulidDigits[chars[start]!]! <= 7;
	for (let i = 0; i < ulidLength; i++) isValid &&= ulidDigits[chars[start + i]!]! !== 255;
	if (!isValid) throw new DbError("BAD_ARGUMENTS", `Cannot parse ULID ${bytesToString(chars, start, start + ulidLength)}`);
	// The first ten characters with 5 bits each are the time.
	let time = 0;
	for (let i = 0; i < 10; i++) time = time * 32 + ulidDigits[chars[start + i]!]!;
	return time;
}

const ulidStringToDateTime: FunctionDefinition = {
	name: "ulid_string_to_datetime",
	category: "ULID",
	returnType(args) {
		const name = "ulid_string_to_datetime";
		checkCount(name, args);
		const { type } = args[0]!;
		if (type.id !== "string" && !(type instanceof FixedStringType && type.width === ulidLength)) {
			const message = `Illegal type ${type.name} of argument of function ${name}. Must be string or fixed_string(26)`;
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
		}
		return millisecondsType(name, args);
	},
	execute([id], _type, rows) {
		const { chars, start, end } = textsOf(id!.column.full());
		const result = new ColumnVector("i64", new BigInt64Array(rows));
		const { words } = result;
		for (let row = 0; row < rows; row++) {
			const from = start(row);
			if (end(row) - from !== ulidLength) {
				const message = `Illegal column ${id!.name} of argument of function ulid_string_to_datetime, ULID must be 26 characters long`;
				throw new DbError("ILLEGAL_COLUMN", message);
			}
			putTicks(words, row, 0, ulidTime(chars, from), 1);
		}
		return result;
	},
};

const uuidv7ToDateTime: FunctionDefinition = {
	name: "uuidv7_to_datetime",
	anyCase: false,
	category: "UUID",
	returnType(args) {
		const name = "uuidv7_to_datetime";
		checkCount(name, args);
		const { type } = args[0]!;
		if (type.id !== "uuid") {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${type.name} of first argument of function ${name}, expected UUID`);
		}
		return millisecondsType(name, args);
	},
	execute([id], _type, rows) {
		const { data } = id!.column.full() as ColumnWide;
		// The first two of the four words of 32 bits are the first half of the text, the lower one first. The time is its first 48 bits.
		const halves = new Uint32Array(data.buffer, data.byteOffset, data.length * 2);
		const result = new ColumnVector("i64", new BigInt64Array(rows));
		const { words } = result;
		for (let row = 0; row < rows; row++) {
			const low = halves[4 * row]!;
			if ((low & 0xf000) === 0x7000) putTicks(words, row, 0, halves[4 * row + 1]! * 0x1_0000 + (low >>> 16), 1);
		}
		return result;
	},
};

/** Milliseconds since 1970 from which snowflakes count. */
const snowflakeEpoch = 1288834974657n;
/** Bits below the time. */
const snowflakeShift = 22n;

function checkSnowflakes(name: string, { settings }: FunctionContext): void {
	if (settings.bool("allow_deprecated_snowflake_conversion_functions")) return;
	const wanted = name.includes("64") ? "true" : "'true'";
	throw new DbError(
		"DEPRECATED_FUNCTION",
		`Function ${name} is deprecated, to enable it set setting 'allow_deprecated_snowflake_conversion_functions' to ${wanted}`,
	);
}

/** Numbers that do not fit become the smallest one, as when a processor makes them from a float. */
const toInt64 = (value: number) => (value >= -(2 ** 63) && value < 2 ** 63 ? BigInt(Math.trunc(value)) : -(2n ** 63n));

function toSnowflake(name: string, millisecondsOf: (column: ColumnVector, row: number, scale: number) => bigint): FunctionDefinition {
	return {
		name,
		arity: 1,
		dynamicResult: types.int64,
		returnType: () => types.int64,
		execute([time], _type, rows, context) {
			checkSnowflakes(name, context);
			const { column, type } = time!;
			if (type.id !== (name.includes("64") ? "datetime64" : "datetime") && !(type.id === "uint32" && !name.includes("64"))) {
				throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${type.name} of argument of function ${name}`);
			}
			const times = column.full() as ColumnVector;
			const scale = type instanceof DateTime64Type ? type.scale : 0;
			return new ColumnVector(
				"i64",
				BigInt64Array.from({ length: rows }, (_, row) => BigInt.asIntN(64, millisecondsOf(times, row, scale) << snowflakeShift)),
			);
		},
	};
}

function fromSnowflake(name: string, perResult: bigint): FunctionDefinition {
	return {
		name,
		returnType(args) {
			if (args.length === 0) {
				throw new DbError(
					"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
					`Number of arguments for function ${name} doesn't match: passed 0, should be 1 or 2`,
				);
			}
			const zone = args.length === 2 ? resultZone(args, 1) : "";
			return perResult === 1n ? new DateTime64Type(3, zone) : new DateTimeType(zone);
		},
		execute([id], _type, rows, context) {
			checkSnowflakes(name, context);
			const { column, type } = id!;
			if (type.id !== "int64") throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal argument for function ${name}`);
			const ids = (column.full() as ColumnVector).data as BigInt64Array;
			const timeOf = (row: number) => BigInt.asUintN(64, (ids[row]! >> snowflakeShift) + snowflakeEpoch) / perResult;
			if (perResult === 1n) {
				return new ColumnVector(
					"i64",
					BigInt64Array.from({ length: rows }, (_, row) => timeOf(row)),
				);
			}
			return new ColumnVector(
				"u32",
				Uint32Array.from({ length: rows }, (_, row) => Number(BigInt.asUintN(32, timeOf(row)))),
			);
		},
	};
}

register(
	ulidStringToDateTime,
	uuidv7ToDateTime,
	toSnowflake("dateTimeToSnowflake", ({ data }, row) => BigInt(data[row]!) * 1000n - snowflakeEpoch),
	toSnowflake("dateTime64ToSnowflake", ({ data }, row, scale) => {
		// Proton computes with floats here, and the last bits show it.
		return toInt64(Number(data[row]!) * (1000 / ticksPerSecond[scale]!) - Number(snowflakeEpoch));
	}),
	fromSnowflake("snowflakeToDateTime", 1000n),
	fromSnowflake("snowflakeToDateTime64", 1n),
);
