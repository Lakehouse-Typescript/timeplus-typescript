import { type Column, ColumnArray, ColumnNullable, ColumnTuple, ColumnVector, concatColumns } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { castColumn } from "../../interpreter/cast.ts";
import { type ArrayType, getLeastSupertype, isArray, removeNullable, types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import type { FunctionDefinition } from "../function.ts";
import { arraySource, numberRows, u8Column } from "./support.ts";

/** `has_all`, `has_any` and `has_substr`. */

/** Finds out whether the elements `[start, end)` of `groups` have to do with those at `[from, to)`. Equal elements have one number. */
type Search = (groups: Uint32Array, start: number, end: number, from: number, to: number, row: number) => boolean;

/** Functions that look up single elements. */
function lookUp(needsAll: boolean): (count: number) => Search {
	return (count) => {
		const lastSeen = new Uint32Array(count);
		return (groups, start, end, from, to, row) => {
			for (let i = start; i < end; i++) lastSeen[groups[i]!] = row + 1;
			for (let i = from; i < to; i++) if ((lastSeen[groups[i]!] === row + 1) !== needsAll) return !needsAll;
			return needsAll;
		};
	};
}

/** Looks for the second array as a whole in the first one, by the algorithm of Knuth, Morris and Pratt. */
function lookUpWhole(): Search {
	let borders = new Uint32Array(16);
	let known = [0, 0];
	return (groups, start, end, from, to) => {
		const length = to - from;
		if (length === 0) return true;
		if (known[0] !== from || known[1] !== to) {
			if (borders.length < length) borders = new Uint32Array(2 * length);
			borders[0] = 0;
			for (let i = 1, matched = 0; i < length; i++) {
				while (matched > 0 && groups[from + i] !== groups[from + matched]) matched = borders[matched - 1]!;
				if (groups[from + i] === groups[from + matched]) matched++;
				borders[i] = matched;
			}
			known = [from, to];
		}
		let matched = 0;
		for (let i = start; i < end; i++) {
			while (matched > 0 && groups[i] !== groups[from + matched]) matched = borders[matched - 1]!;
			if (groups[i] === groups[from + matched] && ++matched === length) return true;
		}
		return false;
	};
}

/** Makes floats that are equal the same bits: all zeros and, inside of other values, all kinds of nan. */
function alignFloats(column: Column): Column {
	if (column instanceof ColumnNullable) return new ColumnNullable(alignFloats(column.nested), column.nulls);
	if (column instanceof ColumnArray) return new ColumnArray(column.offsets, alignFloats(column.data));
	if (column instanceof ColumnTuple) return new ColumnTuple(column.elements.map(alignFloats), column.size);
	if (!(column instanceof ColumnVector) || (column.kind !== "f32" && column.kind !== "f64")) return column;
	const data = (column.data as Float64Array).map((value) => (value === 0 ? 0 : Number.isNaN(value) ? Number.NaN : value));
	return new ColumnVector(column.kind, data);
}

/** Gives each nan that is an element itself a number of its own, since it equals nothing. Returns the number of numbers. */
function separateNans(column: Column, groups: Uint32Array, count: number): number {
	if (!(column instanceof ColumnVector) || (column.kind !== "f32" && column.kind !== "f64")) return count;
	const { data } = column;
	for (let i = 0; i < data.length; i++) if (Number.isNaN(data[i])) groups[i] = count++;
	return count;
}

function hasFunction(name: string, prepare: (count: number) => Search): FunctionDefinition {
	return {
		name,
		arity: 2,
		dynamicResult: types.uint8,
		returnType(args) {
			const wrong = args.findIndex(({ type }) => !isArray(type));
			if (wrong < 0) return types.uint8;
			throw new DbError(
				"ILLEGAL_TYPE_OF_ARGUMENT",
				`Argument ${wrong} for function ${name} must be an array but it has type ${args[wrong]!.type.name}.`,
			);
		},
		execute(args, _type, rows, context) {
			const common = getLeastSupertype(args.map(({ type }) => type)) as ArrayType;
			const [first, second] = args.map(({ column, type }) =>
				arraySource({ column: castColumn(column, type, common, context), type: common }),
			);
			const all = concatColumns([first!.data, second!.data]);
			// Proton takes elements that are null for the value below, which is mostly the default one.
			const elements = alignFloats(all instanceof ColumnNullable ? all.nested : all);
			const { groups, count } = numberRows([elements], [removeNullable(common.nested)], elements.size);
			const search = prepare(separateNans(elements, groups, count));
			const base = first!.data.size;
			const result = new Uint8Array(rows);
			for (let row = 0; row < rows; row++) {
				const isFound = search(groups, first!.start(row), first!.end(row), base + second!.start(row), base + second!.end(row), row);
				result[row] = isFound ? 1 : 0;
			}
			return u8Column(result);
		},
	};
}

register(hasFunction("has_all", lookUp(true)), hasFunction("has_any", lookUp(false)), hasFunction("has_substr", lookUpWhole));
