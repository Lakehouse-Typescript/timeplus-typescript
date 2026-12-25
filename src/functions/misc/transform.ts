import { type Column, ColumnConst, type ColumnString, ColumnVector, concatColumns, type Value } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { convertValue } from "../../interpreter/convert-value.ts";
import {
	type ArrayType,
	type DataType,
	getLeastSupertype,
	isArray,
	isDateOrDateTime,
	isDecimal,
	isEnum,
	isFloat,
	isNumber,
	types,
} from "../../types/index.ts";
import { convertNumbers } from "../core/convert-numbers.ts";
import { callFunction, dataOf, register } from "../core/define.ts";
import { columnTypeName } from "../core/structure.ts";
import type { Argument, ArgumentInfo, FunctionContext, FunctionDefinition } from "../function.ts";
import { textsOf } from "../text/texts.ts";
import { takeDefaults } from "./rows.ts";

/** `transform`, which looks values up in a list and gives those of another list at the same places. */

const wrongType = (message: string) => new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);

/** Types whose values are numbers in memory. */
const isNumeric = (type: DataType) => isNumber(type) || isDecimal(type) || isEnum(type) || isDateOrDateTime(type) || type.id === "ipv4";
const isText = (type: DataType) => type.id === "string";
const areAlike = (a: DataType, b: DataType) => isNumeric(a) === isNumeric(b) && isText(a) === isText(b);

const signature = (verb: string) =>
	wrongType(
		`Function transform ${verb} signature: transform(T, array(T), array(U), U) -> U; or transform(T, array(T), array(T)) -> T; where T and U are types.`,
	);

function resultType(args: readonly ArgumentInfo[]): DataType {
	if (args.length !== 3 && args.length !== 4) {
		throw new DbError(
			"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
			`Number of arguments for function transform doesn't match: passed ${args.length}, should be 3 or 4`,
		);
	}
	const [value, from, to, other] = args.map(({ type }) => type) as [DataType, DataType, DataType, DataType | undefined];
	const mustBe = (type: DataType, which: string) =>
		wrongType(`Unsupported type ${type.name} of ${which} of function transform, must be numeric type or Date/DateTime or String`);
	if (!isNumeric(value) && !isText(value)) throw mustBe(value, "first argument");
	if (!isArray(from)) throw wrongType("Second argument of function transform, must be array of source values to transform from.");
	if (!areAlike(value, from.nested)) {
		throw wrongType(
			"First argument and elements of array of second argument of function transform must have compatible types: both numeric or both strings.",
		);
	}
	if (!isArray(to)) throw wrongType("Third argument of function transform, must be array of destination values to transform to.");
	if (!other) {
		if (!areAlike(value, to.nested)) throw signature("has");
		return getLeastSupertype([value, to.nested]);
	}
	if (!isNumeric(other) && !isText(other)) throw mustBe(other, "fourth argument (default value)");
	if (!areAlike(other, to.nested)) throw signature("have");
	return isNumeric(other) ? getLeastSupertype([to.nested, other]) : to.nested;
}

function checkLists(from: readonly Value[], to: readonly Value[]): void {
	if (from.length === 0) throw new DbError("BAD_ARGUMENTS", "Empty arrays are illegal in function transform");
	if (from.length !== to.length) {
		throw new DbError("BAD_ARGUMENTS", "Second and third arguments of function transform must be arrays of same size");
	}
}

const wordView = new DataView(new ArrayBuffer(8));

/** The 64 bits that stand for a number of any type. Decimals and times count without their scale. */
function bitsOf(value: Value, type: DataType): bigint {
	if (isFloat(type)) {
		wordView.setFloat64(0, value as number);
		return wordView.getBigInt64(0);
	}
	if (type.id === "ipv4" || /(128|256)$/.test(type.id)) throw new DbError("BAD_ARGUMENTS", "Unexpected type in function 'transform'");
	return BigInt.asIntN(64, BigInt(value as number | bigint));
}

/** Finds numbers of 64 bits, given as two halves. */
class NumberTable {
	readonly #mask: number;
	/** Entry numbers plus one; 0 is free. */
	readonly #slots: Int32Array;
	readonly #halves: Int32Array;

	constructor(keys: readonly bigint[]) {
		let size = 16;
		while (size < keys.length * 2) size *= 2;
		this.#mask = size - 1;
		this.#slots = new Int32Array(size);
		this.#halves = new Int32Array(BigInt64Array.from(keys).buffer);
		// A key that is there twice has the place of the last one.
		for (let entry = 0; entry < keys.length; entry++) {
			this.#slots[this.#slot(this.#halves[2 * entry]!, this.#halves[2 * entry + 1]!)] = entry + 1;
		}
	}

