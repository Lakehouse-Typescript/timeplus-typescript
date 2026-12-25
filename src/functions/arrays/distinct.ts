import { type Column, ColumnArray, ColumnNullable } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { distinctTable } from "../../processors/hash-table/choose.ts";
import { ArrayType, type DataType, isArray, removeNullable, types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import type { Argument, ArgumentInfo, FunctionDefinition } from "../function.ts";
import { arraysOf, needArray, sameOffsets, u32Column } from "./support.ts";

/** Functions that number the elements of arrays, or find those that are the same. */

/** Gives rows of columns the same number if they hold the same bytes. */
function numberRows(columns: readonly Column[], types: readonly DataType[], rows: number): { groups: Uint32Array; count: number } {
	const groups = new Uint32Array(rows);
	const table = distinctTable(columns, types);
	table.insert(columns, rows, groups);
	return { groups, count: table.size };
}

const arrayEnumerate: FunctionDefinition = {
	name: "array_enumerate",
	arity: 1,
	returnType([list]) {
		needArray(arrayEnumerate, list!.type);
		return new ArrayType(types.uint32);
	},
	execute([list]) {
		const { offsets, data } = arraysOf(list!.column);
		const result = new Uint32Array(data.size);
		for (let row = 0; row + 1 < offsets.length; row++) {
			let n = 0;
			for (let i = offsets[row]!; i < offsets[row + 1]!; i++) result[i] = ++n;
		}
		return new ColumnArray(offsets, u32Column(result));
	},
};

const arrayDistinct: FunctionDefinition = {
	name: "array_distinct",
	arity: 1,
	returnType([list]) {
		if (isArray(list!.type)) return new ArrayType(removeNullable(list!.type.nested));
		throw new DbError(
			"ILLEGAL_TYPE_OF_ARGUMENT",
			`Argument for function array_distinct must be array but it  has type ${list!.type.name}.`,
		);
	},
	execute([list]) {
		const { offsets, data } = arraysOf(list!.column);
		const nulls = data instanceof ColumnNullable ? data.nulls : undefined;
		const { groups, count } = numberRows([data], [(list!.type as ArrayType).nested], data.size);
		const lastSeen = new Uint32Array(count);
		const kept = new Uint8Array(data.size);
		const ends = new Uint32Array(offsets.length);
		let total = 0;
		for (let row = 1; row < offsets.length; row++) {
			for (let i = offsets[row - 1]!; i < offsets[row]!; i++) {
				if (lastSeen[groups[i]!] === row || (nulls !== undefined && nulls[i] !== 0)) continue;
				lastSeen[groups[i]!] = row;
				kept[i] = 1;
				total++;
			}
			ends[row] = total;
		}
		return new ColumnArray(ends, (data instanceof ColumnNullable ? data.nested : data).filter(kept, total));
	},
};

function checkArrays(name: string, args: readonly ArgumentInfo[]): void {
	if (args.length === 0) {
		throw new DbError(
			"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
			`Number of arguments for function ${name} doesn't match: passed 0, should be at least 1.`,
		);
	}
	for (const [i, { type }] of args.entries()) {
		if (isArray(type)) continue;
		throw new DbError(
			"ILLEGAL_TYPE_OF_ARGUMENT",
			`All arguments for function ${name} must be arrays but argument ${i + 1} has type ${type.name}.`,
		);
	}
}

/** Numbers what several arrays of equal lengths have at each place. */
function numberElements(name: string, args: readonly Argument[]): { offsets: Uint32Array; groups: Uint32Array; count: number } {
	const arrays = args.map(({ column }) => arraysOf(column));
	const { offsets, data } = arrays[0]!;
	if (!arrays.every((array) => sameOffsets(array.offsets, offsets))) {
		throw new DbError("SIZES_OF_ARRAYS_DOESNT_MATCH", `Lengths of all arrays passed to ${name} must be equal.`);
	}
	const elementTypes = args.map(({ type }) => (type as ArrayType).nested);
	return {
		offsets,
		...numberRows(
			arrays.map((array) => array.data),
			elementTypes,
			data.size,
		),
	};
}

const arrayUniq: FunctionDefinition = {
	name: "array_uniq",
	dynamicResult: types.uint32,
	returnType(args) {
		checkArrays("array_uniq", args);
		return types.uint32;
	},
	execute(args, _type, rows) {
		const { offsets, groups, count } = numberElements("array_uniq", args);
		const lastSeen = new Uint32Array(count);
		const result = new Uint32Array(rows);
		for (let row = 1; row <= rows; row++) {
			let found = 0;
			for (let i = offsets[row - 1]!; i < offsets[row]!; i++) {
				if (lastSeen[groups[i]!] === row) continue;
				lastSeen[groups[i]!] = row;
				found++;
			}
			result[row - 1] = found;
		}
		return u32Column(result);
	},
};

/**
 * `array_enumerate_uniq` tells for each element how often it has occurred in its array so far, and `array_enumerate_dense` which number
 * its value has if they are counted as they first occur.
 */
function enumerateFunction(name: string, isDense: boolean): FunctionDefinition {
	return {
		name,
		returnType(args) {
			checkArrays(name, args);
			return new ArrayType(types.uint32);
		},
		execute(args) {
			const { offsets, groups, count } = numberElements(name, args);
			const lastSeen = new Uint32Array(count);
			const values = new Uint32Array(count);
			const result = new Uint32Array(groups.length);
			for (let row = 1; row < offsets.length; row++) {
				let next = 1;
				for (let i = offsets[row - 1]!; i < offsets[row]!; i++) {
					const group = groups[i]!;
					if (lastSeen[group] !== row) {
						lastSeen[group] = row;
						values[group] = isDense ? next++ : 1;
					} else if (!isDense) values[group]!++;
					result[i] = values[group]!;
				}
			}
			return new ColumnArray(offsets, u32Column(result));
		},
	};
}

register(
	arrayEnumerate,
	arrayDistinct,
	arrayUniq,
	enumerateFunction("array_enumerate_uniq", false),
	enumerateFunction("array_enumerate_dense", true),
);
