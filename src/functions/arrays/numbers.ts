import { allocateVector, type Column, ColumnArray, ColumnVector, type WideKind } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { castColumn } from "../../interpreter/cast.ts";
import {
	ArrayType,
	type DataType,
	DecimalType,
	isArray,
	isDateTime,
	isDateTime64,
	isDecimal,
	isFloat,
	isInteger,
	types,
} from "../../types/index.ts";
import { convertNumbers } from "../core/convert-numbers.ts";
import { register } from "../core/define.ts";
import { columnTypeName } from "../core/structure.ts";
import type { FunctionDefinition } from "../function.ts";
import { type MappedFunction, mappedFunction } from "./mapped.ts";
import { allocateWords, arraysOf, fixedRows, numberReader, sameOffsets } from "./support.ts";

/** `array_cum_sum`, `array_difference` and `array_auc`. */

const isSmallInteger = (type: DataType): boolean => (isInteger(type) && type.bits <= 64) || type.id === "bool";

/** Sums of integers from the start of each array on. They wrap around. */
function sumWords(offsets: Uint32Array, values: Column, isPositive: boolean): Column {
	const { data, width } = fixedRows(values)!;
	const source = data as Int32Array;
	const { column, words } = allocateWords(values.kind as "i64", values.size);
	const isSigned = values.kind.startsWith("i");
	for (let row = 0; row + 1 < offsets.length; row++) {
		for (let i = offsets[row]!; i < offsets[row + 1]!; i++) {
			const at = i * width;
			const before = i === offsets[row] ? -1 : at - width;
			let carry = 0;
			for (let k = 0; k < width; k++) {
				const sum = (source[at + k]! >>> 0) + (before < 0 ? 0 : words[before + k]! >>> 0) + carry;
				words[at + k] = sum;
				carry = sum > 4294967295 ? 1 : 0;
			}
			if (isPositive && isSigned && words[at + width - 1]! < 0) words.fill(0, at, at + width);
		}
	}
	return column;
}

function sumFloats(offsets: Uint32Array, values: ArrayLike<number>, isPositive: boolean): Column {
	const result = new Float64Array(values.length);
	for (let row = 0; row + 1 < offsets.length; row++) {
		let sum = 0;
		for (let i = offsets[row]!; i < offsets[row + 1]!; i++) {
			sum += values[i]!;
			if (isPositive && sum < 0) sum = 0;
			result[i] = sum;
		}
	}
	return new ColumnVector("f64", result);
}

/** `label` is how the function calls itself in one of its messages. */
function cumulativeSum(name: string, label: string, isPositive: boolean): MappedFunction {
	return {
		name,
		resultType(mapped) {
			if (isSmallInteger(mapped)) return new ArrayType(isInteger(mapped) && mapped.signed ? types.int64 : types.uint64);
			if (isFloat(mapped)) return new ArrayType(types.float64);
			if (isDecimal(mapped)) return new ArrayType(DecimalType.widest("decimal128", mapped.scale));
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `${label} cannot add values of type ${mapped.name}`);
		},
		execute({ offsets }, mapped, { mappedType, resultType, context }) {
			const values = mapped.full();
			const { nested } = resultType as ArrayType;
			if (mappedType.id === "decimal256") {
				throw new DbError("ILLEGAL_COLUMN", `Unexpected column for ${label}: ${columnTypeName(mappedType)}`);
			}
			if (isFloat(mappedType))
				return new ColumnArray(offsets, sumFloats(offsets, (values as ColumnVector).data as Float64Array, isPositive));
			const wide = isDecimal(mappedType)
				? castColumn(values, mappedType, nested, context)
				: convertNumbers(values, nested.id === "int64" ? "i64" : "u64", values.size);
			return new ColumnArray(offsets, sumWords(offsets, wide, isPositive));
		},
	};
}

/** Differences of integers from the ones before them. They wrap around, unless `isChecked`. */
function subtractWords(offsets: Uint32Array, values: Column, kind: "i64" | WideKind, isChecked: boolean): Column {
	const { data } = fixedRows(values)!;
	const source = data as Int32Array;
	const { column, words, width } = allocateWords(kind, values.size);
	for (let row = 0; row + 1 < offsets.length; row++) {
		for (let i = offsets[row]! + 1; i < offsets[row + 1]!; i++) {
			const at = i * width;
			let borrow = 0;
			for (let k = at; k < at + width; k++) {
				const difference = (source[k]! >>> 0) - (source[k - width]! >>> 0) - borrow;
				words[k] = difference;
				borrow = difference < 0 ? 1 : 0;
			}
			const top = at + width - 1;
			if (isChecked && (source[top]! ^ source[top - width]!) < 0 && (source[top]! ^ words[top]!) < 0) throw overflow();
		}
	}
	return column;
}

const overflow = () => new DbError("DECIMAL_OVERFLOW", "The decimal math overflow");

/** The same for numbers whose differences are exact as doubles, or for floats. */
function subtractNumbers(offsets: Uint32Array, values: ArrayLike<number>, result: Int16Array | Int32Array | Float64Array): void {
	for (let row = 0; row + 1 < offsets.length; row++) {
		for (let i = offsets[row]! + 1; i < offsets[row + 1]!; i++) result[i] = values[i]! - values[i - 1]!;
	}
}