	#slot(low: number, high: number): number {
		const mixed = Math.imul(low ^ Math.imul(high, 0x9e3779b1), 0x85ebca6b);
		for (let slot = (mixed ^ (mixed >>> 15)) & this.#mask; ; slot = (slot + 1) & this.#mask) {
			const entry = this.#slots[slot]! - 1;
			if (entry < 0 || (this.#halves[2 * entry] === low && this.#halves[2 * entry + 1] === high)) return slot;
		}
	}

	find(low: number, high: number): number {
		return this.#slots[this.#slot(low, high)]! - 1;
	}

	/** The entry of each number, or -1. */
	findAll({ data }: ColumnVector, rows: number): Int32Array {
		const entries = new Int32Array(rows);
		if (data.BYTES_PER_ELEMENT === 8) {
			const halves = new Int32Array(data.buffer, data.byteOffset, rows * 2);
			for (let row = 0; row < rows; row++) entries[row] = this.find(halves[2 * row]!, halves[2 * row + 1]!);
			return entries;
		}
		// Smaller numbers are filled up with zeros. Because of that negative ones never match, nor do floats other than 0.
		const { buffer, byteOffset } = data;
		if (data.BYTES_PER_ELEMENT === 4) {
			const halves = new Int32Array(buffer, byteOffset, rows);
			for (let row = 0; row < rows; row++) entries[row] = this.find(halves[row]!, 0);
			return entries;
		}
		const numbers = data.BYTES_PER_ELEMENT === 2 ? new Uint16Array(buffer, byteOffset, rows) : new Uint8Array(buffer, byteOffset, rows);
		const known = new Int32Array(rows < 1000 ? 0 : 1 << (8 * data.BYTES_PER_ELEMENT));
		if (known.length === 0) {
			for (let row = 0; row < rows; row++) entries[row] = this.find(numbers[row]!, 0);
			return entries;
		}
		for (let number = 0; number < known.length; number++) known[number] = this.find(number, 0);
		for (let row = 0; row < rows; row++) entries[row] = known[numbers[row]!]!;
		return entries;
	}
}

/** Finds texts. */
class TextTable {
	readonly #mask: number;
	readonly #slots: Int32Array;
	readonly #keys: ColumnString;

	constructor(keys: ColumnString) {
		let size = 16;
		while (size < keys.size * 2) size *= 2;
		this.#mask = size - 1;
		this.#slots = new Int32Array(size);
		this.#keys = keys;
		const { chars, offsets } = keys;
		for (let entry = 0; entry < keys.size; entry++) this.#slots[this.#slot(chars, offsets[entry]!, offsets[entry + 1]!)] = entry + 1;
	}

	#slot(chars: Uint8Array, start: number, end: number): number {
		let hash = end - start;
		for (let i = start; i < end; i++) hash = Math.imul(hash ^ chars[i]!, 0x01000193);
		for (let slot = (hash ^ (hash >>> 15)) & this.#mask; ; slot = (slot + 1) & this.#mask) {
			const entry = this.#slots[slot]! - 1;
			if (entry < 0 || this.#equals(entry, chars, start, end)) return slot;
		}
	}

	#equals(entry: number, chars: Uint8Array, start: number, end: number): boolean {
		const { chars: keyChars, offsets } = this.#keys;
		let at = offsets[entry]!;
		if (offsets[entry + 1]! - at !== end - start) return false;
		for (let i = start; i < end; i++) if (chars[i] !== keyChars[at++]) return false;
		return true;
	}

	findAll(column: Column, rows: number): Int32Array {
		const { chars, offsets } = textsOf(column);
		const entries = new Int32Array(rows);
		for (let row = 0; row < rows; row++) entries[row] = this.#slots[this.#slot(chars, offsets[row]!, offsets[row + 1]!)]! - 1;
		return entries;
	}
}

interface Lookup {
	findAll(column: Column, rows: number): Int32Array;
	/** What each entry stands for. */
	readonly results: Column;
}

/** Numbers of the result: the low bytes of 64 bits, whatever those mean. */
function resultNumbers(bits: readonly bigint[], type: DataType): Column {
	const sample = type.createColumn();
	if (!(sample instanceof ColumnVector)) return sample;
	const { BYTES_PER_ELEMENT: width, constructor } = sample.data;
	const words = new Uint8Array(BigInt64Array.from(bits).buffer);
	const bytes = new Uint8Array(bits.length * width);
	for (let i = 0; i < bytes.length; i++) bytes[i] = words[Math.floor(i / width) * 8 + (i % width)]!;
	return new ColumnVector(sample.kind, new (constructor as new (buffer: ArrayBuffer) => ColumnVector["data"])(bytes.buffer));
}

/** A number as a double, with its scale. */
function toDouble(value: Value, type: DataType): number {
	return isDecimal(type) ? Number(value) / 10 ** type.scale : Number(value);
}

