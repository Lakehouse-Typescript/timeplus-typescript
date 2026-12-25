import { type Column, ColumnVector, type VectorKind } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { type DataType, isDecimal } from "../../types/index.ts";
import { getLeastSupertype } from "../../types/supertype.ts";
import { type BinaryOperator, binaryFunction } from "../core/arithmetic.ts";
import { greatestBigs, greatestDoubles, leastBigs, leastDoubles } from "../core/arithmetic-loops.ts";
import { castColumn } from "../core/cast.ts";
import { register } from "../core/define.ts";
import {
	type BigLoop,
	bigintReader,
	convertIntegers,
	type DoubleLoop,
	type NumberShape,
	numberShape,
	runBigints,
	runBigs,
	runDoubles,
	typeOfShape,
} from "../core/numbers.ts";
import type { FunctionDefinition } from "../function.ts";

/** The type that holds all numbers of two types, if there is one. */
function commonType(left: NumberShape, right: NumberShape): DataType | undefined {
	const largest = Math.max(left.bytes, right.bytes);
	const float = left.float || right.float;
	if (left.float !== right.float) {
		const integer = left.float ? right : left;
		const bytes = integer.bytes >= (left.float ? left : right).bytes ? 2 * largest : largest;
		return bytes > 8 ? undefined : typeOfShape(true, true, bytes);
	}
	const [signed, unsigned] = left.signed ? [left, right] : [right, left];
	const isMixed = signed.signed && !unsigned.signed;
	return typeOfShape(signed.signed, float, isMixed && unsigned.bytes >= signed.bytes ? 2 * largest : largest);
}

interface Choice {
	readonly name: "least" | "greatest";
	readonly doubles: DoubleLoop;
	readonly bigs: BigLoop;
	/** For the sizes that have no loop, and for a signed with an unsigned number of 64 bits. */
	isBetter(a: bigint, b: bigint): boolean;
	/** Puts the better one of `best` and `other` into `best`. */
	improve(best: ColumnVector["data"], other: ColumnVector["data"]): void;
}

const isMixedLong = (left: NumberShape, right: NumberShape) => left.bytes === 8 && right.bytes === 8 && left.signed !== right.signed;

function pairOperator({ name, doubles, bigs, isBetter }: Choice): BinaryOperator {
	return {
		name,
		numbers(left, right) {
			if (isMixedLong(left, right) && !left.float && !right.float) return typeOfShape(name === "least", false, 8);
			return commonType(left, right);
		},
		run({ a, b, left, right, result, rows }) {
			const { kind, bytes } = result;
			if (result.float || bytes < 8) return runDoubles(doubles, a, b, kind as VectorKind, rows);
			if (kind === "i64" && !isMixedLong(left, right)) return runBigs(bigs, a, b, kind, rows);
			const isMixed = isMixedLong(left, right);
			const x = bigintReader(isMixed ? a : convertIntegers(a, kind));
			const y = bigintReader(isMixed ? b : convertIntegers(b, kind));
			const choose = (row: number) => {
				const [first, second] = [x(row), y(row)];
				return isBetter(first, second) ? first : second;
			};
			return runBigints(choose, kind, rows);
		},
		decimals: name,
	};
}

/** The best of any number of values, the first one if some are equal. */
function bestOf(columns: readonly Column[], resultType: DataType, rows: number, { name, improve }: Choice): Column {
	const [first, ...others] = columns as [Column, ...Column[]];
	if (first instanceof ColumnVector) {
		const best = first.data.slice() as ColumnVector["data"];
		for (const other of others) improve(best, (other as ColumnVector).data);
		return new ColumnVector(first.kind, best);
	}
	const sign = name === "least" ? -1 : 1;
	const builder = resultType.createColumn().builder(rows);
	for (let row = 0; row < rows; row++) {
		let best = first;
		for (const other of others) if (sign * other.compare(row, best, row, 1) > 0) best = other;
		builder.appendFrom(best, row);
	}
	return builder.finish();
}

function leastGreatest(choice: Choice): FunctionDefinition {
	const { name } = choice;
	const pair = binaryFunction(pairOperator(choice));
	const isNumber = (type: DataType) => numberShape(type) !== undefined || isDecimal(type);
	const isPair = (args: readonly { type: DataType }[]) => args.length === 2 && isNumber(args[0]!.type) && isNumber(args[1]!.type);
	return {
		name,
		cheap: true,
		returnType(args, context) {
			if (args.length === 0) {
				throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `Function ${name} cannot be called without arguments`);
			}
			return isPair(args) ? pair.returnType(args, context) : getLeastSupertype(args.map(({ type }) => type));
		},
		// Two numbers that can be null go the general way, which knows an order for nan.
		specialize: (args) => (isPair(args) ? pair : undefined),
		execute(args, resultType, rows, context) {
			if (args.length === 1) return args[0]!.column;
			const columns = args.map(({ column, type }) => castColumn(column, type, resultType, context).full());
			return bestOf(columns, resultType, rows, choice);
		},
	};
}

register(
	leastGreatest({
		name: "least",
		doubles: leastDoubles,
		bigs: leastBigs,
		isBetter: (a, b) => a < b,
		// nan counts as larger than all numbers
		improve(best, other) {
			for (let i = 0; i < best.length; i++) {
				const value = other[i]!;
				if (value < best[i]! || (Number.isNaN(best[i]) && !Number.isNaN(value))) best[i] = value;
			}
		},
	}),
	leastGreatest({
		name: "greatest",
		doubles: greatestDoubles,
		bigs: greatestBigs,
		isBetter: (a, b) => a > b,
		improve(best, other) {
			for (let i = 0; i < best.length; i++) {
				const value = other[i]!;
				if (value > best[i]! || (Number.isNaN(value) && !Number.isNaN(best[i]))) best[i] = value;
			}
		},
	}),
);
