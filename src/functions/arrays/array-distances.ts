import { type Column, type ColumnArray, ColumnVector } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { pow } from "../../common/pow.ts";
import { type ArrayType, type DataType, getLeastSupertype, isArray, isFloat, isInteger, types } from "../../types/index.ts";
import { convertNumbers } from "../core/convert-numbers.ts";
import { dataOf } from "../core/define.ts";
import type { Argument, ArgumentInfo, FunctionDefinition } from "../function.ts";
import { arraysOf, numberReader } from "./support.ts";

/** Norms and distances of arrays. float32 arrays are computed in single precision, all others in double precision. */

type Floats = Float32Array | Float64Array;
type Label = "l1" | "l2" | "l2_squared" | "linf" | "lp";

const roundTo = (floats: Floats): ((x: number) => number) => (floats instanceof Float32Array ? Math.fround : (x) => x);

const floatsLike = (floats: Floats, size: number): Floats =>
	floats instanceof Float32Array ? new Float32Array(size) : new Float64Array(size);

/** Sums of the numbers of each array. Four sums run side by side as in Proton, which decides how they round. */
function sumRows(values: Floats, offsets: Uint32Array): Floats {
	return values instanceof Float32Array ? sumSingles(values, offsets) : sumDoubles(values, offsets);
}

function sumDoubles(values: Float64Array, offsets: Uint32Array): Float64Array {
	const rows = offsets.length - 1;
	const result = new Float64Array(rows);
	let i = offsets[0]!;
	for (let row = 0; row < rows; row++) {
		const end = offsets[row + 1]!;
		let a = 0;
		let b = 0;
		let c = 0;
		let d = 0;
		for (; i + 4 < end; i += 4) {
			a += values[i]!;
			b += values[i + 1]!;
			c += values[i + 2]!;
			d += values[i + 3]!;
		}
		let sum = a + b + c + d;
		for (; i < end; i++) sum += values[i]!;
		result[row] = sum;
	}
	return result;
}

function sumSingles(values: Float32Array, offsets: Uint32Array): Float32Array {
	const rows = offsets.length - 1;
	const result = new Float32Array(rows);
	const { fround } = Math;
	let i = offsets[0]!;
	for (let row = 0; row < rows; row++) {
		const end = offsets[row + 1]!;
		let a = fround(0);
		let b = fround(0);
		let c = fround(0);
		let d = fround(0);
		for (; i + 4 < end; i += 4) {
			a = fround(a + values[i]!);
			b = fround(b + values[i + 1]!);
			c = fround(c + values[i + 2]!);
			d = fround(d + values[i + 3]!);
		}
		let sum = fround(fround(fround(a + b) + c) + d);
		for (; i < end; i++) sum = fround(sum + values[i]!);
		result[row] = sum;
	}
	return result;
}

/** The greatest number of each array, without regard to NaN. */
function maxRows(values: Floats, offsets: Uint32Array): Floats {
	const result = floatsLike(values, offsets.length - 1);
	for (let row = 0; row < result.length; row++) {
		let max = 0;
		for (let i = offsets[row]!; i < offsets[row + 1]!; i++) if (values[i]! > max) max = values[i]!;
		result[row] = max;
	}
	return result;
}

function products(a: Floats, b: Floats): Floats {
	const result = floatsLike(a, a.length);
	for (let i = 0; i < result.length; i++) result[i] = a[i]! * b[i]!;
	return result;
}

function differences(a: Floats, b: Floats): Floats {
	const result = floatsLike(a, a.length);
	for (let i = 0; i < result.length; i++) result[i] = a[i]! - b[i]!;
	return result;
}

function sizes(values: Floats): Floats {
	const result = floatsLike(values, values.length);
	for (let i = 0; i < result.length; i++) result[i] = Math.abs(values[i]!);
	return result;
}

function normsOf(label: Label, values: Floats, offsets: Uint32Array, p: number): Floats {
	if (label === "l1") return sumRows(sizes(values), offsets);
	if (label === "linf") return maxRows(sizes(values), offsets);
	if (label === "lp") {
		return sumRows(
			sizes(values).map((size) => pow(size, p)),
			offsets,
		).map((sum) => pow(sum, 1 / p));
	}
	const sums = sumRows(products(values, values), offsets);
	return label === "l2" ? sums.map(Math.sqrt) : sums;
}

function cosineDistances(a: Floats, b: Floats, offsets: Uint32Array): Floats {
	const round = roundTo(a);
	const [ab, aa, bb] = [products(a, b), products(a, a), products(b, b)].map((values) => sumRows(values, offsets)) as [
		Floats,
		Floats,
		Floats,
	];
	return ab.map((product, row) => 1 - round(product / round(Math.sqrt(round(aa[row]! * bb[row]!)))));
}

