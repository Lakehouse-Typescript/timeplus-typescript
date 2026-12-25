// biome-ignore-all lint/complexity/useMathMinMax: Math.min treats nan in another way and takes no bigint
import { type Column, ColumnVector, type VectorKind, type WideKind } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { type DataType, type DecimalId, DecimalType, isDecimal, maxDecimalPrecision, types } from "../../types/index.ts";
import { divideDoubles, minusDoubles, multiplyDoubles, plusDoubles } from "./arithmetic-loops.ts";
import { bigintReader, chunkSize, doubleSource, integerLimits, numberShape, runBigints, runDoubles, wrapBigint } from "./numbers.ts";
import { hasOverflow, runWide, scaleWide } from "./wide-loops.ts";

export type DecimalOperation = "plus" | "minus" | "multiply" | "divide" | "int_div" | "int_div_or_zero" | "least" | "greatest";

const sizeOrder: readonly DecimalId[] = ["decimal32", "decimal64", "decimal128", "decimal256"];
const isDivision = (operation: DecimalOperation) => operation === "divide" || operation === "int_div" || operation === "int_div_or_zero";

/** The type of arithmetic with at least one decimal, or `undefined` if it is not possible. */
export function decimalResult(operation: DecimalOperation, left: DataType, right: DataType, checked: boolean): DataType | undefined {
	if (isDecimal(left) && isDecimal(right)) {
		const id = sizeOrder[Math.max(sizeOrder.indexOf(left.id), sizeOrder.indexOf(right.id))]!;
		if (isDivision(operation) && checked && left.scale + right.scale > maxDecimalPrecision[id]) {
			throw new DbError("DECIMAL_OVERFLOW", "Overflow during decimal division");
		}
		if (isDivision(operation) && left.scale < right.scale) {
			throw new DbError("ARGUMENT_OUT_OF_BOUND", "Decimal result's scale is less than argument's one");
		}
		const scale =
			operation === "multiply" ? left.scale + right.scale : isDivision(operation) ? left.scale : Math.max(left.scale, right.scale);
		if (scale > maxDecimalPrecision[id]) throw new DbError("ARGUMENT_OUT_OF_BOUND", `Scale ${scale} is out of bounds`);
		return DecimalType.widest(id, scale);
	}
	const decimal = isDecimal(left) ? left : right;
	const other = isDecimal(left) ? right : left;
	const shape = numberShape(other);
	if (!shape) return undefined;
	return shape.float ? types.float64 : decimal;
}

/** Decimals as doubles, or other numbers as they are. */
function toDoubles(column: Column, type: DataType, rows: number): Column {
	const divisor = isDecimal(type) ? 10 ** type.scale : 1;
	return runDoubles(divideDoubles, column, types.float64.constant(divisor, rows), "f64", rows);
}

type Step = (a: bigint, b: bigint) => bigint;

const steps: Record<DecimalOperation, Step> = {
	plus: (a, b) => a + b,
	minus: (a, b) => a - b,
	multiply: (a, b) => a * b,
	divide: (a, b) => a / b,
	int_div: (a, b) => a / b,
	int_div_or_zero: (a, b) => a / b,
	least: (a, b) => (a < b ? a : b),
	greatest: (a, b) => (a > b ? a : b),
};

const doubleLoops = { plus: plusDoubles, minus: minusDoubles, multiply: multiplyDoubles };

/** Computes a decimal of up to 64 bits in doubles as long as all numbers stay so small that this is exact. */
function runExactDoubles(
	operation: "plus" | "minus" | "multiply",
	a: Column,
	b: Column,
	factorA: number,
	factorB: number,
	kind: VectorKind,
	rows: number,
): Column | undefined {
	const left = doubleSource(a);
	const right = doubleSource(b);
	const loop = doubleLoops[operation];
	const data = new Float64Array(rows);
	const scaledA = new Float64Array(chunkSize);
	const scaledB = new Float64Array(chunkSize);
	const limit = kind === "i32" ? 0x7fffffff : Number.MAX_SAFE_INTEGER;
	for (let start = 0; start < rows; start += chunkSize) {
		const count = Math.min(chunkSize, rows - start);
		const x = scale(left(start, count), factorA, scaledA, count, limit);
		const y = scale(right(start, count), factorB, scaledB, count, limit);
		if (!x || !y) return undefined;
		const out = data.subarray(start, start + count);
		loop(x, y, out, count);
		if (largest(out) > limit) return undefined;
	}
	const zero = types.float64.constant(0, rows);
	return runDoubles(plusDoubles, new ColumnVector("f64", data), zero, kind, rows);
}

function largest(values: Float64Array): number {
	let result = 0;
	for (let i = 0; i < values.length; i++) {
		const size = Math.abs(values[i]!);
		if (size > result) result = size;
	}
	return result;
}

function scale(source: Float64Array, factor: number, out: Float64Array, count: number, limit: number): Float64Array | undefined {
	let most = 0;
	for (let i = 0; i < count; i++) {
		const value = source[i]! * factor;
		out[i] = value;
		const size = Math.abs(value);
		if (size > most) most = size;
	}
	return most > limit ? undefined : out;
}

