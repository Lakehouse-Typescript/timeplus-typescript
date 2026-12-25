import { type Column, ColumnArray, ColumnConst, ColumnNullable, ColumnVector } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { ArrayType, type DataType, makeNullable, types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import { type MappedFunction, mappedFunction } from "./mapped.ts";
import { cannotCreate, u8Column, u32Column } from "./support.ts";

/** `array_map` and the functions whose lambda picks elements. */

const listOf = (_mapped: DataType, element: DataType): DataType => new ArrayType(element);

/** One byte for each element. */
function flagsOf(mapped: Column): Uint8Array {
	const data = mapped instanceof ColumnConst ? mapped.data : mapped;
	if (!(data instanceof ColumnVector && data.kind === "u8")) throw new DbError("ILLEGAL_COLUMN", "Unexpected type of filter column");
	return (data === mapped ? data.data : new Uint8Array(mapped.size).fill(data.data[0] as number)) as Uint8Array;
}

/** Computes a number for each array from the flags of its elements. */
function perArray<T extends Uint8Array | Uint32Array>(
	{ offsets }: ColumnArray,
	mapped: Column,
	out: T,
	compute: (flags: Uint8Array, start: number, end: number) => number,
): T {
	const flags = flagsOf(mapped);
	for (let row = 0; row < out.length; row++) out[row] = compute(flags, offsets[row]!, offsets[row + 1]!);
	return out;
}

function countFlags(flags: Uint8Array, start: number, end: number): number {
	let count = 0;
	for (let i = start; i < end; i++) if (flags[i] !== 0) count++;
	return count;
}

/** Position of the first or the last element with a flag, or -1. */
function findFirst(flags: Uint8Array, start: number, end: number): number {
	for (let i = start; i < end; i++) if (flags[i] !== 0) return i;
	return -1;
}

function findLast(flags: Uint8Array, start: number, end: number): number {
	for (let i = end - 1; i >= start; i--) if (flags[i] !== 0) return i;
	return -1;
}

const areAll = (flags: Uint8Array, start: number, end: number): number => {
	for (let i = start; i < end; i++) if (flags[i] === 0) return 0;
	return 1;
};

function filterArrays(array: ColumnArray, mapped: Column): Column {
	const flags = flagsOf(mapped);
	const { offsets } = array;
	const kept = new Uint32Array(offsets.length);
	let count = 0;
	for (let row = 0; row + 1 < offsets.length; row++) {
		count += countFlags(flags, offsets[row]!, offsets[row + 1]!);
		kept[row + 1] = count;
	}
	return new ColumnArray(kept, array.data.filter(flags, count));
}

/** Elements without a flag take the value of the last element before them that has one, or of the first element of the array. */
function fill(array: ColumnArray, mapped: Column): Column {
	const flags = flagsOf(mapped);
	const { offsets } = array;
	const taken = new Uint32Array(flags.length);
	for (let row = 0; row + 1 < offsets.length; row++) {
		const start = offsets[row]!;
		for (let i = start; i < offsets[row + 1]!; i++) taken[i] = flags[i] !== 0 || i === start ? i : taken[i - 1]!;
	}
	return new ColumnArray(offsets, array.data.gather(taken));
}

/** The same from the end. */
function fillBackwards(array: ColumnArray, mapped: Column): Column {
	const flags = flagsOf(mapped);
	const { offsets } = array;
	const taken = new Uint32Array(flags.length);
	for (let row = 0; row + 1 < offsets.length; row++) {
		const last = offsets[row + 1]! - 1;
		for (let i = last; i >= offsets[row]!; i--) taken[i] = flags[i] !== 0 || i === last ? i : taken[i + 1]!;
	}
	return new ColumnArray(offsets, array.data.gather(taken));
}

/** Cuts arrays before each element with a flag, or behind it if `shift` is 1. */
function split(array: ColumnArray, mapped: Column, shift: 0 | 1): Column {
	const flags = flagsOf(mapped);
	const { offsets } = array;
	const parts = new Uint32Array(offsets.length);
	const ends = new Uint32Array(flags.length + 1);
	let count = 0;
	for (let row = 0; row + 1 < offsets.length; row++) {
		const end = offsets[row + 1]!;
		for (let i = offsets[row]! + 1; i < end; i++) if (flags[i - shift] !== 0) ends[++count] = i;
		if (end > offsets[row]!) ends[++count] = end;
		parts[row + 1] = count;
	}
	return new ColumnArray(parts, new ColumnArray(ends.subarray(0, count + 1), array.data));
}

function pickElement(name: string, find: typeof findFirst, orNull: boolean): MappedFunction {
	return {
		name,
		needsLambda: true,
		resultType: (_mapped, element) => (orNull ? makeNullable(element) : element),
		execute(array, mapped, { resultType }) {
			if (resultType.id === "nothing") cannotCreate(resultType);
			const taken = new Int32Array(array.size);
			const flags = flagsOf(mapped);
			for (let row = 0; row < taken.length; row++) taken[row] = find(flags, array.offsets[row]!, array.offsets[row + 1]!);
			const values = array.data.gather(taken);
			return !orNull || values instanceof ColumnNullable
				? values
				: new ColumnNullable(
						values,
						Uint8Array.from(taken, (position) => (position < 0 ? 1 : 0)),
					);
		},
	};
}

function pickIndex(name: string, find: typeof findFirst): MappedFunction {
	return {
		name,
		needsLambda: true,
		resultType: () => types.uint32,
		execute: (array, mapped) =>
			u32Column(
				perArray(array, mapped, new Uint32Array(array.size), (flags, start, end) => {
					const position = find(flags, start, end);
					return position < 0 ? 0 : position - start + 1;
				}),
			),
	};
}

const mappedFunctions: readonly MappedFunction[] = [
	{
		name: "array_map",
		needsLambda: true,
		resultType: (mapped) => new ArrayType(mapped),
		execute: (array, mapped) => new ColumnArray(array.offsets, mapped),
	},
	{ name: "array_filter", needsLambda: true, isPredicate: true, resultType: listOf, execute: filterArrays },
	{
		name: "array_exists",
		isPredicate: true,
		resultType: () => types.bool,
		execute: (array, mapped) =>
			u8Column(perArray(array, mapped, new Uint8Array(array.size), (flags, start, end) => (findFirst(flags, start, end) < 0 ? 0 : 1))),
	},
	{
		name: "array_all",
		isPredicate: true,
		resultType: () => types.bool,
		execute: (array, mapped) => u8Column(perArray(array, mapped, new Uint8Array(array.size), areAll)),
	},
	{
		name: "array_count",
		isPredicate: true,
		resultType: () => types.uint32,
		execute: (array, mapped) => u32Column(perArray(array, mapped, new Uint32Array(array.size), countFlags)),
	},
	{ name: "array_fill", needsLambda: true, isPredicate: true, resultType: listOf, execute: fill },
	{ name: "array_reverse_fill", needsLambda: true, isPredicate: true, resultType: listOf, execute: fillBackwards },
	{
		name: "array_split",
		needsLambda: true,
		isPredicate: true,
		resultType: (_mapped, element) => new ArrayType(new ArrayType(element)),
		execute: (array, mapped) => split(array, mapped, 0),
	},
	{
		name: "array_reverse_split",
		needsLambda: true,
		isPredicate: true,
		resultType: (_mapped, element) => new ArrayType(new ArrayType(element)),
		execute: (array, mapped) => split(array, mapped, 1),
	},
	pickElement("array_first", findFirst, false),
	pickElement("array_first_or_null", findFirst, true),
	pickElement("array_last", findLast, false),
	pickElement("array_last_or_null", findLast, true),
	pickIndex("array_first_index", findFirst),
	pickIndex("array_last_index", findLast),
];

register(...mappedFunctions.map(mappedFunction));
