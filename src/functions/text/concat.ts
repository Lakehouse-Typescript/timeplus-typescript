/** Functions that put texts together: `concat`, `format`, `repeat`, `left_pad` and others. */
import { type Column, ColumnString, StringBuilder, type Value } from "../../columns/index.ts";
import { stringToBytes } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { type Kernels, kernels } from "../../common/kernels/index.ts";
import { countCharacters, promisedLength } from "../../common/utf8.ts";
import { type DataType, isArray, isFloat, isInteger, isMap, isStringOrFixedString, isTuple, types } from "../../types/index.ts";
import { valuesToText } from "../core/convert-text.ts";
import { dataOf, getFunction, register } from "../core/define.ts";
import { type Argument, type FunctionDefinition, illegalType } from "../function.ts";
import { formatPieces } from "./format-pattern.ts";
import { constantBytes, copyBytes, isFixed, isUnsigned, type Texts, textsOf, wholeNumbers, wrongCount } from "./texts.ts";

/** Any argument as text. */
function asTexts({ column, type }: Argument): Texts {
	if (isStringOrFixedString(type)) return textsOf(column);
	const data = dataOf(column);
	return { ...textsOf(valuesToText(data, type, data.size)), step: column.isConst ? 0 : 1 };
}

const textOfBytes = (chars: Uint8Array): Texts => ({ chars, offsets: Uint32Array.of(0, chars.length), step: 0 });

/** So many rows and more are put together by a kernel, but not more than so many bytes. */
const LEAST_FOR_KERNEL = 64;
const MOST_FOR_KERNEL = 1 << 25;

function joinInKernel(quick: Kernels, parts: readonly Texts[], rows: number, target: Uint8Array): void {
	const texts = parts.map(({ chars, offsets, step }) => {
		const ends = offsets.subarray(0, step === 0 ? 2 : rows + 1);
		return { ends, step, first: ends[0]!, chars: chars.subarray(ends[0]!, ends[ends.length - 1]!) };
	});
	const numbers = new Int32Array(3 * parts.length);
	let at = numbers.byteLength;
	for (const [i, { ends }] of texts.entries()) {
		numbers[3 * i] = at;
		at += ends.byteLength;
	}
	const endsAt = at;
	at += 4 * rows;
	for (const [i, { step, first, chars }] of texts.entries()) {
		numbers[3 * i + 1] = at - first;
		numbers[3 * i + 2] = 4 * step;
		at += chars.length;
	}
	const targetAt = at + 16;
	const memory = quick.bytes(targetAt + target.length + 16);
	memory.set(new Uint8Array(numbers.buffer));
	for (const [i, { ends, first, chars }] of texts.entries()) {
		memory.set(new Uint8Array(ends.buffer, ends.byteOffset, ends.byteLength), numbers[3 * i]!);
		memory.set(chars, numbers[3 * i + 1]! + first);
	}
	quick.run.texts_join(0, parts.length, rows, endsAt, targetAt);
	target.set(memory.subarray(targetAt, targetAt + target.length));
}

/** Puts the texts of each row one behind the other. */
function joinTexts(parts: readonly Texts[], rows: number): ColumnString {
	const offsets = new Uint32Array(rows + 1);
	let fixed = 0;
	for (const { offsets: ends, step } of parts) {
		if (step === 0) fixed += ends[1]! - ends[0]!;
		else for (let row = 0; row < rows; row++) offsets[row + 1]! += ends[row + 1]! - ends[row]!;
	}
	for (let row = 0; row < rows; row++) offsets[row + 1]! += offsets[row]! + fixed;
	const target = new Uint8Array(offsets[rows]!);
	const quick = rows >= LEAST_FOR_KERNEL && target.length <= MOST_FOR_KERNEL ? kernels() : undefined;
	if (quick) {
		joinInKernel(quick, parts, rows, target);
		return new ColumnString(offsets, target);
	}
	const places = offsets.slice(0, rows);
	for (const { chars, offsets: ends, step } of parts) {
		for (let row = 0; row < rows; row++) {
			const start = ends[row * step]!;
			const end = ends[row * step + 1]!;
			copyBytes(chars, start, end, target, places[row]!);
			places[row]! += end - start;
		}
	}
	return new ColumnString(offsets, target);
}