function makeLookup([value, from, to, other]: readonly Argument[], type: DataType): Lookup {
	const fromType = (from!.type as ArrayType).nested;
	const toType = (to!.type as ArrayType).nested;
	const keys = from!.column.get(0) as Value[];
	const values = to!.column.get(0) as Value[];
	checkLists(keys, values);
	const known: number[] = [];
	const keyBits: bigint[] = [];
	if (!isText(fromType)) {
		for (const [i, key] of keys.entries()) {
			const converted = convertValue(key, fromType, value!.type);
			if (converted === null) continue;
			known.push(i);
			keyBits.push(bitsOf(converted, value!.type));
		}
	}
	const kept = isText(fromType) ? values : known.map((i) => values[i]!);
	let results: Column;
	if (isText(toType)) results = toType.columnOf(kept);
	else {
		// If only the default is a float, the others become doubles too.
		const asDoubles = other !== undefined && isFloat(other.type) && !isFloat(toType);
		const bits = kept.map((item) => (asDoubles ? bitsOf(toDouble(item, toType), types.float64) : bitsOf(item, toType)));
		results = resultNumbers(bits, type);
	}
	if (isText(fromType)) {
		const table = new TextTable(fromType.columnOf(keys) as ColumnString);
		return { findAll: (column, rows) => table.findAll(column, rows), results };
	}
	const table = new NumberTable(keyBits);
	return { findAll: (column, rows) => table.findAll(column as ColumnVector, rows), results };
}

const lookupKey = "transform";

/** Lists that belong to a call in the text of the query are taken apart just once. */
function lookupOf(args: readonly Argument[], type: DataType, context: FunctionContext): Lookup {
	const found = context.call?.get(lookupKey) as { readonly from: Column; readonly to: Column; readonly lookup: Lookup } | undefined;
	const from = dataOf(args[1]!.column);
	const to = dataOf(args[2]!.column);
	if (found && found.from === from && found.to === to) return found.lookup;
	const lookup = makeLookup(args, type);
	context.call?.set(lookupKey, { from, to, lookup });
	return lookup;
}

const illegalColumn = (column: string, of: string) => new DbError("ILLEGAL_COLUMN", `Illegal column ${column} of ${of}`);

/** The column for rows without an entry. */
function defaultColumn(type: DataType, value: Column, other: Argument | undefined, valueType: DataType): Column {
	if (!other) {
		const given = columnTypeName(type);
		const wanted = columnTypeName(valueType);
		if (given === wanted) return value;
		throw illegalColumn(given, `elements of array of third argument of function transform, must be ${wanted}`);
	}
	if (isText(type)) return other.column;
	const data = dataOf(other.column);
	const numbers = convertNumbers(data, (type.createColumn() as ColumnVector).kind, data.size);
	return other.column.isConst ? type.constant(numbers.get(0), other.column.size) : numbers;
}

/** Columns that Proton knows how to fill; `datetime64` is not among them. */
const hasSimpleMemory = (type: DataType) => type.id !== "datetime64";

const transform: FunctionDefinition = {
	name: "transform",
	constantArguments: [1, 2],
	returnType(args) {
		const type = resultType(args);
		const [from, to] = [args[1]!, args[2]!].map(({ constant }) => constant?.get(0) as Value[] | undefined);
		if (from && to) checkLists(from, to);
		return type;
	},
	execute(args, type, rows, context) {
		const [value, , , other] = args;
		const lookup = lookupOf(args, type, context);
		if (!hasSimpleMemory(value!.type) || !(isText(value!.type) || value!.column.full() instanceof ColumnVector)) {
			throw illegalColumn(columnTypeName(value!.type), "first argument of function transform");
		}
		if (!hasSimpleMemory(type) || !(isText(type) || type.createColumn() instanceof ColumnVector)) {
			throw illegalColumn(columnTypeName(value!.type), "elements of array of second argument of function transform");
		}
		const column = value!.column.full();
		const defaults = defaultColumn(type, column, other, value!.type);
		const entries = lookup.findAll(column, rows);
		if (!defaults.isConst) return takeDefaults(lookup.results.gather(entries), entries, defaults, rows);
		// The default comes after the last entry.
		const { size } = lookup.results;
		for (let row = 0; row < rows; row++) if (entries[row]! < 0) entries[row] = size;
		return concatColumns([lookup.results, dataOf(defaults)]).gather(entries);
	},
};

/** `CASE x WHEN a THEN b … ELSE z END` */
const caseWithExpression: FunctionDefinition = {
	name: "case_with_expression",
	ownConstants: true,
	returnType(args) {
		if (args.length === 0) {
			throw new DbError("TOO_FEW_ARGUMENTS_FOR_FUNCTION", "Function case_with_expression expects at least 1 arguments");
		}
		const results = args.slice(0, -1).filter((_, i) => i >= 2 && i % 2 === 0);
		return getLeastSupertype([...results, args[args.length - 1]!].map(({ type }) => type));
	},
	execute(args, type, rows, context) {
		if (rows === 0) return type.createColumn();
		const middle = args.slice(1, -1);
		const lists = [0, 1].map((half) => {
			const values = middle.filter((_, i) => i % 2 === half);
			const list = callFunction("array_cast", values, rows, context);
			if (!values.every(({ column }) => column.isConst)) return list;
			return { ...list, column: new ColumnConst(dataOf(list.column).slice(0, 1), rows) };
		});
		return callFunction("transform", [args[0]!, lists[0]!, lists[1]!, args[args.length - 1]!], rows, context).column;
	},
};

register(transform, caseWithExpression, { ...caseWithExpression, name: "case_with_expr" });