function resultTypeOf(name: string, type: DataType): DataType {
	if (type.id === "float32") return type;
	if (isFloat(type) || (isInteger(type) && type.bits <= 64) || type.id === "bool") return types.float64;
	throw new DbError(
		"ILLEGAL_TYPE_OF_ARGUMENT",
		`Arguments of function ${name} has nested type ${type.name}. Support: UInt8, UInt16, UInt32, UInt64, Int8, Int16, Int32, Int64, Float32, Float64.`,
	);
}

/** Fails if the exponent of a norm is not a constant of a fitting size. */
function checkExponent(name: string, { type, constant }: ArgumentInfo): void {
	if (!isFloat(type) && !isInteger(type) && type.id !== "bool") {
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Argument p of function ${name} must be numeric constant`);
	}
	if (!constant) {
		throw new DbError("ILLEGAL_COLUMN", `Second argument for function ${name} must be either constant Float64 or constant UInt`);
	}
	const p = valueOf(constant);
	if (!(p < 1 || p === Number.POSITIVE_INFINITY)) return;
	throw new DbError("ARGUMENT_OUT_OF_BOUND", `Second argument for function ${name} must be not less than one and not be an infinity`);
}

const valueOf = (constant: Column): number => numberReader(dataOf(constant))(0);

function floatsOf(name: string, column: Column, type: DataType, resultType: DataType): Floats {
	resultTypeOf(name, type);
	const { data } = convertNumbers(column, resultType.id === "float32" ? "f32" : "f64", column.size) as ColumnVector;
	return data as Floats;
}

function resultColumn(values: Floats): Column {
	return new ColumnVector(values instanceof Float32Array ? "f32" : "f64", values);
}

export function arrayNorm(label: Label): FunctionDefinition {
	const name = `array_${label}_norm`;
	return {
		name,
		returnType([array, p]) {
			const { type } = array!;
			if (!isArray(type)) throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Argument of function ${name} must be array.`);
			const result = resultTypeOf(name, type.nested);
			if (p) checkExponent(name, p);
			return result;
		},
		execute([array, p], resultType) {
			const { offsets, data } = arraysOf(array!.column.full());
			const values = floatsOf(name, data, (array!.type as ArrayType).nested, resultType);
			return resultColumn(normsOf(label, values, offsets, p ? valueOf(p.column) : 0));
		},
	};
}

export function arrayDistance(label: Label | "cosine"): FunctionDefinition {
	const name = `array_${label}_distance`;
	const differ = (a: number, b: number | bigint): never => {
		throw new DbError("SIZES_OF_ARRAYS_DOESNT_MATCH", `Arguments of function ${name} have different array sizes: ${a} and ${b}`);
	};
	/** Fails if arrays have different sizes. If one of them is constant that one is named first. */
	function checkSizes(a: ColumnArray, b: ColumnArray, isConst: boolean): void {
		for (let row = 0; row < b.size; row++) {
			const [x, y] = [a.offsets[row + 1]! - a.offsets[row]!, b.offsets[row + 1]! - b.offsets[row]!];
			if (x === y) continue;
			if (isConst || row === 0) differ(x, y);
			// Proton counts from the end of the first array
			differ(0, BigInt.asUintN(64, BigInt(y - x)));
		}
	}
	return {
		name,
		returnType(args) {
			const nested = args.slice(0, 2).map(({ type }, i) => {
				if (!isArray(type)) throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Argument ${i} of function ${name} must be array.`);
				return type.nested;
			});
			const result = resultTypeOf(name, getLeastSupertype(nested));
			if (args[2]) checkExponent(name, args[2]);
			return result;
		},
		execute(args, resultType) {
			const [left, right] = args as [Argument, Argument];
			const isSwapped = right.column.isConst && !left.column.isConst;
			const [a, b] = isSwapped ? [right, left] : [left, right];
			const [x, y] = [a, b].map(({ column }) => arraysOf(column.full())) as [ColumnArray, ColumnArray];
			const [first, second] = [a, b].map(({ type }, i) => floatsOf(name, [x, y][i]!.data, (type as ArrayType).nested, resultType)) as [
				Floats,
				Floats,
			];
			checkSizes(x, y, a.column.isConst);
			const p = args[2] ? valueOf(args[2].column) : 0;
			if (label === "cosine") return resultColumn(cosineDistances(first, second, x.offsets));
			return resultColumn(normsOf(label, differences(first, second), x.offsets, p));
		},
	};
}
