import {
	allocateVector,
	type Column,
	ColumnArray,
	ColumnVector,
	type NumberArray,
	type VectorKind,
	vectorWidth,
} from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { castColumn } from "../../interpreter/cast.ts";
import { ArrayType, getLeastSupertype, isInteger, types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import { bigintReader } from "../core/numbers.ts";
import { numberReader } from "./support.ts";

type Reader = (row: number) => number;
type ExactReader = (row: number) => bigint;

const outOfBound = (message: string): DbError => new DbError("ARGUMENT_OUT_OF_BOUND", `A call to function range ${message}`);
const tooMany = (total: number | bigint, limit: number): DbError =>
	outOfBound(`would produce ${total} array elements, which is greater than the allowed maximum of ${limit}`);
const unclear = "overflows, investigate the values of arguments you are passing";

/** Writes `count` numbers from `start` on. Doubles hold them exactly. */
function writeSteps({ kind, data, words }: Target, at: number, start: number, step: number, count: number): void {
	if (words) {
		for (let i = 0; i < count; i++) {
			const value = start + i * step;
			words[2 * (at + i)] = value;
			words[2 * (at + i) + 1] = Math.floor(value / 4294967296);
		}
	} else if (kind === "u32") for (let i = 0; i < count; i++) data[at + i] = (start + i * step) >>> 0;
	else for (let i = 0; i < count; i++) data[at + i] = start + i * step;
}

interface Target {
	readonly kind: VectorKind;
	readonly data: NumberArray;
	/** For 64-bit integers, which are written in halves. */
	readonly words: Int32Array | undefined;
}

function makeTarget(kind: VectorKind, size: number): { column: ColumnVector; target: Target } {
	const column = new ColumnVector(kind, allocateVector(kind, size));
	return { column, target: { kind, data: column.data as NumberArray, words: vectorWidth[kind] === 8 ? column.words : undefined } };
}

/** `range(end)` */
function countUp(column: ColumnVector, rows: number, limit: number): Column {
	const offsets = new Uint32Array(rows + 1);
	let total = 0;
	for (let row = 0; row < rows; row++) {
		const end = column.getNumber(row);
		if (end < 0) throw outOfBound("overflows, only support positive values when only end is provided");
		total += end;
		if (total >= 2 ** 64 && row > 0) throw outOfBound(unclear);
		offsets[row + 1] = total;
	}
	if (total > limit) {
		const read = bigintReader(column);
		let exact = 0n;
		for (let row = 0; row < rows; row++) exact += read(row);
		throw exact >= 1n << 64n ? outOfBound(unclear) : tooMany(exact, limit);
	}
	const { column: data, target } = makeTarget(column.kind, total);
	for (let row = 0; row < rows; row++) writeSteps(target, offsets[row]!, 0, 1, offsets[row + 1]! - offsets[row]!);
	return new ColumnArray(offsets, data);
}

function lengthOf(start: bigint, end: bigint, step: bigint): bigint {
	if (start < end && step > 0n) return (end - start - 1n) / step + 1n;
	return start > end && step < 0n ? (end - start + 1n) / step + 1n : 0n;
}

/** Numbers up to this can be added and subtracted in doubles. */
const safe = 2 ** 52;

/** `range(start, end[, step])` */
function countInSteps(columns: readonly Column[], kind: VectorKind, rows: number, limit: number): Column {
	const [start, , step] = columns as [Column, Column, Column];
	const hasConstant = (start.isConst || step.isConst) && !columns.every((column) => column.isConst);
	const [starts, ends, steps] = columns.map(numberReader) as [Reader, Reader, Reader];
	const exact = columns.map(bigintReader) as [ExactReader, ExactReader, ExactReader];
	const isSafe = (row: number): boolean => Math.abs(starts(row)) <= safe && Math.abs(ends(row)) <= safe && Math.abs(steps(row)) <= safe;
	const offsets = new Uint32Array(rows + 1);
	let total = 0;
	for (let row = 0; row < rows; row++) {
		const by = steps(row);
		if (by === 0) {
			throw outOfBound(
				hasConstant ? "overflows, the 3rd argument step can't be zero" : "underflows, the 3rd argument step can't be less or equal to zero",
			);
		}
		let length: number;
		if (isSafe(row)) {
			const distance = ends(row) - starts(row);
			length = distance > 0 === by > 0 && distance !== 0 ? Math.floor((Math.abs(distance) - 1) / Math.abs(by)) + 1 : 0;
		} else {
			const exactLength = lengthOf(exact[0](row), exact[1](row), exact[2](row));
			if (exactLength > limit) throw tooMany(exactLength + BigInt(total), limit);
			length = Number(exactLength);
		}
		total += length;
		if (total > limit) throw tooMany(total, limit);
		offsets[row + 1] = total;
	}
	const { column, target } = makeTarget(kind, total);
	for (let row = 0; row < rows; row++) {
		const at = offsets[row]!;
		const count = offsets[row + 1]! - at;
		if (isSafe(row)) {
			writeSteps(target, at, starts(row), steps(row), count);
			continue;
		}
		const data = column.data as BigInt64Array;
		let value = exact[0](row);
		for (let i = at; i < at + count; i++, value += exact[2](row)) data[i] = value;
	}
	return new ColumnArray(offsets, column);
}

register({
	name: "range",
	returnType(args) {
		if (args.length === 0 || args.length > 3) {
			throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `Function range needs 1..3 arguments; passed ${args.length}.`);
		}
		const wrong = args.find(({ type }) => !isInteger(type) && type.id !== "bool");
		if (wrong) throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${wrong.type.name} of argument of function range`);
		return new ArrayType(getLeastSupertype(args.map(({ type }) => type)));
	},
	execute(args, resultType, rows, context) {
		const { nested } = resultType as ArrayType;
		if (isInteger(nested) && nested.bits > 64) {
			throw new DbError(
				"ILLEGAL_COLUMN",
				"Illegal columns of arguments of function range, the function only implemented for unsigned/signed integers up to 64 bit",
			);
		}
		const limit = context.settings.number("function_range_max_elements_in_block");
		if (args.length === 1) return countUp(args[0]!.column.full() as ColumnVector, rows, limit);
		const columns = args.map(({ column, type }) => castColumn(column, type, nested, context));
		if (columns.length === 2) columns.push(castColumn(types.uint8.constant(1, rows), types.uint8, nested, context));
		return countInSteps(columns, columns[1]!.full().kind as VectorKind, rows, limit);
	},
});
