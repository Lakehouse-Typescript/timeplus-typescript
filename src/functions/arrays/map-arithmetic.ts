import { type Column, ColumnArray, ColumnMap, ColumnTuple, ColumnVector, concatColumns, type VectorKind } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import {
	ArrayType,
	type DataType,
	DecimalType,
	isArray,
	isDecimal,
	isFloat,
	isInteger,
	isMap,
	isTuple,
	MapType,
	TupleType,
	types,
} from "../../types/index.ts";
import { convertNumbers } from "../core/convert-numbers.ts";
import { register } from "../core/define.ts";
import type { Argument, FunctionDefinition } from "../function.ts";
import { allocateWords, arraysOf, fixedRows, numberRows, sameOffsets } from "./support.ts";

/** `map_add` and `map_subtract` work on maps, and on pairs of arrays with keys and values. */

/** The type that sums of numbers have, if there is one. */
function promote(type: DataType): DataType | undefined {
	if (type.id === "bool") return types.uint64;
	if (isInteger(type)) return type.bits > 64 ? type : type.signed ? types.int64 : types.uint64;
	if (isFloat(type)) return types.float64;
	return isDecimal(type) ? DecimalType.widest(type.id === "decimal256" ? type.id : "decimal128", type.scale) : undefined;
}

const keyTypes = /^(enum8|enum16|u?int\d+|bool|date|datetime|uuid|string|fixed_string)$/;

function wrongType(message: string): never {
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
}

/** The types of the keys and the values of an argument. */
function partsOf(name: string, type: DataType, isForMaps: boolean): { key: DataType; value: DataType } {
	if (isForMaps) {
		if (isMap(type)) return type;
		throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `${name} accepts at least two maps`);
	}
	if (!isTuple(type)) throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `${name} accepts at least two map tuples`);
	const [keys, values] = type.elements;
	if (type.elements.length !== 2 || !isArray(keys!) || !isArray(values!)) {
		return wrongType(`Each tuple in ${name} arguments should consist of two arrays`);
	}
	return { key: keys.nested, value: values.nested };
}

function commonParts(name: string, args: readonly { readonly type: DataType }[]): { key: DataType; value: DataType } {
	const isForMaps = isMap(args[0]!.type);
	let common: { key: DataType; value: DataType } | undefined;
	for (const { type } of args) {
		const { key, value } = partsOf(name, type, isForMaps);
		const sum = promote(value) ?? wrongType("Values to be summed are expected to be numeric, float or decimal.");
		common ??= { key, value: sum };
		if (!key.equals(common.key)) wrongType(`Expected same ${common.key.name} type for all keys in ${name}`);
		if (isFloat(sum) !== isFloat(common.value)) wrongType(`All value types in ${name} should be either or float or integer`);
		if (!sum.equals(common.value)) {
			wrongType(`All value types in ${name} should be promotable to ${common.value.name}, got ${sum.name}`);
		}
	}
	return common!;
}

/** Keys and values of all rows of an argument. A constant one has a single row. */
interface Entries {
	readonly offsets: Uint32Array;
	readonly keys: Column;
	readonly values: Column;
	readonly isConst: boolean;
}

function entriesOf({ column }: Argument): Entries {
	const plain = column.isConst ? column.slice(0, 1).full() : column;
	if (plain instanceof ColumnMap) {
		const { offsets, data } = arraysOf(plain.nested);
		const [keys, values] = (data as ColumnTuple).elements as [Column, Column];
		return { offsets, keys, values, isConst: column.isConst };
	}
	const [keys, values] = (plain as ColumnTuple).elements.map(arraysOf) as [ColumnArray, ColumnArray];
	if (!sameOffsets(keys.offsets, values.offsets)) {
		throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", "Key and value array should have same amount of elements");
	}
	return { offsets: keys.offsets, keys: keys.data, values: values.data, isConst: column.isConst };
}

/** Adds up numbers in numbered places. The first one to come to a place replaces what is there. The result has a given number of rows. */
interface Sums {
	add(place: number, row: number, isFirst: boolean, isNegative: boolean): void;
	/** Writes the sum at a place to a row of the result. */
	write(place: number, row: number): void;
	readonly result: Column;
}

function floatSums(values: Column, places: number, rows: number): Sums {
	const { data } = values as ColumnVector;
	const sums = new Float64Array(places);
	const result = new Float64Array(rows);
	return {
		add(place, row, isFirst, isNegative) {
			const value = isNegative ? -(data[row] as number) : (data[row] as number);
			sums[place] = isFirst ? value : sums[place]! + value;
		},
		write(place, row) {
			result[row] = sums[place]!;
		},
		result: new ColumnVector("f64", result),
	};
}