function concatResult(args: readonly Argument[], rows: number): Column {
	if (args.length === 0) return types.string.constant("", rows);
	return joinTexts(args.map(asTexts), rows);
}

/** The function that `concat` stands for if all arguments are of one kind. */
function concatFor(kinds: readonly DataType[]): string | undefined {
	if (kinds.length === 0) return undefined;
	if (kinds.length === 1) return "to_string";
	if (kinds.every(isArray)) return "array_concat";
	if (kinds.every(isMap)) return "map_concat";
	return kinds.every(isTuple) ? "tuple_concat" : undefined;
}

const concat: FunctionDefinition = {
	name: "concat",
	dynamicResult: types.string,
	returnType(args, context) {
		const other = concatFor(args.map(({ type }) => type));
		return other ? getFunction(other).returnType(args, context) : types.string;
	},
	execute(args, resultType, rows, context) {
		const other = concatFor(args.map(({ type }) => type));
		return other ? getFunction(other).execute(args, resultType, rows, context) : concatResult(args, rows);
	},
};

const concatAssumeInjective: FunctionDefinition = {
	name: "concat_assume_injective",
	injective: true,
	dynamicResult: types.string,
	returnType(args) {
		if (args.length === 1) {
			throw new DbError("TOO_FEW_ARGUMENTS_FOR_FUNCTION", "Number of arguments for function concat_assume_injective should not be 1");
		}
		return types.string;
	},
	execute: (args, _resultType, rows) => concatResult(args, rows),
};

const format: FunctionDefinition = {
	name: "format",
	constantArguments: [0],
	dynamicResult: types.string,
	returnType(args) {
		if (args.length < 2) throw wrongCount("format", args.length, "at least 2");
		return types.string;
	},
	execute([pattern, ...args], _resultType, rows) {
		const texts = args.map(asTexts);
		const pieces = formatPieces(constantBytes(pattern!), args.length);
		return joinTexts(
			pieces.map((piece) => (typeof piece === "number" ? texts[piece]! : textOfBytes(stringToBytes(piece)))),
			rows,
		);
	},
};

const MOST_REPEATS = 1_000_000;
const LONGEST_REPEAT = 1 << 30;

const repeat: FunctionDefinition = {
	name: "repeat",
	arity: 2,
	dynamicResult: types.string,
	returnType([text, count]) {
		if (text!.type.id !== "string") illegalType(repeat, text!.type);
		if (!isUnsigned(count!.type)) illegalType(repeat, count!.type);
		return types.string;
	},
	execute(args, _resultType, rows) {
		const [text, count] = args;
		if (isFixed(args, 1)) {
			const times = BigInt(count!.column.get(0) as bigint);
			if (times > MOST_REPEATS) throw tooLong(times, 0, true);
		}
		const { chars, offsets, step } = textsOf(text!.column);
		const counts = wholeNumbers(count!.column, false);
		const ends = new Uint32Array(rows + 1);
		let total = 0;
		for (let row = 0; row < rows; row++) {
			const times = counts.data[row * counts.step]!;
			const length = offsets[row * step + 1]! - offsets[row * step]!;
			if (times > MOST_REPEATS || length * times >= LONGEST_REPEAT) {
				throw tooLong(BigInt(count!.column.get(row) as bigint), length, isFixed(args, 1));
			}
			total += length * times;
			ends[row + 1] = total;
		}
		const target = new Uint8Array(total);
		for (let row = 0; row < rows; row++) {
			const from = ends[row]!;
			const to = ends[row + 1]!;
			if (from === to) continue;
			const length = offsets[row * step + 1]! - offsets[row * step]!;
			copyBytes(chars, offsets[row * step]!, offsets[row * step + 1]!, target, from);
			for (let done = length; from + done < to; done *= 2) target.copyWithin(from + done, from, Math.min(from + done, to - done));
		}
		return new ColumnString(ends, target);
	},
};

