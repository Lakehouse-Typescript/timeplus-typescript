import {
	type Column,
	ColumnConst,
	ColumnNullable,
	ColumnVector,
	ColumnWide,
	type NumberArray,
	type VectorKind,
	type WideKind,
} from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import {
	type DataType,
	isDateOrDateTime,
	isDecimal,
	isInterval,
	isNullable,
	isTuple,
	makeNullable,
	removeNullable,
	types,
} from "../../types/index.ts";
import {
	type Argument,
	type ArgumentInfo,
	executeFunction,
	type FunctionContext,
	type FunctionDefinition,
	findFunction,
	resolveReturnType,
} from "../function.ts";
import { isAggregateState, multiplyStates, plusStates } from "./aggregate-states.ts";
import {
	divideDoubles,
	minusBigs,
	minusDoubles,
	minusInts,
	multiplyBigs,
	multiplyDoubles,
	multiplyInts,
	plusBigs,
	plusDoubles,
	plusInts,
	positiveRemainderDoubles,
	quotientBigs,
	quotientDoubles,
	quotientSingles,
	quotientUnsigned,
	remainderBigs,
	remainderDoubles,
	remainderUnsigned,
} from "./arithmetic-loops.ts";
import { type DecimalOperation, decimalArithmetic, decimalResult } from "./decimal-arithmetic.ts";
import { register } from "./define.ts";
import { floatToWide } from "./extended.ts";
import {
	areInts,
	type BigLoop,
	bigintReader,
	convertIntegers,
	type DoubleLoop,
	doubleSource,
	type IntLoop,
	integerLimits,
	type NumberShape,
	numberShape,
	runBigints,
	runBigs,
	runDoubles,
	runInts,
	toSignedKind,
	typeOfShape,
	wrapBigint,
} from "./numbers.ts";
import { runWide, type WideOperation } from "./wide-loops.ts";

const nextSize = (bytes: number) => (bytes < 8 ? bytes * 2 : bytes);

/** Two operands and what to make of them. */
export interface Operation {
	readonly a: Column;
	readonly b: Column;
	readonly left: NumberShape;
	readonly right: NumberShape;
	readonly result: NumberShape;
	readonly rows: number;
}

/** What an operator does with numbers and with types that act like numbers. */
export interface BinaryOperator {
	readonly name: string;
	readonly aliases?: readonly string[];
	/** The type for two numbers, `undefined` if they do not go together. */
	numbers(left: NumberShape, right: NumberShape): DataType | undefined;
	run(operation: Operation): Column;
	readonly decimals?: DecimalOperation;
	/** Types with a meaning of their own: dates, intervals, tuples, strings. `undefined` leaves them to the rules for numbers. */
	special?(left: ArgumentInfo, right: ArgumentInfo, context: FunctionContext): Special | undefined;
	/** Null if the right side is zero. */
	readonly nullOnZero?: boolean;
	/** Fails if the right side is zero; so what stands under a null there must not be zero. */
	readonly failsOnZero?: boolean;
	readonly monotonicity?: FunctionDefinition["monotonicity"];
}

export interface Special {
	readonly type: DataType;
	execute(args: readonly Argument[], rows: number, context: FunctionContext): Column;
}