/** Integers wrap around. */
function integerSums(values: Column, places: number, rows: number): Sums {
	const { data: source, width } = fixedRows(values)!;
	const sums = new Int32Array(places * width);
	const { column, words } = allocateWords(values.kind as "i64", rows);
	return {
		add(place, row, isFirst, isNegative) {
			// Taking a number away is adding its opposite: all bits flipped, plus one.
			let carry = isNegative ? 1 : 0;
			const flip = isNegative ? -1 : 0;
			for (let k = 0; k < width; k++) {
				const at = place * width + k;
				const sum = (isFirst ? 0 : sums[at]! >>> 0) + ((source[row * width + k]! ^ flip) >>> 0) + carry;
				sums[at] = sum;
				carry = sum > 4294967295 ? 1 : 0;
			}
		},
		write(place, row) {
			for (let k = 0; k < width; k++) words[row * width + k] = sums[place * width + k]!;
		},
		result: column,
	};
}

function mapOperation(name: string, isMinus: boolean): FunctionDefinition {
	return {
		name,
		returnType(args) {
			if (args.length < 2) throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `${name} accepts at least two maps or map tuples`);
			const { type } = args[0]!;
			if (!isMap(type) && !isTuple(type)) wrongType(`${name} only accepts maps`);
			const { key, value } = commonParts(name, args);
			return isMap(type) ? new MapType(key, value) : new TupleType([new ArrayType(key), new ArrayType(value)]);
		},
		execute(args, _type, rows) {
			const { key, value } = commonParts(name, args);
			if (!keyTypes.test(key.id)) wrongType(`Illegal column type ${key.name} for keys in arguments of function ${name}`);
			if (isDecimal(value)) wrongType(`Illegal column type ${value.name} for values in arguments of function ${name}`);
			const all = args.map(entriesOf);
			const keys = concatColumns(all.map((entries) => entries.keys));
			const { kind } = value as DataType & { kind: VectorKind };
			const { groups, count } = numberRows([keys], [key], keys.size);
			const ranks = ranksOf(keys, groups, count);
			const bases: number[] = [];
			let base = 0;
			let most = 0;
			for (const { keys, isConst } of all) {
				bases.push(base);
				base += keys.size;
				most += keys.size * (isConst ? rows : 1);
			}
			const values = concatColumns(all.map((entries) => convertNumbers(entries.values, kind, entries.values.size)));
			const sums = kind === "f64" ? floatSums(values, count, most) : integerSums(values, count, most);

			const lastSeen = new Uint32Array(count);
			const found = new Uint32Array(count);
			const offsets = new Uint32Array(rows + 1);
			const taken = new Uint32Array(most);
			let at = 0;
			for (let row = 0; row < rows; row++) {
				let size = 0;
				for (let k = 0; k < all.length; k++) {
					const { isConst } = all[k]!;
					const place = isConst ? 0 : row;
					const end = bases[k]! + all[k]!.offsets[place + 1]!;
					for (let i = bases[k]! + all[k]!.offsets[place]!; i < end; i++) {
						const rank = ranks.of[groups[i]!]!;
						const isFirst = lastSeen[rank] !== row + 1;
						if (isFirst) {
							lastSeen[rank] = row + 1;
							found[size++] = rank;
						}
						// Only the first number of the first map is not taken away.
						sums.add(rank, i, isFirst, isMinus && !(isFirst && k === 0));
					}
				}
				for (const rank of found.subarray(0, size).sort()) {
					sums.write(rank, at);
					taken[at++] = ranks.rows[rank]!;
				}
				offsets[row + 1] = at;
			}
			const resultKeys = keys.gather(taken.subarray(0, at));
			const resultValues = sums.result.slice(0, at);
			if (isMap(args[0]!.type)) return ColumnMap.from(offsets, resultKeys, resultValues);
			return new ColumnTuple([new ColumnArray(offsets, resultKeys), new ColumnArray(offsets, resultValues)], rows);
		},
	};
}

/** The places of the different keys in their order, and a row with the key at each place. */
function ranksOf(keys: Column, groups: Uint32Array, count: number): { of: Uint32Array; rows: Uint32Array } {
	const rows = new Uint32Array(count);
	for (let i = groups.length; i-- > 0; ) rows[groups[i]!] = i;
	const order = Array.from({ length: count }, (_, group) => group).sort((a, b) => keys.compare(rows[a]!, keys, rows[b]!, 1));
	const ranks = new Uint32Array(count);
	for (let rank = 0; rank < count; rank++) ranks[order[rank]!] = rank;
	return { of: ranks, rows: Uint32Array.from(order, (group) => rows[group]!) };
}

register(mapOperation("map_add", false), mapOperation("map_subtract", true));
