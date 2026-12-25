import { type Column, ColumnConst, type ColumnMap, type ColumnVector, type RowIndexes, type vectorWidth } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { ArrayType, type DataType, isInteger, type MapType, types } from "../../types/index.ts";
import { callFunction, dataOf, register } from "../core/define.ts";
import { convertIntegers } from "../core/numbers.ts";
import type { Argument, FunctionContext } from "../function.ts";
import { arraySource, type ArraySource, fixedRows, integerReader, textsOf } from "./support.ts";

/** `list[2]`, `map['key']` and `text[1]` for JSON arrays. */

/** Where the elements at the positions of an index stand, or -1. Positions count from 1, or back from the end if they are negative. */
function findPositions(array: ArraySource, index: Column, rows: number): Int32Array {
	const found = new Int32Array(rows);
	const position = integerReader(index);
	// Very large positions stand past the end.
	const isSigned = (dataOf(index) as ColumnVector).kind !== "u64";
	for (let row = 0; row < rows; row++) {
		const at = position(row);
		const start = array.start(row);
		const end = array.end(row);
		if (at > 0 && at <= end - start) found[row] = start + at - 1;
		else found[row] = isSigned && at < 0 && -at <= end - start ? end + at : -1;
	}
	return found;
}

/** Numbers and dates that are plain integers inside. */
const integers = new Set(["bool", "date", "date32", "datetime", "enum8", "enum16", "interval"]);
const isWhole = (type: DataType): boolean => isInteger(type) || integers.has(type.id);
const isText = (type: DataType): boolean => type.id === "string" || type.id === "fixed_string";

type Match = (key: number, row: number) => boolean;

/** Compares a key of a map with what is asked for in a row; `undefined` if the types have nothing in common. */
function keyMatcher(keys: Column, keyType: DataType, wanted: Column, wantedType: DataType): Match | undefined {
	const isConst = wanted instanceof ColumnConst;
	let values = isConst ? wanted.data : wanted;
	const step = isConst ? 0 : 1;
	if (isText(keyType) && isText(wantedType)) {
		const a = textsOf(keys)!;
		const b = textsOf(values)!;
		return (key, row) => {
			const from = a.start(key);
			const start = b.start(row * step);
			const length = b.end(row * step) - start;
			if (a.end(key) - from !== length) return false;
			for (let i = 0; i < length; i++) if (a.chars[from + i] !== b.chars[start + i]) return false;
			return true;
		};
	}
	if (isWhole(keyType) && isWhole(wantedType)) values = convertIntegers(values, keys.kind as keyof typeof vectorWidth);
	else if (keyType.id !== wantedType.id || !(keyType.id === "uuid" || keyType.id === "ipv4" || keyType.id === "ipv6")) return undefined;
	const { data: a, width } = fixedRows(keys)!;
	const { data: b } = fixedRows(values)!;
	if (width === 1) return (key, row) => a[key] === b[row * step];
	return (key, row) => {
		for (let i = 0; i < width; i++) if (a[key * width + i] !== b[row * step * width + i]) return false;
		return true;
	};
}

/** Where the first entries with a key stand in the maps, or -1. */
export function findKeys(map: Argument, wanted: Argument, rows: number, name: string): { values: Column; found: RowIndexes } {
	const { key } = map.type as MapType;
	const isConst = map.column instanceof ColumnConst;
	const { offsets, keys, values } = (isConst ? (map.column as ColumnConst).data : map.column) as ColumnMap;
	const matches = keyMatcher(keys, key, wanted.column, wanted.type);
	if (!matches) {
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal types of arguments: ${map.type.name}, ${wanted.type.name} for function ${name}`);
	}
	const found = new Int32Array(rows);
	for (let row = 0; row < rows; row++) {
		const at = isConst ? 0 : row;
		const end = offsets[at + 1]!;
		let i = offsets[at]!;
		while (i < end && !matches(i, row)) i++;
		found[row] = i < end ? i : -1;
	}
	return { values, found };
}

function elementOf(array: Argument, index: Argument, rows: number): Column {
	const { type, column } = index;
	const isPlace = array.column instanceof ColumnConst || !(column instanceof ColumnConst);
	if (isInteger(type) && type.bits > 64) {
		if (isPlace) throw new DbError("ILLEGAL_COLUMN", "Second argument for function array_element must have uint or int type.");
		throw new DbError("LOGICAL_ERROR", "Illegal type of array index");
	}
	if (!isPlace && (type.id === "bool" || !(isInteger(type) && type.signed)) && integerReader(column)(0) === 0) {
		throw new DbError("ZERO_ARRAY_OR_TUPLE_INDEX", "array indices are 1-based");
	}
	const source = arraySource(array);
	return source.data.gather(findPositions(source, column, rows));
}

function wrongType(message: string): never {
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
}

register({
	name: "array_element",
	cheap: true,
	returnType(args) {
		const [list, index] = args;
		if (args.length !== 1 && args.length !== 2) {
			throw new DbError(
				"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
				`Number of arguments for function array_element doesn't match: passed ${args.length}, should be 1 or 2`,
			);
		}
		const { type } = list!;
		if (type.id === "map") return index ? (type as MapType).value : type;
		if (type.id !== "array" && type.id !== "string") {
			wrongType(`First argument for function 'array_element' must be array or string, got '${type.name}' instead`);
		}
		if (index && !isInteger(index.type) && index.type.id !== "bool") {
			wrongType(`Second argument for function 'array_element' must be integer, got '${index.type.name}' instead`);
		}
		const array = type.id === "array" ? (type as ArrayType) : new ArrayType(types.string);
		return index ? array.nested : array;
	},
	execute(args, _resultType, rows, context: FunctionContext) {
		const [list, index] = args as [Argument, Argument | undefined];
		if (list.type.id === "map" && index) {
			const { values, found } = findKeys(list, index, rows, "array_element");
			return values.gather(found);
		}
		// Text is read as JSON.
		const array = list.type.id === "string" ? callFunction("json_extract_array", [list], rows, context) : list;
		return index ? elementOf(array, index, rows) : array.column;
	},
});
