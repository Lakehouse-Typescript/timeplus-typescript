import { type Column, ColumnArray, ColumnConst } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { distinctTable } from "../../processors/hash-table/choose.ts";
import { ArrayType, type DataType, isArray, types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import type { ArgumentInfo, FunctionDefinition } from "../function.ts";
import { arraysOf, integerReader, sameOffsets, u32Column } from "./support.ts";

/**
 * `array_enumerate_uniq_ranked` and `array_enumerate_dense_ranked` number what lies in arrays of arrays. A number after an array tells
 * how deep to look into it, and one before all arrays from which depth on counting starts again.
 */

interface Depths {
	readonly clear: number;
	/** How deep to look into each array. */
	readonly arrays: readonly number[];
	readonly deepest: number;
}

function wrong(message: string): DbError {
	return new DbError(
		"BAD_ARGUMENTS",
		`Incorrect arguments for function array_enumerate_uniq_ranked or array_enumerate_dense_ranked: ${message}`,
	);
}

function dimensions(type: DataType): number {
	return isArray(type) ? 1 + dimensions(type.nested) : 0;
}

function depthsOf(args: readonly ArgumentInfo[]): Depths {
	const depths: number[] = [];
	let arrays = 0;
	let clear = 1;
	let last = 0;
	for (const [i, { type, constant }] of args.entries()) {
		if (isArray(type)) {
			if (depths.length < arrays && last > 0) depths.push(last);
			last = dimensions(type);
			arrays++;
			continue;
		}
		if (!constant) continue;
		if (!isUnsigned(type)) throw new DbError("BAD_GET", `Bad get: has ${valueKind(type)}, requested UInt64`);
		const depth = integerReader(constant)(0);
		if (depth === 0) throw wrong("depth (0) cannot be less or equal 0.");
		if (i === 0) clear = depth >>> 0;
		else if (depths.length >= arrays) throw wrong(`depth (${depth}) for missing array.`);
		else if (depth > last || depth < 0) {
			throw new DbError(
				"BAD_ARGUMENTS",
				`Arguments for function array_enumerate_uniq_ranked/array_enumerate_dense_ranked incorrect: depth=${depth} for array with depth=${last}.`,
			);
		} else depths.push(depth);
	}
	if (depths.length < arrays) depths.push(last);
	if (depths.length === 0) throw wrong("at least one array should be passed.");
	const deepest = Math.max(...depths);
	if (clear > deepest) throw wrong(`clear_depth (${clear}) can't be larger than max_array_depth (${deepest}).`);
	return { clear, arrays: depths, deepest };
}

const isUnsigned = ({ id }: DataType): boolean => /^(uint(8|16|32|64)|bool|date|datetime)$/.test(id);

/** How Proton calls the value of a constant. */
function valueKind({ id }: DataType): string {
	if (/^(int(8|16|32|64)|date32|enum8|enum16|interval)$/.test(id)) return "int64";
	return { float32: "float64", fixed_string: "string", aggregate_function: "aggregate_function_state" }[id as string] ?? id;
}

const infoOf = ({ column, type, name }: { column: Column; type: DataType; name: string }): ArgumentInfo => ({
	type,
	name,
	constant: column instanceof ColumnConst ? column.data : undefined,
});

function rankedFunction(name: string, isDense: boolean): FunctionDefinition {
	const wrongLengths = () =>
		new DbError("SIZES_OF_ARRAYS_DOESNT_MATCH", `Lengths and effective depths of all arrays passed to ${name} must be equal.`);
	return {
		name,
		returnType(args) {
			if (args.length === 0) {
				throw new DbError(
					"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
					`Number of arguments for function ${name} doesn't match: passed 0, should be at least 1.`,
				);
			}
			let type: DataType = types.uint32;
			for (let depth = depthsOf(args).deepest; depth > 0; depth--) type = new ArrayType(type);
			return type;
		},
		execute(args) {
			const { clear, arrays, deepest } = depthsOf(args.map(infoOf));
			const levels: Uint32Array[] = [];
			const values = args
				.filter(({ type }) => isArray(type))
				.map(({ column, type }, i) => {
					let data: Column = column;
					let nested = type;
					for (let depth = 0; depth < arrays[i]!; depth++) {
						const { offsets, data: inner } = arraysOf(data);
						levels[depth] ??= offsets;
						if (!sameOffsets(levels[depth]!, offsets)) throw wrongLengths();
						data = inner;
						nested = (nested as ArrayType).nested;
					}
					return { data, type: nested, depth: arrays[i]! };
				});
			const count = levels[deepest - 1]!.at(-1)!;
			const groups = new Uint32Array(count);
			const columns = values.map(({ data, depth }) => (depth === deepest ? data : data.gather(ownersOf(levels, depth, deepest))));
			const table = distinctTable(
				columns,
				values.map(({ type }) => type),
			);
			table.insert(columns, count, groups);
			const result = enumerate(groups, table.size, clearPlaces(levels, clear, deepest), isDense);
			return levels.reduceRight<Column>((inner, offsets) => new ColumnArray(offsets, inner), u32Column(result));
		},
	};
}

/** For each element at the deepest level the element at another level that it lies in. */
function ownersOf(levels: readonly Uint32Array[], depth: number, deepest: number): Uint32Array {
	const owners = new Uint32Array(levels[deepest - 1]!.at(-1)!);
	const ends = innerEnds(levels, depth, deepest);
	for (let i = 0; i + 1 < ends.length; i++) owners.fill(i, ends[i]!, ends[i + 1]!);
	return owners;
}

/** Where the elements at one level begin and end, counted in elements of the deepest level. */
function innerEnds(levels: readonly Uint32Array[], depth: number, deepest: number): Uint32Array {
	let ends = levels[depth]!;
	for (let level = depth + 1; level < deepest; level++) ends = ends.map((end) => levels[level]![end]!);
	return ends;
}

/** Where counting starts again: wherever an array of the wanted depth ends. */
function clearPlaces(levels: readonly Uint32Array[], clear: number, deepest: number): Uint32Array {
	let ends = levels[clear - 1]!;
	for (let level = clear; level < deepest; level++) ends = ends.map((end) => levels[level]![end]!);
	return ends;
}

function enumerate(groups: Uint32Array, count: number, ends: Uint32Array, isDense: boolean): Uint32Array {
	const lastSeen = new Uint32Array(count);
	const values = new Uint32Array(count);
	const result = new Uint32Array(groups.length);
	for (let part = 1; part < ends.length; part++) {
		let next = 1;
		for (let i = ends[part - 1]!; i < ends[part]!; i++) {
			const group = groups[i]!;
			if (lastSeen[group] !== part) {
				lastSeen[group] = part;
				values[group] = isDense ? next++ : 1;
			} else if (!isDense) values[group]!++;
			result[i] = values[group]!;
		}
	}
	return result;
}

register(rankedFunction("array_enumerate_uniq_ranked", false), rankedFunction("array_enumerate_dense_ranked", true));