const arrayDifference: MappedFunction = {
	name: "array_difference",
	resultType(mapped) {
		const { id } = mapped;
		if (isInteger(mapped) && mapped.bits <= 64)
			return new ArrayType(mapped.bits === 8 ? types.int16 : mapped.bits === 16 ? types.int32 : types.int64);
		if (id === "bool") return new ArrayType(types.int16);
		if (id === "date") return new ArrayType(types.int32);
		if (id === "date32" || isDateTime(mapped)) return new ArrayType(types.int64);
		if (isFloat(mapped)) return new ArrayType(types.float64);
		if (isDecimal(mapped)) return new ArrayType(mapped);
		if (isDateTime64(mapped)) return new ArrayType(DecimalType.widest("decimal64", mapped.scale));
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `arrayDifference cannot process values of type ${mapped.name}`);
	},
	execute({ offsets }, mapped, { mappedType, resultType }) {
		const values = mapped.full();
		const { kind } = (resultType as ArrayType).nested as DecimalType;
		if (mappedType.id === "decimal32") {
			const { data } = values as ColumnVector;
			const result = new Float64Array(values.size);
			subtractNumbers(offsets, data as Int32Array, result);
			if (result.some((value) => value !== (value | 0))) throw overflow();
			return new ColumnArray(offsets, new ColumnVector("i32", Int32Array.from(result)));
		}
		if (kind === "i16" || kind === "i32" || kind === "f64") {
			const result = allocateVector(kind, values.size) as Int16Array | Int32Array | Float64Array;
			subtractNumbers(offsets, (values as ColumnVector).data as Int32Array, result);
			return new ColumnArray(offsets, new ColumnVector(kind, result));
		}
		const isChecked = isDecimal(mappedType) || isDateTime64(mappedType);
		const source = isChecked ? values : convertNumbers(values, "i64", values.size);
		return new ColumnArray(offsets, subtractWords(offsets, source, kind as "i64", isChecked));
	},
};

/** Puts the rows of a part of `order` in the order of falling scores. Equal ones stay as they are. */
function sortByScore(order: Uint32Array, scores: Float64Array, start: number, end: number): void {
	if (end - start > 32) {
		order.subarray(start, end).sort((a, b) => scores[b]! - scores[a]!);
		return;
	}
	for (let i = start + 1; i < end; i++) {
		const row = order[i]!;
		const score = scores[row]!;
		let place = i;
		for (; place > start && score > scores[order[place - 1]!]!; place--) order[place] = order[place - 1]!;
		order[place] = row;
	}
}

/** The area under the ROC curve of the labels, given in the order of falling scores. */
function areaUnderCurve(labels: Float64Array, order: Uint32Array, start: number, end: number): number {
	let area = 0;
	let positive = 0;
	for (let i = start; i < end; i++) {
		if (labels[order[i]!]! > 0) positive++;
		else area += positive;
	}
	return positive === 0 || positive === end - start ? Number.NaN : area / positive / (end - start - positive);
}

const isNumeric = (type: DataType): boolean => isSmallInteger(type) || isFloat(type) || type.id === "enum8" || type.id === "enum16";

const arrayAuc: FunctionDefinition = {
	name: "array_auc",
	arity: 2,
	returnType(args) {
		for (const { type } of args) {
			if (!isArray(type)) throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "All arguments for function array_auc must be an array.");
			if (!isNumeric(type.nested)) {
				throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `array_auc cannot process values of type ${type.nested.name}`);
			}
		}
		return types.float64;
	},
	execute(args, _type, rows) {
		const [scores, labels] = args.map(({ column }) => arraysOf(column));
		const { offsets } = scores!;
		if (!sameOffsets(offsets, labels!.offsets)) {
			throw new DbError("BAD_ARGUMENTS", "the array arguments for function array_auc must have equal sizes");
		}
		const [score, label] = [scores!, labels!].map(({ data }) => doublesOf(data)) as [Float64Array, Float64Array];
		const order = new Uint32Array(score.length);
		for (let i = 0; i < order.length; i++) order[i] = i;
		const result = new Float64Array(rows);
		for (let row = 0; row < rows; row++) {
			sortByScore(order, score, offsets[row]!, offsets[row + 1]!);
			result[row] = areaUnderCurve(label, order, offsets[row]!, offsets[row + 1]!);
		}
		return new ColumnVector("f64", result);
	},
};

function doublesOf(column: Column): Float64Array {
	if (column instanceof ColumnVector && column.kind === "f64") return column.data as Float64Array;
	const read = numberReader(column);
	const result = new Float64Array(column.size);
	for (let i = 0; i < result.length; i++) result[i] = read(i);
	return result;
}

register(
	mappedFunction(cumulativeSum("array_cum_sum", "arrayCumSum", false)),
	mappedFunction(cumulativeSum("array_cum_sum_non_negative", "array_cum_sum_non_negative", true)),
	mappedFunction(arrayDifference),
	arrayAuc,
);