function tooLong(times: bigint, length: number, timesFirst: boolean): DbError {
	// Counts the zero byte that Proton puts behind each text.
	const size = BigInt.asUintN(64, BigInt(length) * times + 1n);
	const message =
		times > MOST_REPEATS && (timesFirst || size <= LONGEST_REPEAT)
			? `Too many times to repeat (${times}), maximum is: ${MOST_REPEATS}`
			: `Too large string size (${size}) in function repeat, maximum is: ${LONGEST_REPEAT}`;
	return new DbError("TOO_LARGE_STRING_SIZE", message);
}

const LONGEST_PAD = 1_000_000;

/** Where each character begins, and the end. */
function paddingOffsets(chars: Uint8Array, utf8: boolean): number[] {
	const offsets = [0];
	for (let at = 0; at < chars.length; ) {
		at = Math.min(at + (utf8 ? promisedLength(chars[at]!) : 1), chars.length);
		offsets.push(at);
	}
	return offsets;
}

function padFunction(name: string, isRight: boolean, utf8: boolean, aliases: readonly string[] = []): FunctionDefinition {
	const definition: FunctionDefinition = {
		name,
		aliases,
		ownConstants: true,
		dynamicResult: types.string,
		returnType(args) {
			if (args.length !== 2 && args.length !== 3) throw wrongCount(name, args.length, "2 or 3");
			const wrong = (type: DataType, which: string, should: string): never => {
				throw new DbError(
					"ILLEGAL_TYPE_OF_ARGUMENT",
					`Illegal type ${type.name} of the ${which} argument of function ${name}, should be ${should}`,
				);
			};
			const [text, length, pad] = args;
			if (!isStringOrFixedString(text!.type)) wrong(text!.type, "first", "string");
			if (!isUnsigned(length!.type)) wrong(length!.type, "second", "unsigned integer");
			if (pad && !isStringOrFixedString(pad.type)) wrong(pad.type, "third", "const string");
			return text!.type;
		},
		execute(args, resultType, rows) {
			const pad = args[2];
			if (pad && !(pad.column.isConst && dataOf(pad.column) instanceof ColumnString)) {
				throw new DbError(
					"ILLEGAL_COLUMN",
					`Illegal column ${describeColumn(pad)}, third argument of function ${name} must be a constant string`,
				);
			}
			const lengths = wholeNumbers(args[1]!.column, false);
			const result = padTexts(textsOf(args[0]!.column), lengths, pad && constantBytes(pad), isRight, utf8, rows, (row) =>
				args[1]!.column.get(row),
			);
			if (resultType.id === "string") return result;
			throw new DbError("LOGICAL_ERROR", `Unexpected return type from ${name}. Expected FixedString. Got String`);
		},
	};
	return definition;
}

/** The name that Proton has for a column in messages. */
function describeColumn({ column }: Argument): string {
	const name =
		dataOf(column) instanceof ColumnString ? "string" : `fixed_string(${(dataOf(column) as unknown as { width: number }).width})`;
	return column.isConst ? `const(${name})` : name;
}