function wrongTypes(name: string, left: DataType, right: DataType): never {
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal types ${left.name} and ${right.name} of arguments of function ${name}`);
}

/** Addresses count as numbers here. */
function asNumber(type: DataType): DataType {
	return type.id === "ipv4" ? types.uint32 : type;
}

function resolveBinary(operator: BinaryOperator, args: readonly ArgumentInfo[], context: FunctionContext): DataType {
	const [first, second] = args as [ArgumentInfo, ArgumentInfo];
	const special = operator.special?.(first, second, context);
	if (special) return special.type;
	const left = asNumber(first.type);
	const right = asNumber(second.type);
	const leftShape = numberShape(left);
	const rightShape = numberShape(right);
	let result: DataType | undefined;
	if (leftShape && rightShape) result = operator.numbers(leftShape, rightShape);
	else if (operator.decimals && (isDecimal(left) || isDecimal(right))) {
		if ((isDecimal(left) || leftShape) && (isDecimal(right) || rightShape)) {
			result = decimalResult(operator.decimals, left, right, context.settings.bool("decimal_check_overflow"));
		}
	}
	return result ?? wrongTypes(operator.name, left, right);
}

function runBinary(
	operator: BinaryOperator,
	args: readonly Argument[],
	resultType: DataType,
	rows: number,
	context: FunctionContext,
): Column {
	const [first, second] = args as [Argument, Argument];
	const special = operator.special?.(first, second, context);
	if (special) return special.execute(args, rows, context);
	const leftType = asNumber(first.type);
	const rightType = asNumber(second.type);
	const left = numberShape(leftType);
	const right = numberShape(rightType);
	if (left && right) return operator.run({ a: first.column, b: second.column, left, right, result: numberShape(resultType)!, rows });
	const checked = context.settings.bool("decimal_check_overflow");
	return decimalArithmetic(operator.decimals!, first.column, leftType, second.column, rightType, resultType, rows, checked);
}

/** Makes a function out of an operator. */
export function binaryFunction(operator: BinaryOperator): FunctionDefinition {
	const { name, aliases, monotonicity } = operator;
	const base = { name, arity: 2, ...(aliases && { aliases }), ...(monotonicity && { monotonicity }) };
	if (!operator.nullOnZero) {
		return {
			...base,
			...((operator.failsOnZero || name === "divide") && { nullFill: 1 }),
			cheap: (args) => {
				if (name === "divide") return !args.some(({ type }) => isDecimal(removeNullable(type)));
				return !operator.failsOnZero || args[1]!.isConst;
			},
			returnType: (args, context) => resolveBinary(operator, args, context),
			execute: (args, resultType, rows, context) => runBinary(operator, args, resultType, rows, context),
		};
	}
	return {
		...base,
		ownNulls: true,
		cheap: true,
		returnType(args, context) {
			if (args.some(({ type }) => isNullable(type) && type.onlyNull)) return makeNullable(types.nothing);
			const plain = args.map((arg) => ({ ...arg, type: removeNullable(arg.type) }));
			return makeNullable(resolveBinary(operator, plain, context));
		},
		execute(args, resultType, rows, context) {
			const inner = removeNullable(resultType);
			if (args.some(({ type }) => isNullable(type) && type.onlyNull)) return resultType.defaults(rows);
			const nulls = new Uint8Array(rows);
			const plain = args.map((arg): Argument => {
				const type = removeNullable(arg.type);
				if (!(arg.column.full() instanceof ColumnNullable)) return { ...arg, type };
				const column = arg.column.isConst
					? new ColumnConst(((arg.column as ColumnConst).data as ColumnNullable).nested, rows)
					: (arg.column as ColumnNullable).nested;
				for (let row = 0; row < rows; row++) if (arg.column.isNullAt(row)) nulls[row] = 1;
				return { name: arg.name, type, column };
			});
			const divisor = plain[1]!.column.full();
			for (let row = 0; row < rows; row++) if (divisor.isDefaultAt(row)) nulls[row] = 1;
			const [left, right] = plain as [Argument, Argument];
			// Where the result is null anyway, 0 / 1 cannot fail. Floats never do.
			const isFloat = name === "divide_or_null" && inner.id === "float64";
			const safe = isFloat
				? plain
				: [
						{ ...left, column: replaceWhere(left.column.full(), nulls, 0) },
						{ ...right, column: replaceWhere(divisor, nulls, 1) },
					];
			return new ColumnNullable(runBinary(operator, safe, inner, rows, context).full(), nulls);
		},
	};
}

/** Puts a number in all rows where the mask is set. */
export function replaceWhere(column: Column, mask: Uint8Array, value: number): Column {
	if (!mask.includes(1)) return column;
	if (column instanceof ColumnWide) {
		const data = column.data.slice();
		for (let row = 0; row < mask.length; row++) {
			if (mask[row] === 0) continue;
			data.fill(0n, row * column.words, (row + 1) * column.words);
			data[row * column.words] = BigInt(value);
		}
		return new ColumnWide(column.kind, data);
	}
	const { kind, data } = column as ColumnVector;
	const copy = data.slice() as NumberArray;
	const filler = (kind === "i64" || kind === "u64" ? BigInt(value) : value) as number;
	for (let row = 0; row < mask.length; row++) if (mask[row] !== 0) copy[row] = filler;
	return new ColumnVector(kind, copy);
}

interface Loops {
	readonly doubles: DoubleLoop;
	readonly ints: IntLoop;
	readonly bigs: BigLoop;
	readonly wide: WideOperation;
}

/** Runs an operation that gives the same low bits whatever the size it is computed in. */
export function runLoops(loops: Loops, { a, b, left, right, result, rows }: Operation, exactBytes = 4): Column {
	if (result.float) return runDoubles(loops.doubles, a, b, result.kind as VectorKind, rows);
	if ((result.kind === "i64" || result.kind === "u64") && areInts(a, b)) return runInts(loops.ints, a, b, result.kind, rows);
	const bytes = Math.max(left.bytes, right.bytes);
	if (bytes > 8) return runWide(loops.wide, a, b, result.kind as WideKind, rows);
	const run = bytes > exactBytes || left.bytes + right.bytes > 2 * exactBytes ? runBigs : undefined;
	return run ? run(loops.bigs, a, b, result.kind as VectorKind, rows) : runDoubles(loops.doubles, a, b, result.kind as VectorKind, rows);
}

const additive = (left: NumberShape, right: NumberShape): DataType | undefined =>
	typeOfShape(left.signed || right.signed, left.float || right.float, nextSize(Math.max(left.bytes, right.bytes)));

const isAnyNumber = (type: DataType) => type.isNumber || isDecimal(type) || type.id === "ipv4";

/** Hands a call to another function. */
function delegate(
	name: string,
	args: readonly ArgumentInfo[],
	order: readonly number[],
	context: FunctionContext,
	result?: DataType,
): Special {
	const definition = findFunction(name);
	if (!definition) throw new DbError("UNKNOWN_FUNCTION", `Unknown function ${name}`);
	const infos = order.map((i) => args[i]!);
	return {
		type: result ?? resolveReturnType(definition, infos, context),
		execute(columns, rows, executeContext) {
			const ordered = order.map((i) => columns[i]!);
			const type = resolveReturnType(definition, ordered, executeContext);
			return executeFunction(definition, ordered, type, rows, executeContext);
		},
	};
}

/** Dates with numbers and intervals, intervals with intervals, tuples with tuples, states with states. */
function specialAddition(sign: "plus" | "minus") {
	const verb = sign === "plus" ? "add" : "subtract";
	return (first: ArgumentInfo, second: ArgumentInfo, context: FunctionContext): Special | undefined => {
		const args = [first, second];
		const left = first.type;
		const right = second.type;
		const leftDate = isDateOrDateTime(left);
		const rightDate = isDateOrDateTime(right);
		if (sign === "plus" && isAggregateState(left) && isAggregateState(right)) return plusStates(left, right);
		if (leftDate !== rightDate) {
			const date = leftDate ? left : right;
			const other = leftDate ? right : left;
			const order = leftDate ? [0, 1] : [1, 0];
			if (isInterval(other) || other.isNumber || isDecimal(other)) {
				if (rightDate && sign === "minus") {
					throw new DbError(
						"ILLEGAL_TYPE_OF_ARGUMENT",
						"Wrong order of arguments for function minus: argument of type Interval cannot be first",
					);
				}
				const unit = isInterval(other) ? other.unit : date.id === "date" || date.id === "date32" ? "day" : "second";
				// Whether the number is fit for that is checked when there are rows.
				const infos = args.map((arg) => (arg.type === other ? { name: arg.name, type: types.int64 } : arg));
				const special = delegate(`${verb}_${unit}s`, infos, order, context);
				return {
					type: special.type,
					execute: (columns, rows, executeContext) =>
						special.execute(
							columns.map((arg) => (isInterval(arg.type) ? { ...arg, type: types.int64 } : arg)),
							rows,
							executeContext,
						),
				};
			}
			if (isTuple(other)) {
				if (rightDate && sign === "minus") {
					throw new DbError(
						"ILLEGAL_TYPE_OF_ARGUMENT",
						"Wrong order of arguments for function minus: argument of tuple type cannot be first",
					);
				}
				return delegate(`${verb}_tuple_of_intervals`, args, order, context);
			}
		}
		if (isTuple(left) && isTuple(right)) return delegate(`tuple_${sign}`, args, [0, 1], context);
		if (isInterval(right) && (isTuple(left) ? left.elements.every(isInterval) : isInterval(left) && left.unit !== right.unit)) {
			return delegate(`${verb}_interval`, args, [0, 1], context);
		}
		const run = sign === "plus" ? plusBigs : minusBigs;
		if (isInterval(left) && isInterval(right)) {
			return { type: left, execute: ([a, b], rows) => runBigs(run, a!.column, b!.column, "i64", rows) };
		}
		// Only the same kind of date can be taken away.
		if (sign === "minus" && left.id === right.id && (left.id === "date" || left.id === "datetime")) {
			return { type: types.int32, execute: ([a, b], rows) => runDoubles(minusDoubles, a!.column, b!.column, "i32", rows) };
		}
		return undefined;
	};
}

function tupleByNumber(name: "multiply" | "divide") {
	return (first: ArgumentInfo, second: ArgumentInfo, context: FunctionContext): Special | undefined => {
		const args = [first, second];
		const left = first.type;
		const right = second.type;
		if (name === "multiply") {
			if (isTuple(left) && isTuple(right)) return delegate("dot_product", args, [0, 1], context);
			const states = isAggregateState(left) ? 0 : isAggregateState(right) ? 1 : -1;
			if (states >= 0 && ["uint8", "uint16", "uint32", "uint64"].includes(args[1 - states]!.type.id)) return multiplyStates(args, states);
		}
		if (isTuple(left) && right.isNumber) return delegate(`tuple_${name}_by_number`, args, [0, 1], context);
		if (isTuple(right) && left.isNumber) {
			if (name === "divide") {
				throw new DbError(
					"ILLEGAL_TYPE_OF_ARGUMENT",
					"Wrong order of arguments for function divide: argument of numeric type cannot be first",
				);
			}
			return delegate("tuple_multiply_by_number", args, [1, 0], context);
		}
		return undefined;
	};
}

const plusLoops: Loops = { doubles: plusDoubles, ints: plusInts, bigs: plusBigs, wide: "plus" };
const minusLoops: Loops = { doubles: minusDoubles, ints: minusInts, bigs: minusBigs, wide: "minus" };
const multiplyLoops: Loops = { doubles: multiplyDoubles, ints: multiplyInts, bigs: multiplyBigs, wide: "multiply" };

const plus: BinaryOperator = {
	name: "plus",
	numbers: additive,
	run: (operation) => runLoops(plusLoops, operation),
	decimals: "plus",
	special: specialAddition("plus"),
};

const minus: BinaryOperator = {
	name: "minus",
	numbers: (left, right) => additive({ ...left, signed: true }, right),
	run: (operation) => runLoops(minusLoops, operation),
	decimals: "minus",
	special: specialAddition("minus"),
};

const multiply: BinaryOperator = {
	name: "multiply",
	numbers: additive,
	// The product of two numbers of 32 bits may not fit into a double.
	run: (operation) =>
		runLoops(multiplyLoops, operation, operation.left.bytes + operation.right.bytes > 6 && !operation.result.float ? 0 : 4),
	decimals: "multiply",
	special: tupleByNumber("multiply"),
};

const divide: BinaryOperator = {
	name: "divide",
	numbers: () => types.float64,
	run: ({ a, b, rows }) => runDoubles(divideDoubles, a, b, "f64", rows),
	decimals: "divide",
	special: tupleByNumber("divide"),
};

/** What stands in the way of dividing integers. */
const obstacle = { zero: 1, minimum: 2 } as const;

/** Marks rows where a division would fail: by zero, or the smallest number by -1. */
function findBadRows({ a, b, left, right, rows }: Operation): Uint8Array | undefined {
	const divisor = b instanceof ColumnConst ? b.data : b;
	const big = divisor.kind === "i64" || divisor.kind === "u64";
	const wide = divisor instanceof ColumnWide;
	const values = wide ? undefined : (divisor as ColumnVector).data;
	const mayBeZero = values ? (values as unknown as { includes(value: unknown): boolean }).includes(big ? 0n : 0) : true;
	const checkMinimum = left.signed && right.signed;
	const mayBeMinusOne =
		checkMinimum && (values ? (values as unknown as { includes(value: unknown): boolean }).includes(big ? -1n : -1) : true);
	if (!mayBeZero && !mayBeMinusOne) return undefined;
	const bad = new Uint8Array(rows);
	let found = false;
	// For floats C++ takes the smallest positive number.
	const smallest = 2 ** (left.bytes === 4 ? -126 : -1022);
	const [lowest] = integerLimits(left.kind);
	const isMinimum = (value: number | bigint) => (left.float ? value === smallest : BigInt(value) === lowest);
	for (let row = 0; row < rows; row++) {
		const at = b.isConst ? 0 : row;
		const value = divisor.get(at) as number | bigint;
		if (value === 0 || value === 0n) bad[row] = obstacle.zero;
		else if (checkMinimum && (value === -1 || value === -1n) && isMinimum(a.get(row) as number | bigint)) bad[row] = obstacle.minimum;
		else continue;
		found = true;
	}
	return found ? bad : undefined;
}

function failDivision(bad: Uint8Array): never {
	const reason = bad.find((value) => value !== 0);
	throw new DbError("ILLEGAL_DIVISION", reason === obstacle.zero ? "Division by zero" : "Division of minimal signed number by minus one");
}

/** Runs a division of integers for rows where it is possible. Rows where it is not fail, or give 0. */
function guardedDivision(operation: Operation, zeroOnError: boolean, run: (operation: Operation) => Column): Column {
	const bad = findBadRows(operation);
	if (!bad) return run(operation);
	if (!zeroOnError) failDivision(bad);
	const mask = bad.map((value) => (value === 0 ? 0 : 1));
	const { a, b } = operation;
	return run({ ...operation, a: replaceWhere(a.full(), mask, 0), b: replaceWhere(b.full(), mask, 1) });
}

const hugeMessage = "Cannot perform integer division on infinite or too large floating point numbers";

function checkFloats(column: Column, shape: NumberShape, rows: number): void {
	if (!shape.float) return;
	const read = doubleSource(column);
	const limit = shape.bytes === 4 ? 3.4028234663852886e38 : Number.MAX_VALUE;
	for (let start = 0; start < rows; start += 4096) {
		const count = Math.min(4096, rows - start);
		const values = read(start, count);
		for (let i = 0; i < count; i++) if (!(Math.abs(values[i]!) < limit)) throw new DbError("ILLEGAL_DIVISION", hugeMessage);
	}
}

function checkOperands({ a, b, left, right, rows }: Operation): void {
	checkFloats(a, left, rows);
	checkFloats(b, right, rows);
}

/** `int_div` where one side is a float: the floats are divided and the fraction is cut off. */
function floatQuotient(operation: Operation): Column {
	checkOperands(operation);
	const { a, b, left, right, result, rows } = operation;
	const single = left.kind !== "f64" && right.kind !== "f64";
	const quotient = runDoubles(single ? quotientSingles : divideDoubles, a, b, "f64", rows);
	const data = quotient.data as Float64Array;
	const [least, most] = integerLimits(result.kind).map(Number) as [number, number];
	for (let row = 0; row < rows; row++) {
		const value = data[row]!;
		if (!(value < most && value > least)) {
			throw new DbError("ILLEGAL_DIVISION", "Cannot perform integer division, because it will produce infinite or too large number");
		}
	}
	if (result.bytes > 8) return runBigints((row) => floatToWide(data[row]!, single), result.kind, rows);
	const one = new ColumnConst(ColumnVector.of("f64", [1]), rows);
	return runDoubles(quotientDoubles, quotient, one, result.kind as VectorKind, rows);
}

function integerQuotient(operation: Operation): Column {
	const { left, right, result, rows } = operation;
	if (left.float || right.float) return floatQuotient(operation);
	let { a, b } = operation;
	const signed = left.signed || right.signed;
	if (signed) {
		// If one side is signed, the bits of the other are taken as signed too, so 200::uint8 becomes -56.
		a = convertIntegers(a, toSignedKind(left.kind));
		b = convertIntegers(b, toSignedKind(left.bytes <= right.bytes ? right.kind : left.kind));
	}
	const bytes = Math.max(left.bytes, right.bytes);
	if (bytes > 8) {
		const x = bigintReader(a);
		const y = bigintReader(b);
		return runBigints((row) => x(row) / y(row), result.kind, rows);
	}
	if (bytes === 8) return runBigs(signed ? quotientBigs : quotientUnsigned, a, b, result.kind as VectorKind, rows);
	return runDoubles(quotientDoubles, a, b, result.kind as VectorKind, rows);
}

/** Proton divides numbers of 32 and 64 bits by a constant of the same signedness in another way, and that has no error for -1. */
function isFastConstant({ a, b, left, right }: Operation): boolean {
	return (
		!a.isConst &&
		b.isConst &&
		!left.float &&
		!right.float &&
		left.signed === right.signed &&
		(left.bytes === 4 || left.bytes === 8) &&
		right.bytes <= 8
	);
}

function negated(column: Column, kind: VectorKind, rows: number): Column {
	const zero = new ColumnConst(ColumnVector.of(kind, [kind === "i64" ? 0n : 0]), rows);
	return kind === "i64" ? runBigs(minusBigs, zero, column, kind, rows) : runDoubles(minusDoubles, zero, column, kind, rows);
}

function intDivOperator(name: string, onError: "fail" | "zero" | "null"): BinaryOperator {
	return {
		name,
		numbers: (left, right) => typeOfShape(left.signed || right.signed, false, left.bytes),
		run(operation) {
			if (onError === "fail" && operation.right.signed && isFastConstant(operation) && Number(operation.b.get(0)) === -1) {
				return negated(operation.a, operation.left.kind as VectorKind, operation.rows);
			}
			if (onError === "fail") {
				if (operation.left.float || operation.right.float) checkOperands(operation);
				return guardedDivision(signedOperation(operation), false, integerQuotient);
			}
			return guardedDivision(operation, true, (safe) => guardedDivision(signedOperation(safe), false, integerQuotient));
		},
		...(onError !== "null" && { decimals: onError === "zero" ? "int_div_or_zero" : "int_div" }),
		failsOnZero: onError === "fail",
		nullOnZero: onError === "null",
	};
}

/** The operation as {@link findBadRows} should see it: with both sides signed if one is. */
function signedOperation(operation: Operation): Operation {
	const { left, right } = operation;
	if (left.signed === right.signed || left.float || right.float) return operation;
	const a = convertIntegers(operation.a, toSignedKind(left.kind));
	const kind = toSignedKind(left.bytes <= right.bytes ? right.kind : left.kind);
	return {
		...operation,
		a,
		b: convertIntegers(operation.b, kind),
		left: { ...left, signed: true, kind: toSignedKind(left.kind) },
		right: { signed: true, float: false, bytes: Math.max(left.bytes, right.bytes), kind },
	};
}

/** The kind that C++ computes a remainder in. */
function commonKind(left: NumberShape, right: NumberShape): VectorKind | WideKind {
	if (left.bytes > 8 || right.bytes > 8) return left.bytes <= right.bytes ? right.kind : left.kind;
	if (left.bytes === 8 || right.bytes === 8) return left.kind === "u64" || right.kind === "u64" ? "u64" : "i64";
	return left.kind === "u32" || right.kind === "u32" ? "u32" : "i32";
}

function integerRemainder({ a, b, left, right, result, rows }: Operation): Column {
	const kind = commonKind(left, right);
	if (left.bytes > 8 || right.bytes > 8) {
		const x = bigintReader(convertIntegers(a, kind));
		const y = bigintReader(convertIntegers(b, kind));
		return runBigints((row) => x(row) % y(row), result.kind, rows);
	}
	const out = result.kind as VectorKind;
	if (kind === "i64" || kind === "u64") return runBigs(kind === "i64" ? remainderBigs : remainderUnsigned, a, b, out, rows);
	const change = kind === "u32" && (left.signed || right.signed);
	return runDoubles(remainderDoubles, change ? convertIntegers(a, kind) : a, change ? convertIntegers(b, kind) : b, out, rows);
}

function fastRemainder(operation: Operation): Column | undefined {
	const { a, b, left, right, result, rows } = operation;
	const divisor = BigInt(b.get(0) as number | bigint);
	const [least, most] = integerLimits(left.kind);
	if (divisor === 1n || divisor === -1n)
		return new ColumnConst(ColumnVector.of(result.kind as VectorKind, [isBig(result) ? 0n : 0]), rows).full();
	if (divisor > most || (left.signed && divisor < least)) return convertIntegers(a, result.kind);
	if (divisor !== 0n && right.signed && divisor === integerLimits(right.kind)[0]) {
		throw new DbError("ILLEGAL_DIVISION", "Division by the most negative number");
	}
	if (left.signed && divisor !== 0n) {
		const size = divisor < 0n ? -divisor : divisor;
		if ((size & (size - 1n)) === 0n) {
			// Proton takes the low bits, so the remainder of a negative number is positive here.
			const read = bigintReader(a);
			return runBigints((row) => wrapBigint(read(row) & (size - 1n), result.kind), result.kind, rows);
		}
	}
	return undefined;
}

const isBig = (shape: NumberShape) => shape.kind === "i64" || shape.kind === "u64";

const remainderType = (left: NumberShape, right: NumberShape): DataType | undefined =>
	left.float || right.float ? types.float64 : typeOfShape(left.signed, false, left.signed ? nextSize(right.bytes) : right.bytes);

/** Dates count as numbers on the left side of a remainder. */
function dateRemainder(run: (operation: Operation) => Column) {
	return (first: ArgumentInfo, second: ArgumentInfo): Special | undefined => {
		const { id } = first.type;
		const right = numberShape(second.type.id === "ipv4" ? types.uint32 : second.type);
		if ((id !== "date" && id !== "datetime") || !right || right.bytes > 8) return undefined;
		const left = numberShape(id === "date" ? types.uint16 : types.uint32)!;
		const type = right.float ? types.float64 : second.type;
		return { type, execute: ([a, b], rows) => run({ a: a!.column, b: b!.column, left, right, result: numberShape(type)!, rows }) };
	};
}

function moduloOperator(name: string, onError: "fail" | "zero" | "null", aliases: readonly string[] = [], legacy = false): BinaryOperator {
	const run = (operation: Operation): Column => {
		const { a, b, rows } = operation;
		if (operation.result.float) return runDoubles(remainderDoubles, a, b, "f64", rows);
		const fast = name === "modulo" && isFastConstant(operation) ? fastRemainder(operation) : undefined;
		return fast ?? guardedDivision(operation, onError !== "fail", integerRemainder);
	};
	return {
		name,
		aliases,
		numbers: legacy
			? (left, right) => (left.float || right.float ? types.float64 : typeOfShape(left.signed || right.signed, false, right.bytes))
			: remainderType,
		run,
		...(onError === "fail" && !legacy && { special: dateRemainder(run) }),
		failsOnZero: onError === "fail",
		nullOnZero: onError === "null",
	};
}

/** A negative remainder cannot be mended if the divisor has no positive counterpart. */
function failOnLowestDivisor(rest: Float64Array, a: Column, b: Column, right: NumberShape): void {
	const [lowest] = integerLimits(right.kind);
	for (let row = 0; row < rest.length; row++) {
		if (rest[row]! > 0 && BigInt(b.get(row) as number | bigint) === lowest && Number(a.get(row)) < 0) {
			throw new DbError("ILLEGAL_DIVISION", "Division by the most negative number");
		}
	}
}

function positiveModuloOperator(name: string, onError: "fail" | "null", aliases: readonly string[]): BinaryOperator {
	const run = (operation: Operation): Column => {
		const { a, b, left, right, result, rows } = operation;
		if (result.float) {
			const rest = runDoubles(left.signed ? positiveRemainderDoubles : remainderDoubles, a, b, "f64", rows);
			if (right.signed && !right.float) failOnLowestDivisor(rest.data as Float64Array, a, b, right);
			return rest;
		}
		return guardedDivision(operation, onError !== "fail", (guarded) => {
			const middle = numberShape(remainderType(left, right)!)!;
			const rest = integerRemainder({ ...guarded, result: middle });
			if (!left.signed) return convertIntegers(rest, result.kind);
			const x = bigintReader(rest);
			const y = bigintReader(guarded.b);
			const least = right.signed ? integerLimits(right.kind)[0] : undefined;
			return runBigints(
				(row) => {
					const value = x(row);
					if (value >= 0n) return value;
					const divisor = y(row);
					if (divisor === least) throw new DbError("ILLEGAL_DIVISION", "Division by the most negative number");
					return value + (divisor < 0n ? -divisor : divisor);
				},
				result.kind,
				rows,
			);
		});
	};
	return {
		name,
		aliases,
		numbers: (left, right) => (left.float || right.float ? types.float64 : typeOfShape(false, false, right.bytes)),
		run,
		...(onError === "fail" && { special: dateRemainder(run) }),
		failsOnZero: onError === "fail",
		nullOnZero: onError === "null",
	};
}

/** `x + c`, `x - c`, `x / c` and `c / x` keep the order of `x`, or turn it around. A single value has no order to change. */
function monotonicityOf(name: "plus" | "minus" | "divide" | "int_div"): FunctionDefinition["monotonicity"] {
	return (type, left, right, args) => {
		const constant = args.findIndex((arg) => arg.constant);
		if (constant < 0) return undefined;
		const value = Number(args[constant]!.constant!.get(0));
		if (Number.isNaN(value)) return undefined;
		const isDivision = name === "divide" || name === "int_div";
		const isPoint = left !== null && left === right;
		if (isDivision && constant === 1 && (value !== 0 || isPoint)) return { increasing: isPoint || value > 0, always: value !== 0 };
		if (left === null || right === null || !isAnyNumber(removeNullable(type))) return undefined;
		if (isPoint) return { increasing: true };
		if (isDivision) {
			if (constant === 1) return undefined;
			if (value === 0) return { increasing: true };
			const [first, last] = [Number(left), Number(right)];
			if (!((first < 0 && last < 0) || (first > 0 && last > 0))) return undefined;
			return { increasing: value > 0 === first < 0 };
		}
		// Integers may wrap around; doubles tell well enough whether that can happen.
		const shape = numberShape(removeNullable(type));
		if (shape && !shape.float) {
			const change = name === "plus" ? value : constant === 1 ? -value : value;
			const bounds = [Number(left), Number(right)].map((bound) => (name === "minus" && constant === 0 ? change - bound : bound + change));
			const [least, most] = integerLimits(shape.kind).map(Number) as [number, number];
			if (shape.bytes >= 8 && bounds.some((bound) => bound <= least || bound >= most)) return undefined;
		}
		return { increasing: !(name === "minus" && constant === 0) };
	};
}

const operators: readonly BinaryOperator[] = [
	{ ...plus, monotonicity: monotonicityOf("plus") },
	{ ...minus, monotonicity: monotonicityOf("minus") },
	multiply,
	{ ...divide, monotonicity: monotonicityOf("divide") },
	{ name: "divide_or_null", numbers: divide.numbers, run: divide.run, nullOnZero: true },
	{ ...intDivOperator("int_div", "fail"), monotonicity: monotonicityOf("int_div") },
	intDivOperator("int_div_or_zero", "zero"),
	intDivOperator("int_div_or_null", "null"),
	moduloOperator("modulo", "fail", ["mod"]),
	moduloOperator("modulo_legacy", "fail", [], true),
	moduloOperator("modulo_or_zero", "zero"),
	moduloOperator("modulo_or_null", "null", ["mod_or_null"]),
	positiveModuloOperator("positive_modulo", "fail", ["pmod"]),
	positiveModuloOperator("positive_modulo_or_null", "null", ["pmod_or_null"]),
];

register(...operators.map(binaryFunction));
