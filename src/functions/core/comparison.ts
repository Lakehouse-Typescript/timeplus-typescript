import {
	type Column,
	ColumnConst,
	ColumnFixedString,
	ColumnString,
	type ColumnTuple,
	ColumnVector,
	ColumnWide,
	type VectorKind,
	vectorWidth,
	type WideKind,
} from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { convertValue } from "../../interpreter/convert-value.ts";
import {
	type DataType,
	getLeastSupertype,
	isDateOrDateTime,
	isDateTime64,
	isDecimal,
	isEnum,
	isNullable,
	isTuple,
	makeNullable,
	type TupleType,
	types,
} from "../../types/index.ts";
import { type Argument, type ArgumentInfo, type FunctionContext, type FunctionDefinition, resolveReturnType } from "../function.ts";
import { castColumn } from "./cast.ts";
import {
	areExact,
	compareBytes,
	comparePadded,
	equalBigs,
	equalConstant,
	equalDoubles,
	equalStrings,
	flipSigns,
	hasHighBit,
	lessBigs,
	lessDoubles,
	lessOrEqualBigs,
	lessOrEqualDoubles,
	unequalBigs,
	unequalDoubles,
} from "./comparison-loops.ts";
import { callFunction, register } from "./define.ts";
import { bigintReader, bigSource, chunkSize, convertIntegers, doubleSource, integerLimits, wrapBigint } from "./numbers.ts";
import { compareWords, scaleWide } from "./wide-loops.ts";

type Relation = "equals" | "not_equals" | "less" | "greater" | "less_or_equals" | "greater_or_equals";

interface Comparison {
	readonly name: Relation;
	/** Runs {@link loops} with the sides the other way round. */
	readonly swapped: boolean;
	readonly doubles: typeof equalDoubles;
	readonly bigs: typeof equalBigs;
	/** Answers for less, equal and greater. */
	readonly answers: readonly [less: number, equal: number, greater: number];
	test(a: number | bigint, b: number | bigint): boolean;
}

const comparisons: readonly Comparison[] = [
	{
		name: "equals",
		swapped: false,
		doubles: equalDoubles,
		bigs: equalBigs,
		answers: [0, 1, 0],
		test: (a, b) => !(a < b || a > b) && !isNan(a, b),
	},
	{
		name: "not_equals",
		swapped: false,
		doubles: unequalDoubles,
		bigs: unequalBigs,
		answers: [1, 0, 1],
		test: (a, b) => a < b || a > b || isNan(a, b),
	},
	{ name: "less", swapped: false, doubles: lessDoubles, bigs: lessBigs, answers: [1, 0, 0], test: (a, b) => a < b },
	{ name: "greater", swapped: true, doubles: lessDoubles, bigs: lessBigs, answers: [0, 0, 1], test: (a, b) => a > b },
	{
		name: "less_or_equals",
		swapped: false,
		doubles: lessOrEqualDoubles,
		bigs: lessOrEqualBigs,
		answers: [1, 1, 0],
		test: (a, b) => a <= b,
	},
	{
		name: "greater_or_equals",
		swapped: true,
		doubles: lessOrEqualDoubles,
		bigs: lessOrEqualBigs,
		answers: [0, 1, 1],
		test: (a, b) => a >= b,
	},
];

const isNan = (a: number | bigint, b: number | bigint) => Number.isNaN(a) || Number.isNaN(b);
const bytes = (data: Uint8Array): Column => new ColumnVector("u8", data);
const constantAnswer = (answer: boolean, rows: number): Column => new ColumnConst(ColumnVector.of("u8", [answer ? 1 : 0]), rows);

/** Runs a test for each row. */
function testRows(rows: number, test: (row: number) => boolean): Column {
	const out = new Uint8Array(rows);
	for (let row = 0; row < rows; row++) out[row] = test(row) ? 1 : 0;
	return bytes(out);
}

const dataOf = (column: Column): ColumnVector | ColumnWide => (column instanceof ColumnConst ? column.data : column) as ColumnVector;

