/** `gcd` and `lcm`. */
import type { VectorKind } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { type BinaryOperator, binaryFunction } from "../core/arithmetic.ts";
import { register } from "../core/define.ts";
import { bigintReader, convertIntegers, integerLimits, type NumberShape, runBigints, runDoubles, typeOfShape } from "../core/numbers.ts";

/** The greatest common divisor of whole numbers below 2^32. */
function smallDivisor(a: number, b: number): number {
	let x = a >>> 0;
	let y = b >>> 0;
	while (y !== 0) {
		const rest = x % y;
		x = y;
		y = rest;
	}
	return x;
}

const absolute = (value: bigint) => (value < 0n ? -value : value);

function divisor(a: bigint, b: bigint): bigint {
	let [x, y] = [absolute(a), absolute(b)];
	while (y > 0xffffffffn) [x, y] = [y, x % y];
	return y === 0n ? x : BigInt(smallDivisor(Number(y), Number(x % y)));
}

function failOnZero(): never {
	throw new DbError("ILLEGAL_DIVISION", "Division by zero");
}

function failOnMinusOne(): never {
	throw new DbError("ILLEGAL_DIVISION", "Division of minimal signed number by minus one");
}

function common(
	name: string,
	small: (a: number, b: number) => number,
	large: (a: bigint, b: bigint, bytes: number) => bigint,
): BinaryOperator {
	return {
		name,
		numbers: (left, right) => {
			if (left.float || right.float) return undefined;
			const bytes = Math.max(left.bytes, right.bytes);
			return typeOfShape(left.signed || right.signed, false, bytes < 8 ? 2 * bytes : bytes);
		},
		run({ a, b, left, right, result, rows }) {
			const areSigned = left.signed && right.signed;
			if (left.bytes <= 4 && right.bytes <= 4 && (name === "gcd" || result.bytes <= 4)) {
				const least = ({ bytes }: NumberShape) => -(2 ** (8 * bytes - 1));
				const [leastA, leastB] = [least(left), least(right)];
				return runDoubles(
					(x, y, out, count) => {
						for (let i = 0; i < count; i++) {
							const first = x[i]!;
							const second = y[i]!;
							if (first === 0 || second === 0) failOnZero();
							if (areSigned && ((first === leastA && second === -1) || (second === leastB && first === -1))) failOnMinusOne();
							out[i] = small(Math.abs(first), Math.abs(second));
						}
					},
					a,
					b,
					result.kind as VectorKind,
					rows,
				);
			}
			const [leastA] = integerLimits(left.kind);
			const [leastB] = integerLimits(right.kind);
			const [min, max] = integerLimits(result.kind);
			const [readA, readB] = [bigintReader(a), bigintReader(b)];
			const [wrappedA, wrappedB] = [bigintReader(convertIntegers(a, result.kind)), bigintReader(convertIntegers(b, result.kind))];
			return runBigints(
				(row) => {
					const [first, second] = [readA(row), readB(row)];
					if (first === 0n || second === 0n) failOnZero();
					if (areSigned && ((first === leastA && second === -1n) || (second === leastB && first === -1n))) failOnMinusOne();
					const [x, y] = [wrappedA(row), wrappedB(row)];
					if (result.signed && (x === min || x === max || y === min || y === max)) {
						throw new DbError(
							"DECIMAL_OVERFLOW",
							`Intermediate result overflow (signed a = ${x}, signed b = ${y}, min = ${min}, max = ${max})`,
						);
					}
					return large(x, y, result.bytes);
				},
				result.kind,
				rows,
			);
		},
	};
}

register(
	binaryFunction(common("gcd", smallDivisor, divisor)),
	binaryFunction(
		common(
			"lcm",
			(a, b) => (a / smallDivisor(a, b)) * b,
			// Proton leaves the signs of wide numbers.
			(a, b, bytes) => (bytes > 8 ? (a / divisor(a, b)) * b : (absolute(a) / divisor(a, b)) * absolute(b)),
		),
	),
);
