import type { Column, ColumnVector } from "../../columns/index.ts";
import { DbError, errorCodeName } from "../../common/errors.ts";
import { valueToText } from "../../interpreter/convert-value.ts";
import { type DataType, isDecimal, isNumber, LowCardinalityType, types } from "../../types/index.ts";
import { dataOf, register } from "../core/define.ts";
import type { FunctionContext, FunctionDefinition } from "../function.ts";
import { isNativeNumber, wrongCount } from "../text/texts.ts";

/** Functions that are called for what they do and not for their result. */

/** Blocks the thread where that is possible, and else counts the time away. */
function block(milliseconds: number): void {
	const end = performance.now() + milliseconds;
	try {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
	} catch {
		while (performance.now() < end);
	}
}

function pause(milliseconds: number, context: FunctionContext): void {
	if (!(milliseconds > 0)) return;
	if (context.pause) context.pause(milliseconds);
	else block(milliseconds);
}

const sleepTypes = new Set(["bool", "float32", "float64", "uint8", "uint16", "uint32", "uint64"]);

function sleep(name: string, eachRow: boolean): FunctionDefinition {
	return {
		name,
		arity: 1,
		foldable: false,
		ownConstants: true,
		returnType([arg]) {
			if (sleepTypes.has(arg!.type.id)) return types.uint8;
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${arg!.type.name} of argument of function ${name}, expected float64`);
		},
		execute([arg], type, rows, context) {
			if (!arg!.column.isConst) throw new DbError("ILLEGAL_COLUMN", `The argument of function ${name} must be constant.`);
			const seconds = Number(arg!.column.get(0));
			if (!(seconds >= 0 && seconds < Number.POSITIVE_INFINITY)) {
				throw new DbError("BAD_ARGUMENTS", "Cannot sleep infinite or negative amount of time (not implemented)");
			}
			if (rows > 0) {
				if (seconds > 3) {
					const text = valueToText(seconds, types.float64);
					throw new DbError("TOO_SLOW", `The maximum sleep time is 3 seconds. Requested: ${text}`);
				}
				pause(seconds * (eachRow ? rows : 1) * 1000, context);
			}
			return type.defaults(rows);
		},
	};
}

/** True if a bit is set in any of the numbers, so that also a negative zero counts. */
function hasBits(column: Column): boolean {
	const { data } = dataOf(column) as ColumnVector;
	const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	return bytes.some((byte) => byte !== 0);
}

const codeTypes = new Set(["int8", "int16", "int32"]);

const throwIf: FunctionDefinition = {
	name: "throw_if",
	constantArguments: [1, 2],
	ownConstants: true,
	foldable: false,
	dynamicResult: types.uint8,
	returnType(args, { settings }) {
		const allowsCode = settings.bool("allow_custom_error_code_in_throwif");
		if (args.length < 1 || args.length > (allowsCode ? 3 : 2)) {
			throw wrongCount("throw_if", args.length, allowsCode ? "1 or 2 or 3" : "1 or 2");
		}
		const check = (position: number, which: string, what: string, fits: (type: DataType) => boolean) => {
			const type = args[position]?.type;
			if (!type || fits(type)) return;
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `${which} argument of function throw_if must be ${what} (passed: ${type.name})`);
		};
		check(0, "First", "a number", isNativeNumber);
		check(1, "Second", "a string", ({ id }) => id === "string");
		check(2, "Third", "int8, int16 or int32", ({ id }) => codeTypes.has(id));
		return types.uint8;
	},
	execute(args, type, rows) {
		const [value, message, code] = args;
		if (rows > 0 && hasBits(value!.column)) {
			// A message counts only if there is no code.
			const text = message && !code ? (message.column.get(0) as string) : "Value passed to 'throw_if' function is non-zero";
			throw new DbError(code ? Number(code.column.get(0)) : "FUNCTION_THROW_IF_VALUE_IS_NON_ZERO", text);
		}
		return type.defaults(rows);
	},
};

/** Error numbers are integers of 32 bits; others lose what does not fit. */
function errorNumber(value: number | bigint): number {
	if (typeof value === "bigint") return Number(BigInt.asIntN(32, value));
	return Math.abs(value) < 2 ** 63 ? Number(BigInt.asIntN(32, BigInt(Math.trunc(value)))) : 0;
}

const errorCodeToName: FunctionDefinition = {
	name: "error_code_to_name",
	arity: 1,
	returnType([arg]) {
		if (isNumber(arg!.type) || isDecimal(arg!.type)) return new LowCardinalityType(types.string);
		throw new DbError("BAD_ARGUMENTS", "The argument of function error_code_to_name must have simple numeric type, possibly nullable");
	},
	execute([arg], type, rows) {
		const { column } = arg!;
		const builder = type.builder(rows);
		for (let row = 0; row < rows; row++) builder.append(errorCodeName(errorNumber(column.get(row) as number | bigint)) ?? "");
		return builder.finish();
	},
};

const logTrace: FunctionDefinition = {
	name: "log_trace",
	arity: 1,
	ownConstants: true,
	foldable: false,
	returnType([arg]) {
		if (arg!.type.id === "string") return types.uint8;
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${arg!.type.name} of argument of function log_trace`);
	},
	execute([arg], type, rows, { services }) {
		if (!arg!.column.isConst) {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "First argument for function log_trace must be Constant string");
		}
		services?.server?.log?.(arg!.column.get(0) as string);
		return type.constant(0, rows);
	},
};

register(sleep("sleep", false), sleep("sleep_each_row", true), throwIf, errorCodeToName, logTrace);