/** Compares numbers of any two kinds by their value. */
export function compareNumbers(comparison: Comparison, a: Column, b: Column, rows: number): Column {
	const left = dataOf(a);
	const right = dataOf(b);
	if (left instanceof ColumnWide || right instanceof ColumnWide) return compareWide(comparison, a, b, rows);
	const out = new Uint8Array(rows);
	const big = (column: Column) => column.kind === "i64" || column.kind === "u64";
	const float = (column: Column) => column.kind === "f64" || column.kind === "f32";
	const [x, y] = comparison.swapped ? [b, a] : [a, b];
	if (!big(left) && !big(right)) {
		const readX = doubleSource(x);
		const readY = doubleSource(y);
		for (let start = 0; start < rows; start += chunkSize) {
			const count = Math.min(chunkSize, rows - start);
			comparison.doubles(readX(start, count), readY(start, count), out, start, count);
		}
		return bytes(out);
	}
	if (float(left) || float(right)) {
		// Good enough in doubles, unless some integer has more than 53 bits.
		const readX = doubleSource(x);
		const readY = doubleSource(y);
		const bigIsX = big(dataOf(x));
		for (let start = 0; start < rows; start += chunkSize) {
			const count = Math.min(chunkSize, rows - start);
			const xs = readX(start, count);
			const ys = readY(start, count);
			if (areExact(bigIsX ? xs : ys, count)) comparison.doubles(xs, ys, out, start, count);
			else for (let row = start; row < start + count; row++) out[row] = comparison.test(a.get(row) as number, b.get(row) as number) ? 1 : 0;
		}
		return bytes(out);
	}
	const readX = bigSource(x);
	const readY = bigSource(y);
	const unsignedX = dataOf(x).kind === "u64";
	const unsignedY = dataOf(y).kind === "u64";
	const flippedX = new BigInt64Array(chunkSize);
	const flippedY = new BigInt64Array(chunkSize);
	for (let start = 0; start < rows; start += chunkSize) {
		const count = Math.min(chunkSize, rows - start);
		let xs = readX(start, count);
		let ys = readY(start, count);
		if ((unsignedX && hasHighBit(xs, count)) || (unsignedY && hasHighBit(ys, count))) {
			if ((unsignedX || !hasHighBit(xs, count)) && (unsignedY || !hasHighBit(ys, count))) {
				flipSigns(xs, flippedX, count);
				flipSigns(ys, flippedY, count);
				xs = flippedX;
				ys = flippedY;
			} else {
				for (let row = start; row < start + count; row++) out[row] = comparison.test(a.get(row) as bigint, b.get(row) as bigint) ? 1 : 0;
				continue;
			}
		}
		comparison.bigs(xs, ys, out, start, count);
	}
	return bytes(out);
}

/**
 * Proton takes a negative int128 for a large number when it stands behind a negative int256, so that the first one is never equal or less.
 * Every order is found by asking what is less, with the sides changed for `>` and `<=`; `=` starts with the side that is not constant.
 */
function withWideMistake(result: Column, first: Column, second: Column, answer: number): Column {
	const signs = [first, second].map((column) => {
		const { data, words } = dataOf(column) as ColumnWide;
		const step = column.isConst ? 0 : words;
		return (row: number) => data[row * step + words - 1]! >> 63n !== 0n;
	});
	const [isNegative, isOtherNegative] = signs as [(row: number) => boolean, (row: number) => boolean];
	const out = (result.full() as ColumnVector).data as Uint8Array;
	for (let row = 0; row < out.length; row++) if (isNegative(row) && isOtherNegative(row)) out[row] = answer;
	return bytes(out);
}

/** Integers of 128 or 256 bits that have room for the values of both kinds. */
function commonKind(left: VectorKind | WideKind, right: VectorKind | WideKind): WideKind | undefined {
	if (left.startsWith("f") || right.startsWith("f")) return undefined;
	const [wide, narrow] = vectorWidth[left] >= vectorWidth[right] ? [left, right] : [right, left];
	if (vectorWidth[wide] < 16) return undefined;
	if (wide[0] === narrow[0] || (wide.startsWith("i") && vectorWidth[narrow] < vectorWidth[wide])) return wide as WideKind;
	return vectorWidth[wide] === 16 ? "i256" : undefined;
}

