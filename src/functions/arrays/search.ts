import { type Column, ColumnArray, ColumnConst, ColumnLowCardinality, type ColumnMap, ColumnNullable } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { castColumn } from "../../interpreter/cast.ts";
import {
	ArrayType,
	type DataType,
	getLeastSupertype,
	isEnum,
	isFloat,
	isInteger,
	isLowCardinality,
	isNullable,
	type MapType,
	removeLowCardinality,
	removeNullable,
	types,
} from "../../types/index.ts";
import { register } from "../core/define.ts";
import { columnTypeName } from "../core/structure.ts";
import type { Argument, FunctionContext, FunctionDefinition } from "../function.ts";
import {
	alignNumbers,
	cannotCompare,
	isPlainNumber,
	isText,
	type Match,
	sameBytes,
	sameNumbers,
	sameOrder,
	sameText,
	sameValues,
} from "./equality.ts";
import { type ArraySource, arraySource, u8Column, u64Column } from "./support.ts";

/** `has`, `index_of` and `count_equal`: all look for a value in an array. */

/** `first` stops at the first element that matches and gives its position, counted from 1. */
type Goal = "first" | "count";

function search(array: ArraySource, rows: number, goal: Goal, match: Match): Uint32Array {
	const found = new Uint32Array(rows);
	for (let row = 0; row < rows; row++) {
		const start = array.start(row);
		const end = array.end(row);
		if (goal === "count") {
			let count = 0;
			for (let i = start; i < end; i++) if (match(i, row)) count++;
			found[row] = count;
		} else {
			let i = start;
			while (i < end && !match(i, row)) i++;
			if (i < end) found[row] = i - start + 1;
		}
	}
	return found;
}

/** The same for one number that is looked for in all rows, without calls in the loop. */
function searchNumber(offsets: Uint32Array, data: ArrayLike<number>, wanted: number, goal: Goal): Uint32Array {
	const rows = offsets.length - 1;
	const found = new Uint32Array(rows);
	for (let row = 0; row < rows; row++) {
		const start = offsets[row]!;
		const end = offsets[row + 1]!;
		if (goal === "count") {
			let count = 0;
			for (let i = start; i < end; i++) if (data[i] === wanted) count++;
			found[row] = count;
		} else {
			let i = start;
			while (i < end && data[i] !== wanted) i++;
			if (i < end) found[row] = i - start + 1;
		}
	}
	return found;
}

function decoded(column: Column): Column {
	if (column instanceof ColumnConst) return new ColumnConst(decoded(column.data), column.size);
	return column instanceof ColumnLowCardinality ? column.decode() : column;
}

interface Values {
	readonly column: Column;
	readonly type: DataType;
	readonly nulls: Uint8Array | undefined;
}

/** Takes the nulls off a column that is not constant. */
function split(column: Column, type: DataType): Values {
	if (!(column instanceof ColumnNullable)) return { column, type: removeNullable(type), nulls: undefined };
	return { column: column.nested, type: removeNullable(type), nulls: column.nulls };
}

function neverNull(match: Match, nulls: Uint8Array | undefined): Match {
	return nulls ? (i, row) => nulls[i] === 0 && match(i, row) : match;
}

/** Looks in a constant array. Numbers of different types are compared exactly. */
function searchConstant(array: Argument, item: Argument, rows: number, goal: Goal): Uint32Array {
	const source = arraySource(array);
	const elements = split(decoded(source.data), removeLowCardinality(source.type));
	const { nulls } = elements;
	const isConst = item.column instanceof ColumnConst;
	const itemType = removeLowCardinality(item.type);
	const plain = decoded(isConst ? item.column.data : item.column);
	const value = split(plain, itemType);
	// The value under a null in a column still takes part, if it has no dictionary.
	const isHidden = isConst || isLowCardinality(item.type);
	const itemNulls = value.nulls;
	const matchesNull = isConst || !isLowCardinality(item.type);
	const equal: Match = value.type.id === "nothing" ? () => false : sameValues(elements.column, elements.type, value.column, value.type);
	const match: Match = (i, row) => {
		const isNull = itemNulls !== undefined && itemNulls[row] !== 0;
		if (nulls !== undefined && nulls[i] !== 0) return isNull && matchesNull;
		return (!isNull || !isHidden) && equal(i, row);
	};
	if (!isConst) return search(source, rows, goal, match);
	return search(source, 1, goal, match);
}