function padTexts(
	{ chars, offsets, step }: Texts,
	lengths: ReturnType<typeof wholeNumbers>,
	padding: Uint8Array | undefined,
	isRight: boolean,
	utf8: boolean,
	rows: number,
	exact: (row: number) => Value,
): ColumnString {
	const pad = padding && padding.length > 0 ? padding : Uint8Array.of(32);
	const padOffsets = paddingOffsets(pad, utf8);
	const padCharacters = padOffsets.length - 1;
	const builder = new StringBuilder(rows);
	for (let row = 0; row < rows; row++) {
		const start = offsets[row * step]!;
		let end = offsets[row * step + 1]!;
		const wanted = lengths.data[row * lengths.step]!;
		if (wanted > LONGEST_PAD) {
			throw new DbError("TOO_LARGE_STRING_SIZE", `New padded length (${exact(row)}) is too big, maximum is: ${LONGEST_PAD}`);
		}
		let missing = wanted - (utf8 ? countCharacters(chars, start, end) : end - start);
		for (; missing < 0; missing++) {
			end--;
			if (utf8) while (end > start && (chars[end]! & 0xc0) === 0x80) end--;
		}
		const whole = Math.floor(missing / padCharacters);
		const padBytes = whole * pad.length + padOffsets[missing % padCharacters]!;
		const at = builder.reserve(end - start + padBytes);
		const target = builder.chars;
		copyBytes(chars, start, end, target, isRight ? at : at + padBytes);
		const padStart = isRight ? at + end - start : at;
		for (let i = 0; i < padBytes; i++) target[padStart + i] = pad[i % pad.length]!;
		builder.commit(at + end - start + padBytes);
	}
	return builder.finish();
}

const char: FunctionDefinition = {
	name: "char",
	injective: true,
	dynamicResult: types.string,
	returnType(args) {
		if (args.length === 0) {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Number of arguments for function char can't be 0, should be at least 1");
		}
		for (const { type } of args) {
			if (isInteger(type) || isFloat(type) || type.id === "bool") continue;
			throw new DbError(
				"ILLEGAL_TYPE_OF_ARGUMENT",
				`Illegal type ${type.name} of argument of function char, must be int, uint or float number`,
			);
		}
		return types.string;
	},
	execute(args, _resultType, rows) {
		const width = args.length;
		const target = new Uint8Array(rows * width);
		for (const [i, { column, type }] of args.entries()) {
			if (isInteger(type) && type.bits > 64) {
				throw new DbError("ILLEGAL_COLUMN", `Illegal column ${type.name} of first argument of function char`);
			}
			const { data, step } = wholeNumbers(column, true);
			const limit = isFloat(type) ? 2 ** 63 : Infinity;
			for (let row = 0; row < rows; row++) {
				const value = data[row * step]!;
				target[row * width + i] = Math.abs(value) < limit ? value : 0;
			}
		}
		return new ColumnString(
			Uint32Array.from({ length: rows + 1 }, (_, row) => row * width),
			target,
		);
	},
};

const appendTrailingChar: FunctionDefinition = {
	name: "append_trailing_char_if_absent",
	arity: 2,
	constantArguments: [1],
	dynamicResult: types.string,
	returnType([text, char]) {
		const which = text!.type.id !== "string" ? "first" : char!.type.id !== "string" ? "second" : undefined;
		if (which) illegalType(appendTrailingChar, (which === "first" ? text! : char!).type, `the ${which} argument`);
		return types.string;
	},
	execute([text, char], _resultType, rows) {
		const wanted = constantBytes(char!);
		if (wanted.length !== 1) {
			throw new DbError("BAD_ARGUMENTS", "Second argument of function append_trailing_char_if_absent must be a one-character string");
		}
		const { chars, offsets, step } = textsOf(text!.column);
		const builder = new StringBuilder(rows, offsets[offsets.length - 1]! - offsets[0]! + rows);
		for (let row = 0; row < rows; row++) {
			const start = offsets[row * step]!;
			const end = offsets[row * step + 1]!;
			const at = builder.reserve(end - start + 1);
			copyBytes(chars, start, end, builder.chars, at);
			const isAbsent = end > start && chars[end - 1] !== wanted[0];
			if (isAbsent) builder.chars[at + end - start] = wanted[0]!;
			builder.commit(at + end - start + (isAbsent ? 1 : 0));
		}
		return builder.finish();
	},
};

register(
	concat,
	concatAssumeInjective,
	format,
	repeat,
	char,
	appendTrailingChar,
	padFunction("left_pad", false, false, ["lpad"]),
	padFunction("left_pad_utf8", false, true),
	padFunction("right_pad", true, false, ["rpad"]),
	padFunction("right_pad_utf8", true, true),
);