function compareWide(comparison: Comparison, a: Column, b: Column, rows: number): Column {
	const x = dataOf(a);
	const y = dataOf(b);
	const kind = commonKind(x.kind, y.kind);
	if (kind) {
		const [less, equal, greater] = comparison.answers;
		const [left, right] = [convertIntegers(x, kind) as ColumnWide, convertIntegers(y, kind) as ColumnWide];
		if (less === greater) return bytes(equalWords(left, a.isConst, right, b.isConst, rows, equal, less));
		const orders = compareWords(left, a.isConst, right, b.isConst, rows);
		const out = new Uint8Array(rows);
		for (let row = 0; row < rows; row++) out[row] = orders[row] === 0 ? equal : orders[row]! < 0 ? less : greater;
		return bytes(out);
	}
	const readX = wideSide(a, y);
	const readY = wideSide(b, x);
	return testRows(rows, (row) => comparison.test(readX(row), readY(row)));
}

/** Next to 256 bits Proton takes the exponent of an infinite `float32` for a real one, that of 2^128. */
function wideSide(column: Column, other: ColumnVector | ColumnWide): (row: number) => number | bigint {
	const read = (row: number) => column.get(row) as number | bigint;
	if (dataOf(column).kind !== "f32" || (other.kind !== "i256" && other.kind !== "u256")) return read;
	return (row) => {
		const value = read(row);
		if (value === Number.POSITIVE_INFINITY) return 2 ** 128;
		return value === Number.NEGATIVE_INFINITY ? -(2 ** 128) : value;
	};
}

function equalWords(a: ColumnWide, aConst: boolean, b: ColumnWide, bConst: boolean, rows: number, yes: number, no: number): Uint8Array {
	const out = new Uint8Array(rows);
	const size = a.words * 2;
	const x = new Int32Array(a.data.buffer, a.data.byteOffset, a.data.length * 2);
	const y = new Int32Array(b.data.buffer, b.data.byteOffset, b.data.length * 2);
	const stepX = aConst ? 0 : size;
	const stepY = bConst ? 0 : size;
	for (let row = 0, i = 0, j = 0; row < rows; row++, i += stepX, j += stepY) {
		let difference = (x[i]! ^ y[j]!) | (x[i + 1]! ^ y[j + 1]!) | (x[i + 2]! ^ y[j + 2]!) | (x[i + 3]! ^ y[j + 3]!);
		if (size === 8 && difference === 0) {
			difference = (x[i + 4]! ^ y[j + 4]!) | (x[i + 5]! ^ y[j + 5]!) | (x[i + 6]! ^ y[j + 6]!) | (x[i + 7]! ^ y[j + 7]!);
		}
		out[row] = difference === 0 ? yes : no;
	}
	return out;
}

interface Text {
	readonly chars: Uint8Array;
	readonly fixed: boolean;
	start(row: number): number;
	end(row: number): number;
}

function textOf(column: Column): Text {
	const data = column instanceof ColumnConst ? column.data : column;
	const step = column.isConst ? 0 : 1;
	if (data instanceof ColumnFixedString) {
		const { width, chars } = data;
		return { chars, fixed: true, start: (row) => row * step * width, end: (row) => (row * step + 1) * width };
	}
	const { offsets, chars } = data as ColumnString;
	return { chars, fixed: false, start: (row) => offsets[row * step]!, end: (row) => offsets[row * step + 1]! };
}

function compareStrings(comparison: Comparison, a: Column, b: Column, rows: number): Column {
	const { name, answers } = comparison;
	const out = new Uint8Array(rows);
	if (name === "equals" || name === "not_equals") {
		const [x, y] = a.isConst ? [b, a] : [a, b];
		if (x instanceof ColumnString) {
			if (y instanceof ColumnConst) {
				const constant = textOf(y);
				equalConstant(x.chars, x.offsets, constant.chars.subarray(constant.start(0), constant.end(0)), out, answers[1]);
				return bytes(out);
			}
			if (y instanceof ColumnString) {
				equalStrings(x.chars, x.offsets, y.chars, y.offsets, out, answers[1]);
				return bytes(out);
			}
		}
	}
	const x = textOf(a);
	const y = textOf(b);
	// Two constants or two columns: a fixed string counts as if the other one had zeros at its end too.
	const padded = (x.fixed || y.fixed) && !((a.isConst && !y.fixed) || (b.isConst && !x.fixed));
	const compare = padded ? comparePadded : compareBytes;
	for (let row = 0; row < rows; row++) {
		out[row] = answers[(compare(x.chars, x.start(row), x.end(row), y.chars, y.start(row), y.end(row)) + 1) as 0 | 1 | 2];
	}
	return bytes(out);
}