/** Looks for nulls. */
function searchNull(array: ColumnArray, nulls: Uint8Array | undefined, goal: Goal): Uint32Array {
	return nulls ? searchNumber(array.offsets, nulls, 1, goal) : new Uint32Array(array.size);
}

function wrongInside(name: string): DbError {
	return new DbError("ILLEGAL_COLUMN", `Illegal internal type of first argument of function ${name}`);
}

/** Looks in arrays of numbers for numbers. */
function searchNumbers(source: ArraySource, array: ColumnArray, elements: Values, item: Values, isConst: boolean, goal: Goal): Uint32Array {
	const [a, b] = alignNumbers(elements.column, isConst ? (item.column as ColumnConst).data : item.column);
	if (isConst && !elements.nulls && a.kind !== "i64" && a.kind !== "u64") {
		return searchNumber(array.offsets, a.data as ArrayLike<number>, b.data[0] as number, goal);
	}
	return searchWithNulls(source, array.size, elements.nulls, item.nulls, isConst, sameNumbers(a, b), goal);
}

/** Null equals null, if both sides can be null at all. */
function searchWithNulls(
	source: ArraySource,
	rows: number,
	nulls: Uint8Array | undefined,
	itemNulls: Uint8Array | undefined,
	isConst: boolean,
	equal: Match,
	goal: Goal,
): Uint32Array {
	if (isConst)
		return search(
			source,
			rows,
			goal,
			neverNull((i) => equal(i, 0), nulls),
		);
	if (!itemNulls) return search(source, rows, goal, neverNull(equal, nulls));
	return search(source, rows, goal, (i, row) => {
		const isNull = nulls !== undefined && nulls[i] !== 0;
		return isNull === (itemNulls[row] !== 0) && (isNull || equal(i, row));
	});
}

/** Looks in arrays of strings. The text under a null is compared like any other. */
function searchTexts(source: ArraySource, rows: number, elements: Values, item: Values, isConst: boolean, goal: Goal): Uint32Array {
	const { nulls } = elements;
	const itemNulls = item.nulls;
	const equal = sameText(elements.column, isConst ? (item.column as ColumnConst).data : item.column);
	if (isConst)
		return search(
			source,
			rows,
			goal,
			neverNull((i) => equal(i, 0), nulls),
		);
	return search(source, rows, goal, (i, row) => {
		if (nulls !== undefined && nulls[i] !== 0) return itemNulls !== undefined && itemNulls[row] !== 0;
		return equal(i, row);
	});
}

function searchDictionary(name: string, array: Argument, item: Argument, rows: number, goal: Goal, context: FunctionContext): Uint32Array {
	const source = arraySource(array);
	const { dictionary, indexes } = source.data as ColumnLowCardinality;
	const valueType = removeLowCardinality(source.type);
	if (item.column instanceof ColumnConst) {
		const wanted = castColumn(item.column.data, item.type, valueType, context).full();
		const isNull = wanted.isNullAt(0);
		const values = split(dictionary, valueType);
		const equal = isNull ? undefined : bytesEqual(values.column, split(wanted, valueType).column);
		// Entries of the dictionary are tested once.
		const flags = Uint8Array.from({ length: dictionary.size }, (_, i) =>
			(dictionary.isNullAt(i) ? isNull : (equal?.(i, 0) ?? false)) ? 1 : 0,
		);
		return search(source, rows, goal, (i) => flags[indexes[i]!] === 1);
	}
	const elements = split(dictionary.gather(indexes), valueType);
	const value = split(decoded(item.column), removeLowCardinality(item.type));
	if (!isNullable(valueType) && isLowCardinality(item.type) && isNullable(item.type.nested)) throw wrongInside(name);
	if (isPlainNumber(elements.type) && isPlainNumber(value.type)) {
		return searchNumbers(source, array.column as ColumnArray, elements, value, false, goal);
	}
	if (elements.type.id === "string") {
		if (value.type.id !== "string") throw wrongInside(name);
		return searchTexts(source, rows, elements, value, false, goal);
	}
	if (elements.column.kind !== value.column.kind) throw cannotCompare(elements.type, value.type);
	// Proton looks for the value of the first row in all rows.
	const equal = sameOrder(elements.column, value.column);
	return searchWithNulls(source, rows, elements.nulls, value.nulls, false, (i) => equal(i, 0), goal);
}

function bytesEqual(a: Column, b: Column): Match {
	return a.kind === "string" ? sameText(a, b) : sameBytes(a, b);
}

