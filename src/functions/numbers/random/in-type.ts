/** `random_in_type('float64', 5, x -> x / 2)`: values made from random whole numbers below a limit. */
import {
	allocateVector,
	type Column,
	ColumnFixedString,
	ColumnString,
	ColumnVector,
	type VectorKind,
	type WideKind,
} from "../../../columns/index.ts";
import { DbError } from "../../../common/errors.ts";
import { type DataType, FunctionType, isDateTime64, isDecimal, parseType, types } from "../../../types/index.ts";
import { register } from "../../core/define.ts";
import { columnTypeName } from "../../core/structure.ts";
import { convertIntegers, numberShape } from "../../core/numbers.ts";
import type { ArgumentInfo, ColumnFunction } from "../../function.ts";
import { fillRandom, isRandom } from "./source.ts";

const limitOfAll = 2n ** 64n - 1n;

/** Random numbers of 64 bits below a limit. */
function randomIds(rows: number, limit: bigint): ColumnVector {
	const data = new BigUint64Array(rows);
	const words = new Int32Array(data.buffer);
	fillRandom(words);
	if (limit <= 0xffffffffn) {
		const divisor = Number(limit);
		const twoTo32 = 4294967296 % divisor;
		for (let row = 0; row < rows; row++) {
			const high = (words[2 * row + 1]! >>> 0) % divisor;
			// The product of two rests is exact as long as they have at most 26 bits.
			words[2 * row] =
				divisor < 67108864
					? (high * twoTo32 + ((words[2 * row]! >>> 0) % divisor)) % divisor
					: Number(((BigInt(high) << 32n) | BigInt(words[2 * row]! >>> 0)) % limit);
			words[2 * row + 1] = 0;
		}
	} else for (let row = 0; row < rows; row++) data[row]! %= limit;
	return new ColumnVector("u64", data);
}

const plainTypes = new Set(["date", "date32", "datetime", "uuid", "string", "fixed_string", "ipv4", "ipv6"]);

/** The low bits of the numbers as values of a type; floats get the numbers themselves. */
function fromIds(ids: ColumnVector, type: DataType, rows: number): Column {
	const bytes = new Uint8Array(ids.data.buffer);
	if (type.id === "string")
		return new ColumnString(
			Uint32Array.from({ length: rows + 1 }, (_, row) => 8 * row),
			bytes,
		);
	const empty = type.createColumn();
	if (empty instanceof ColumnFixedString) {
		const { width } = empty;
		const chars = new Uint8Array(rows * width);
		for (let row = 0; row < rows; row++) chars.set(bytes.subarray(8 * row, 8 * row + Math.min(width, 8)), row * width);
		return new ColumnFixedString(width, chars);
	}
	const kind = empty.kind as VectorKind | WideKind;
	if (kind !== "f32" && kind !== "f64") return convertIntegers(ids, kind);
	const values = allocateVector(kind, rows);
	for (let row = 0; row < rows; row++) values[row] = Number(ids.data[row]!);
	return new ColumnVector(kind, values);
}

/** Where the lambda and the limit are among the arguments. */
function split<T extends { readonly type: DataType }>(args: readonly T[]): { lambda?: T; lambdaPlace?: string; limit?: T } {
	const [, second, third] = args;
	if (!second) return {};
	if (second.type instanceof FunctionType) return { lambda: second, lambdaPlace: "Second", ...(third && { limit: third }) };
	return { limit: second, ...(third && { lambda: third, lambdaPlace: "Third" }) };
}

function readLimit({ type, constant }: ArgumentInfo): bigint {
	const shape = numberShape(type);
	if (!shape) throw new DbError("NOT_IMPLEMENTED", `Method getUInt is not supported for ${columnTypeName(type)}`);
	if (!constant) throw new DbError("ILLEGAL_COLUMN", "The argument max unique number of function random_in_type must be constant");
	const value = constant.get(0) as number | bigint | boolean;
	const whole = typeof value === "number" ? Math.trunc(Number.isFinite(value) ? value : 0) : value;
	const limit = BigInt.asUintN(64, BigInt(whole));
	if (limit === 0n) throw new DbError("BAD_ARGUMENTS", "The argument max unique number must be greater than 0");
	return limit;
}

function checkCount(count: number): void {
	if (count >= 1 && count <= 3) return;
	const text = `Number of arguments for function random_in_type doesn't match: passed ${count}, should be 1 , 2 or 3`;
	throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", text);
}

register({
	name: "random_in_type",
	...isRandom,
	ownNulls: true,
	constantArguments: [0],
	lambdaParameters(known) {
		checkCount(known.length);
		return known.map((type) => (type ? undefined : [types.uint64]));
	},
	returnType(args) {
		checkCount(args.length);
		const [wanted] = args;
		if (!wanted!.constant || wanted!.type.id !== "string") {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "First argument of function random_in_type should be constant type string");
		}
		const type = parseType(wanted!.constant.get(0) as string);
		const { lambda, lambdaPlace, limit } = split(args);
		if (lambda) {
			const given = lambda.type instanceof FunctionType ? lambda.type.returnType! : lambda.type;
			if (!(lambda.type instanceof FunctionType) || !given.equals(type)) {
				throw new DbError(
					"ILLEGAL_TYPE_OF_ARGUMENT",
					`${lambdaPlace} argument of function random_in_type should be lambda function with result type ${type.name}, but actual type ${given.name}`,
				);
			}
		} else if (!numberShape(type) && !isDecimal(type) && !isDateTime64(type) && !plainTypes.has(type.id)) {
			throw new DbError("BAD_ARGUMENTS", `The random_in_type doesn't support argument type '${type.name}'`);
		}
		if (limit) readLimit(limit);
		return type;
	},
	execute(args, resultType, rows) {
		const { lambda, limit } = split(args);
		const most = limit ? readLimit({ ...limit, constant: limit.column.slice(0, 1) }) : limitOfAll;
		const ids = randomIds(rows, most);
		if (!lambda) return fromIds(ids, resultType, rows);
		return (lambda.column as ColumnFunction).call([{ name: "__unique_id", type: types.uint64, column: ids }]).column.full();
	},
});