/** Compares columns of the same type in the order that `ORDER BY` has too, with nan after everything else. */
function compareAlike(comparison: Comparison, a: Column, b: Column, rows: number): Column {
	const { answers } = comparison;
	const left = a instanceof ColumnConst ? a.data : a;
	const right = b instanceof ColumnConst ? b.data : b;
	if (left instanceof ColumnWide && right instanceof ColumnWide && answers[0] === answers[2]) return compareWide(comparison, a, b, rows);
	const stepA = a.isConst ? 0 : 1;
	const stepB = b.isConst ? 0 : 1;
	const out = new Uint8Array(rows);
	for (let row = 0; row < rows; row++) {
		const order = left.compare(row * stepA, right, row * stepB, 1);
		out[row] = answers[order < 0 ? 0 : order > 0 ? 2 : 1];
	}
	return bytes(out);
}

const scaleOf = (type: DataType) => (isDecimal(type) || isDateTime64(type) ? type.scale : undefined);

/** The kind of integers that decimals are compared in: that of the larger side, but a plain number on the right does not count. */
function decimalKind(left: Column, right: Argument): "i32" | "i64" | "i128" | "i256" {
	const width = (column: Column) => Math.max(4, vectorWidth[dataOf(column).kind]);
	const size = scaleOf(right.type) === undefined ? width(left) : Math.max(width(left), width(right.column));
	return ({ 4: "i32", 8: "i64", 16: "i128", 32: "i256" } as const)[size as 4 | 8 | 16 | 32];
}

function compareDecimals(comparison: Comparison, left: Argument, right: Argument, rows: number, checked: boolean): Column {
	const scaleA = scaleOf(left.type) ?? 0;
	const scaleB = scaleOf(right.type) ?? 0;
	const a = left.column;
	const b = right.column;
	if (scaleA === scaleB && dataOf(a).kind === dataOf(b).kind) return compareNumbers(comparison, a, b, rows);
	const kind = decimalKind(a, right);
	const [least, most] = integerLimits(kind);
	const factorA = wrapBigint(10n ** BigInt(Math.max(scaleB - scaleA, 0)), kind);
	const factorB = wrapBigint(10n ** BigInt(Math.max(scaleA - scaleB, 0)), kind);
	if ((kind === "i128" || kind === "i256") && [a, b].every((side) => commonKind(dataOf(side).kind, kind) === kind)) {
		const [x, y] = [scaleWide(a, factorA, kind, rows), scaleWide(b, factorB, kind, rows)];
		return compareNumbers(comparison, x, y, rows);
	}
	const readA = bigintReader(a);
	const readB = bigintReader(b);
	const fits = (x: bigint, y: bigint) => x >= least && x <= most && y >= least && y <= most;
	// Proton does not notice when a product of 128 or 256 bits is too large.
	const checksProducts = checked && (kind === "i32" || kind === "i64");
	return testRows(rows, (row) => {
		const x = readA(row);
		const y = readB(row);
		const scaledX = x * factorA;
		const scaledY = y * factorB;
		if ((checked && !fits(x, y)) || (checksProducts && !fits(scaledX, scaledY))) {
			throw new DbError("DECIMAL_OVERFLOW", "Can't compare decimal number due to overflow");
		}
		return comparison.test(wrapBigint(scaledX, kind), wrapBigint(scaledY, kind));
	});
}

const isString = (type: DataType) => type.id === "string" || type.id === "fixed_string";

/** Types whose values are plain numbers. */
function hasNumbers(type: DataType): boolean {
	return type.isNumber || type.id === "bool" || type.id === "interval" || type.id === "datetime" || isEnum(type);
}