/** Proton leaves the dictionary of a constant in place, and then can compare it only if its type has to be changed anyway. */
function checkDictionaryConstant(elementType: DataType, itemType: DataType): void {
	const common = getLeastSupertype([elementType, itemType]);
	if (itemType.equals(common)) {
		throw new DbError("ILLEGAL_COLUMN", `Columns ${columnTypeName(common)} and ColumnLowCardinality cannot be compared`);
	}
	if (isNullable(itemType)) throw new DbError("ILLEGAL_COLUMN", "Illegal column for DataTypeNullable");
}

function searchArrays(name: string, array: Argument, item: Argument, rows: number, goal: Goal, context: FunctionContext): Uint32Array {
	const elementType = (array.type as ArrayType).nested;
	if (isLowCardinality(elementType)) return searchDictionary(name, array, item, rows, goal, context);
	const source = arraySource(array);
	const column = array.column as ColumnArray;
	const elements = split(source.data, elementType);
	const isConst = item.column instanceof ColumnConst;
	const itemType = removeLowCardinality(item.type);
	const hasDictionary = isLowCardinality(item.type);
	if (isConst ? item.column.isNullAt() : isNullable(itemType) && itemType.onlyNull) return searchNull(column, elements.nulls, goal);
	if (isConst && hasDictionary) checkDictionaryConstant(elements.type, itemType);
	// Nulls of constants and of dictionaries are not taken off, and equal nothing.
	const isPlain = !isConst && !hasDictionary;
	const value = isPlain ? split(item.column, itemType) : { column: decoded(item.column), type: itemType, nulls: undefined };
	if (isPlainNumber(elements.type) && isPlainNumber(value.type)) return searchNumbers(source, column, elements, value, isConst, goal);
	if (elements.type.id === "string" && (value.type.id === "string" || (isConst && isText(value.type)))) {
		return searchTexts(source, rows, elements, value, isConst, goal);
	}
	const common = getLeastSupertype([elements.type, value.type]);
	const left = castColumn(elements.column, elements.type, common, context).full();
	const right = castColumn(value.column, value.type, common, context);
	const equal = sameOrder(left, isConst ? (right as ColumnConst).data : right);
	return searchWithNulls(source, rows, elements.nulls, value.nulls, isConst, equal, goal);
}

/** Throws if elements and the value have nothing in common. */
function checkComparable(element: DataType, item: DataType): void {
	const a = removeNullable(removeLowCardinality(element));
	const b = removeNullable(removeLowCardinality(item));
	const isNative = (type: DataType): boolean => (isInteger(type) && type.bits <= 64) || isFloat(type) || type.id === "bool";
	if (!((isNative(a) || isEnum(a)) && isNative(b))) getLeastSupertype([a, b]);
}

interface SearchFunction {
	readonly name: string;
	readonly goal: Goal;
	/** Also looks for keys in maps, and only tells if there is one. */
	readonly isTest?: boolean;
}

/** `has` and its like. */
export function searchFunction({ name, goal, isTest = false }: SearchFunction): FunctionDefinition {
	return {
		name,
		arity: 2,
		ownNulls: true,
		ownLowCardinality: true,
		ownConstants: true,
		returnType([array, item]) {
			const { type } = array!;
			const isMap = isTest && type.id === "map";
			if (!isMap && type.id !== "array") {
				const wanted = isTest ? "an array or map" : "an array";
				throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `First argument for function ${name} must be ${wanted}.`);
			}
			const element = isMap ? (type as MapType).key : (type as ArrayType).nested;
			if (!(isNullable(item!.type) && item!.type.onlyNull)) checkComparable(element, item!.type);
			return isTest ? types.bool : types.uint64;
		},
		execute([list, item], resultType, rows, context) {
			if (rows === 0) return resultType.createColumn();
			let array = list!;
			if (array.type.id === "map") {
				const { nested, keys } = array.column.full() as ColumnMap;
				array = { ...array, column: new ColumnArray(nested.offsets, keys), type: new ArrayType((array.type as MapType).key) };
			}
			const isConst = array.column instanceof ColumnConst;
			const found = isConst ? searchConstant(array, item!, rows, goal) : searchArrays(name, array, item!, rows, goal, context);
			const result = isTest ? u8Column(Uint8Array.from(found, (position) => (position === 0 ? 0 : 1))) : u64Column(found);
			return isConst && item!.column instanceof ColumnConst ? new ColumnConst(result, rows) : result;
		},
	};
}

register(
	...[
		{ name: "has", goal: "first", isTest: true } as const,
		{ name: "index_of", goal: "first" } as const,
		{ name: "count_equal", goal: "count" } as const,
	].map(searchFunction),
);
