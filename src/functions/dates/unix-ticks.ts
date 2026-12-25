import { ColumnVector } from "../../columns/index.ts";
import { ticksPerSecond } from "../../common/date-text.ts";
import { DbError } from "../../common/errors.ts";
import { DateTime64Type, isDateTime64, isInteger, types } from "../../types/index.ts";
import { columnName, convertNumbers } from "../core/convert-numbers.ts";
import { register } from "../core/define.ts";
import type { FunctionDefinition } from "../function.ts";
import { resultZone } from "./moments.ts";

const largest = 2n ** 63n - 1n;
const smallest = -(2n ** 63n);

/** Ticks with another number of digits, cut towards 1970. */
function rescale(ticks: BigInt64Array, words: Int32Array, from: number, to: number, name: string): BigInt64Array {
	const result = new BigInt64Array(ticks.length);
	const resultWords = new Int32Array(result.buffer);
	const factor = ticksPerSecond[Math.abs(from - to) as 0]!;
	const bigFactor = BigInt(factor);
	const isFiner = to > from;
	// Up to here the numbers and what comes of them are exact as floats.
	const limit = isFiner ? Number.MAX_SAFE_INTEGER / factor : Number.MAX_SAFE_INTEGER;
	for (let row = 0; row < ticks.length; row++) {
		const value = words[2 * row + 1]! * 0x1_0000_0000 + (words[2 * row]! >>> 0);
		if (value <= limit && value >= -limit) {
			const scaled = isFiner ? value * factor : Math.trunc(value / factor);
			resultWords[2 * row] = scaled;
			resultWords[2 * row + 1] = Math.floor(scaled / 0x1_0000_0000);
		} else if (isFiner) {
			const scaled = ticks[row]! * bigFactor;
			if (scaled > largest || scaled < smallest) throw new DbError("DECIMAL_OVERFLOW", `decimal overflow in ${name}`);
			result[row] = scaled;
		} else result[row] = ticks[row]! / bigFactor;
	}
	return result;
}

function toUnixTicks(unit: string, scale: number): FunctionDefinition {
	const name = `to_unix_timestamp64_${unit}`;
	return {
		name,
		arity: 1,
		dynamicResult: types.int64,
		returnType([time]) {
			if (isDateTime64(time!.type)) return types.int64;
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `The only argument for function ${name} must be datetime64`);
		},
		execute([time]) {
			const column = time!.column.full() as ColumnVector;
			const own = (time!.type as DateTime64Type).scale;
			return own === scale ? column : new ColumnVector("i64", rescale(column.data as BigInt64Array, column.words, own, scale, name));
		},
	};
}

function fromUnixTicks(unit: string, scale: number): FunctionDefinition {
	const name = `from_unix_timestamp64_${unit}`;
	return {
		name,
		returnType(args) {
			if (args.length < 1 || args.length > 2) {
				throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `Function ${name} takes one or two arguments`);
			}
			if (!isInteger(args[0]!.type) && args[0]!.type.id !== "bool") {
				throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `The first argument for function ${name} must be integer`);
			}
			return new DateTime64Type(scale, args.length === 2 ? resultZone(args, 1) : "");
		},
		execute([ticks], _type, rows) {
			const { column, type } = ticks!;
			if (/(128|256)$/.test(type.id)) {
				throw new DbError("ILLEGAL_COLUMN", `Illegal column ${columnName(column, type)} of first argument of function ${name}`);
			}
			return convertNumbers(column.full(), "i64", rows);
		},
	};
}

const scales = { milli: 3, micro: 6, nano: 9 };
register(...Object.entries(scales).flatMap(([unit, scale]) => [toUnixTicks(unit, scale), fromUnixTicks(unit, scale)]));