/** Types that Proton lets be compared as numbers when it looks at types alone. */
const actsLikeNumber = (type: DataType) => hasNumbers(type) || isDecimal(type) || isDateTime64(type) || type.id === "ipv4";

function checkTypes(name: string, left: DataType, right: DataType): void {
	if (actsLikeNumber(left) && actsLikeNumber(right)) return;
	if (isString(left) || isString(right)) return;
	if (isDateOrDateTime(left) && isDateOrDateTime(right)) return;
	if (isTuple(left) && isTuple(right) && left.elements.length === right.elements.length) return;
	if (left.equals(right)) return;
	try {
		getLeastSupertype([left, right]);
	} catch {
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal types of arguments (${left.name}, ${right.name}) of function ${name}`);
	}
}

function tupleElements(arg: Argument): Argument[] {
	const { elements } = arg.type as TupleType;
	const data = (arg.column instanceof ColumnConst ? arg.column.data : arg.column) as ColumnTuple;
	return elements.map((type, i) => {
		const column = data.elements[i]!;
		return { name: "", type, column: arg.column.isConst ? new ColumnConst(column, arg.column.size) : column };
	});
}

const strict: Record<Relation, Relation> = {
	equals: "equals",
	not_equals: "not_equals",
	less: "less",
	greater: "greater",
	less_or_equals: "less",
	greater_or_equals: "greater",
};

function compareTuples(comparison: Comparison, left: Argument, right: Argument, rows: number, context: FunctionContext): Column {
	const x = tupleElements(left);
	const y = tupleElements(right);
	if (x.length === 0) throw new DbError("NOT_IMPLEMENTED", "Comparison of zero-sized tuples is not implemented.");
	const { name } = comparison;
	const compare = (relation: Relation, i: number) => callFunction(relation, [x[i]!, y[i]!], rows, context);
	if (name === "equals" || name === "not_equals") {
		const parts = x.map((_, i) => compare(name, i));
		return parts.length === 1 ? parts[0]!.column : callFunction(name === "equals" ? "and" : "or", parts, rows, context).column;
	}
	// From the end: a pair decides if it differs, and else the pairs after it do.
	let result = compare(name, x.length - 1);
	for (let i = x.length - 2; i >= 0; i--) {
		const rest = callFunction("and", [result, compare("equals", i)], rows, context);
		result = callFunction("or", [rest, compare(strict[name], i)], rows, context);
	}
	return result.column;
}

/** Compares with a constant in quotes, which is read as a value of the other side's type. */
function compareWithText(comparison: Comparison, args: readonly Argument[], rows: number, context: FunctionContext): Column | undefined {
	const position = args.findIndex(({ type, column }) => isString(type) && column.isConst);
	if (position < 0) return undefined;
	const text = args[position]!;
	const { type } = args[1 - position]!;
	const value = convertValue((text.column as ColumnConst).value, text.type, type);
	if (value === null) return constantAnswer(comparison.name === "not_equals", rows);
	const converted: Argument = { name: "", type, column: type.constant(value, rows) };
	const sides = args.map((arg, i) => (i === position ? converted : arg));
	return compareColumns(comparison, sides as [Argument, Argument], rows, context);
}

function compareColumns(comparison: Comparison, args: readonly [Argument, Argument], rows: number, context: FunctionContext): Column {
	const [left, right] = args;
	const a = left.column;
	const b = right.column;
	const same = left.type.equals(right.type);
	const isOneColumn = a === b || (a instanceof ColumnConst && b instanceof ColumnConst && a.data === b.data);
	if (same && isOneColumn && !isTuple(left.type)) {
		const answer = constantAnswer(comparison.answers[1] === 1, rows);
		return a.isConst ? answer : answer.full();
	}
	const dates = left.type.id !== right.type.id && isDateOrDateTime(left.type) && isDateOrDateTime(right.type);
	const leftNumber = hasNumbers(left.type) || left.type.id === "date" || left.type.id === "date32";
	const rightNumber = hasNumbers(right.type) || right.type.id === "date" || right.type.id === "date32";
	if (leftNumber && rightNumber && !dates) {
		const result = compareNumbers(comparison, a, b, rows);
		const swaps =
			comparison.answers[0] === comparison.answers[2] ? a.isConst && !b.isConst : /^(greater|less_or_equals)$/.test(comparison.name);
		const [first, second] = swaps ? [right, left] : [left, right];
		if (first.type.id !== "int256" || second.type.id !== "int128") return result;
		return withWideMistake(result, first.column, second.column, /^(equals|less|greater)$/.test(comparison.name) ? 0 : 1);
	}
	if (isTuple(left.type) && isTuple(right.type)) return compareTuples(comparison, left, right, rows, context);
	if (isString(left.type) && isString(right.type)) {
		if (a.isConst && b.isConst) return new ColumnConst(compareStrings(comparison, a.slice(0, 1).full(), b.slice(0, 1).full(), 1), rows);
		return compareStrings(comparison, a, b, rows);
	}
	const castTo = (type: DataType) =>
		args.map((arg): Argument => ({ name: "", type, column: castColumn(arg.column, arg.type, type, context) }));
	const isBytes = (type: DataType, other: DataType) =>
		type.id === "ipv6" && other.id === "fixed_string" && (other as unknown as { width: number }).width === 16;
	if (isBytes(left.type, right.type) || isBytes(right.type, left.type)) {
		const [x, y] = castTo(types.ipv6);
		return compareAlike(comparison, x!.column, y!.column, rows);
	}
	const withText = compareWithText(comparison, args, rows, context);
	if (withText) return withText;
	if (dates) {
		const [x, y] = castTo(getLeastSupertype([left.type, right.type]));
		return compareNumbers(comparison, x!.column, y!.column, rows);
	}
	if (scaleOf(left.type) !== undefined || scaleOf(right.type) !== undefined) {
		// A moment can be compared with a plain number, but not with a decimal.
		const fits = (one: DataType, other: DataType) => (isDecimal(one) ? isDecimal(other) || other.isNumber || other.id === "bool" : false);
		const time = isDateTime64(left.type) || isDateTime64(right.type);
		const allowed = time
			? [left.type, right.type].every((type) => scaleOf(type) !== undefined || type.isNumber || type.id === "bool")
			: fits(left.type, right.type) || fits(right.type, left.type);
		if (!allowed) {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `No operation ${comparison.name} between ${left.type.name} and ${right.type.name}`);
		}
		if ([left, right].some(({ type }) => type.id === "float32" || type.id === "float64")) {
			const [x, y] = castTo(types.float64);
			return compareNumbers(comparison, x!.column, y!.column, rows);
		}
		return compareDecimals(comparison, left, right, rows, context.settings.bool("decimal_check_overflow"));
	}
	if (same) return compareAlike(comparison, a, b, rows);
	const [x, y] = castTo(getLeastSupertype([left.type, right.type]));
	return compareAlike(comparison, x!.column, y!.column, rows);
}

function comparisonFunction(comparison: Comparison): FunctionDefinition {
	const definition: FunctionDefinition = {
		name: comparison.name,
		arity: 2,
		cheap: true,
		dynamicResult: types.uint8,
		returnType(args, context) {
			const [left, right] = args as [ArgumentInfo, ArgumentInfo];
			checkTypes(comparison.name, left.type, right.type);
			if (!isTuple(left.type) || !isTuple(right.type)) return types.bool;
			const { elements } = right.type;
			const results = left.type.elements.map((type, i) =>
				resolveReturnType(
					definition,
					[
						{ type, name: "" },
						{ type: elements[i]!, name: "" },
					],
					context,
				),
			);
			if (results.some((type) => isNullable(type) && type.onlyNull)) return makeNullable(types.nothing);
			return results.some(isNullable) ? makeNullable(types.bool) : types.bool;
		},
		execute(args, resultType, rows, context) {
			if (isNullable(resultType) && resultType.onlyNull) return resultType.constant(null, rows);
			return compareColumns(comparison, args as unknown as [Argument, Argument], rows, context);
		},
	};
	return definition;
}

register(...comparisons.map(comparisonFunction));