/** Arithmetic with at least one decimal. The columns have no nulls. */
export function decimalArithmetic(
	operation: DecimalOperation,
	a: Column,
	leftType: DataType,
	b: Column,
	rightType: DataType,
	resultType: DataType,
	rows: number,
	checked: boolean,
): Column {
	if (!isDecimal(resultType)) {
		const x = toDoubles(a, leftType, rows);
		const y = toDoubles(b, rightType, rows);
		const run = floatOperations[operation];
		return run(x, y, resultType, rows);
	}
	const { scale: resultScale } = resultType;
	const kind = resultType.kind as VectorKind | WideKind;
	const left = isDecimal(leftType) ? leftType.scale : undefined;
	const right = isDecimal(rightType) ? rightType.scale : undefined;
	const step = steps[operation];
	const [least, most] = integerLimits(kind);
	const readA = bigintReader(a);
	const readB = bigintReader(b);
	// Proton does not notice when a product of 128 or 256 bits is too large.
	const checksProducts = checked && (kind === "i32" || kind === "i64");

	if (isDivision(operation)) {
		// Dividing by a decimal of scale s needs s more digits on the left, and 2s if the left side is a whole number.
		const overflow = () => new DbError("DECIMAL_OVERFLOW", "The decimal math overflow");
		let factor = right === undefined ? 1n : 10n ** BigInt(right);
		if (right !== undefined && left === undefined) factor *= factor;
		if (checksProducts && factor > most && rows > 0) throw overflow();
		factor = wrapBigint(factor, kind);
		return runBigints(
			(row) => {
				const divisor = wrapBigint(readB(row), kind);
				let dividend = wrapBigint(readA(row), kind) * factor;
				if (dividend < least || dividend > most) {
					if (checksProducts && right !== undefined) throw overflow();
					dividend = wrapBigint(dividend, kind);
				}
				if (divisor === 0n || (divisor === -1n && dividend === least)) {
					if (operation === "int_div_or_zero") return 0n;
					throw new DbError("ILLEGAL_DIVISION", divisor === 0n ? "Division by zero" : "Division of minimal signed number by minus one");
				}
				return dividend / divisor;
			},
			kind,
			rows,
		);
	}

	const multiplies = operation === "multiply";
	const factorA = multiplies ? 1n : 10n ** BigInt(resultScale - (left ?? 0));
	const factorB = multiplies ? 1n : 10n ** BigInt(resultScale - (right ?? 0));
	const compares = operation === "least" || operation === "greatest";
	if ((kind === "i32" || kind === "i64") && !compares) {
		const exact = runExactDoubles(operation as "plus", a, b, Number(factorA), Number(factorB), kind, rows);
		if (exact) return exact;
	}
	if ((kind === "i128" || kind === "i256") && !compares) {
		const name = operation as "plus";
		const [x, y] = [scaleWide(a, factorA, kind, rows), scaleWide(b, factorB, kind, rows)];
		const result = runWide(name, x, y, kind, rows);
		// If something is too large, the loop below tells what is wrong.
		if (multiplies || !checked || !hasOverflow(name, x, y, result)) return result;
	}
	return runBigints(
		(row) => {
			let x = wrapBigint(readA(row), kind);
			let y = wrapBigint(readB(row), kind);
			let failed = false;
			if (factorA !== 1n) {
				x *= factorA;
				failed = x < least || x > most;
				x = wrapBigint(x, kind);
			} else if (factorB !== 1n) {
				y *= factorB;
				failed = y < least || y > most;
				y = wrapBigint(y, kind);
			}
			const result = step(x, y);
			if (checksProducts && failed) throw new DbError("DECIMAL_OVERFLOW", "The decimal math overflow");
			if (result >= least && result <= most) return result;
			if (multiplies ? checksProducts : checked && !compares) {
				const scaled = factorA !== 1n || factorB !== 1n;
				throw new DbError("DECIMAL_OVERFLOW", `${scaled ? "The" : "the"} decimal math overflow`);
			}
			return wrapBigint(result, kind);
		},
		kind,
		rows,
	);
}

type FloatOperation = (a: Column, b: Column, resultType: DataType, rows: number) => Column;

const floatOperations: Record<DecimalOperation, FloatOperation> = {
	plus: (a, b, _type, rows) => runDoubles(plusDoubles, a, b, "f64", rows),
	minus: (a, b, _type, rows) => runDoubles(minusDoubles, a, b, "f64", rows),
	multiply: (a, b, _type, rows) => runDoubles(multiplyDoubles, a, b, "f64", rows),
	divide: (a, b, _type, rows) => runDoubles(divideDoubles, a, b, "f64", rows),
	int_div: (a, b, _type, rows) => floatRows(a, b, rows, divideFinite),
	int_div_or_zero: (a, b, _type, rows) => floatRows(a, b, rows, (x, y) => (y === 0 ? 0 : divideFinite(x, y))),
	least: (a, b, _type, rows) => floatRows(a, b, rows, (x, y) => (x < y ? x : y)),
	greatest: (a, b, _type, rows) => floatRows(a, b, rows, (x, y) => (x > y ? x : y)),
};

/** `int_div` of a decimal and a float does not round, but refuses what `int_div` of floats refuses. */
function divideFinite(x: number, y: number): number {
	const isTooLarge = (value: number) => !(Math.abs(value) < Number.MAX_VALUE);
	const problem = "Cannot perform integer division";
	if (isTooLarge(x) || isTooLarge(y)) throw new DbError("ILLEGAL_DIVISION", `${problem} on infinite or too large floating point numbers`);
	if (y === 0) throw new DbError("ILLEGAL_DIVISION", "Division by zero");
	const result = x / y;
	if (isTooLarge(result)) throw new DbError("ILLEGAL_DIVISION", `${problem}, because it will produce infinite or too large number`);
	return result;
}

function floatRows(a: Column, b: Column, rows: number, f: (x: number, y: number) => number): Column {
	const data = new Float64Array(rows);
	for (let row = 0; row < rows; row++) data[row] = f(Number(a.get(row)), Number(b.get(row)));
	return new ColumnVector("f64", data);
}
