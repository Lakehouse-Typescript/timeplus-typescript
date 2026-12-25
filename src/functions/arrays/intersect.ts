import {
	type Column,
	ColumnArray,
	ColumnConst,
	ColumnNullable,
	ColumnTuple,
	ColumnVector,
	ColumnWide,
	concatColumns,
} from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { intHash64Words } from "../../common/hash/index.ts";
import { castColumn } from "../../interpreter/cast.ts";
import { distinctTable } from "../../processors/hash-table/choose.ts";
import { betterHashOfWords4, betterHashOfWords8, bytesHash } from "../../processors/hash-table/hashes.ts";
import { NO_GROUP } from "../../processors/hash-table/key-table.ts";
import { numberWords, serializeKeys } from "../../processors/hash-table/packing.ts";
import {
	ArrayType,
	type DataType,
	isArray,
	isDateTime,
	isDateTime64,
	isInteger,
	isNullable,
	isTuple,
	NullableType,
	removeNullable,
	types,
} from "../../types/index.ts";
import { checkArguments } from "../arguments.ts";
import { callFunction, register } from "../core/define.ts";
import type { Argument, FunctionContext, FunctionDefinition } from "../function.ts";
import { isPlainNumber, isText } from "./equality.ts";
import { getMostSubtype } from "./most-subtype.ts";
import { type ArraySource, arraySource, fixedRows, textsOf } from "./support.ts";

/** `array_intersect` and `array_jaccard_index`. */

/** Hashes as the hash tables of Proton have them, which decide in which order elements come out. */
function elementHashes(column: Column, rows: Uint32Array, type: DataType): Int32Array {
	const picked = column.gather(rows);
	const hashes = new Int32Array(rows.length);
	if (
		picked instanceof ColumnVector &&
		(isPlainNumber(type) || type.id.startsWith("decimal")) &&
		type.id !== "enum8" &&
		type.id !== "enum16"
	) {
		const words = numberWords(picked);
		for (let i = 0; i < hashes.length; i++) hashes[i] = intHash64Words(words[2 * i]!, words[2 * i + 1]!);
	} else if (picked instanceof ColumnWide && (isInteger(type) || type.id.startsWith("decimal"))) {
		const { data, width } = fixedRows(picked)!;
		const words = data as Int32Array;
		if (type.id === "uint128") for (let i = 0; i < hashes.length; i++) hashes[i] = betterHashOfWords4(words, i * width);
		else if (type.id === "uint256") for (let i = 0; i < hashes.length; i++) hashes[i] = betterHashOfWords8(words, i * width);
		else for (let i = 0; i < hashes.length; i++) hashes[i] = signedHash(words, i * width, width);
	} else {
		const texts = textsOf(isText(type) ? picked : serializeKeys([picked], rows.length, [type]))!;
		for (let i = 0; i < hashes.length; i++) hashes[i] = bytesHash(texts.chars, texts.start(i), texts.end(i));
	}
	return hashes;
}

/** The highest word of 256 bits has no part in the hash. */
function signedHash(words: Int32Array, at: number, width: number): number {
	let low = 0;
	let high = 0;
	for (let k = at; k < at + Math.min(width, 6); k += 2) {
		low ^= words[k]!;
		high ^= words[k + 1]!;
	}
	return intHash64Words(low, high);
}

/** An open hash table that only tells in which order Proton finds the elements that it has put into one. It keeps its size when it is cleared. */
class OrderTable {
	#degree = 6;
	#cells = new Uint32Array(1 << 6);
	readonly #hashes: Int32Array;

	constructor(hashes: Int32Array) {
		this.#hashes = hashes;
	}

	/** Grows as if this many elements had been put into the table. */
	#fit(count: number): void {
		while (count > 1 << (this.#degree - 1)) this.#degree += this.#degree >= 23 ? 1 : 2;
	}

	/** Puts the first `count` elements into the empty table, and moves them where they lie in it then. */
	sort(elements: Uint32Array, count: number, isOrderNeeded: boolean): void {
		if (!isOrderNeeded) {
			this.#fit(count);
			return;
		}
		if (this.#cells.length < 1 << this.#degree) this.#cells = new Uint32Array(1 << this.#degree);
		else this.#cells.fill(0);
		for (let i = 0; i < count; i++) {
			this.#place(elements[i]! + 1);
			if (i + 1 > 1 << (this.#degree - 1)) this.#grow(i + 1);
		}
		let at = 0;
		for (const cell of this.#cells) if (cell !== 0) elements[at++] = cell - 1;
	}

	#place(cell: number): number {
		const cells = this.#cells;
		const mask = cells.length - 1;
		let place = this.#hashes[cell - 1]! & mask;
		while (cells[place] !== 0 && cells[place] !== cell) place = (place + 1) & mask;
		cells[place] = cell;
		return place;
	}

	#grow(count: number): void {
		const old = this.#cells.length;
		this.#fit(count);
		const cells = new Uint32Array(1 << this.#degree);
		cells.set(this.#cells);
		this.#cells = cells;
		// Elements move to the right where they have to; those that had wrapped around to the start follow at the end.
		for (let i = 0; i < old || cells[i] !== 0; i++) {
			const cell = cells[i]!;
			if (cell !== 0 && this.#place(cell) !== i) cells[i] = 0;
		}
	}
}

/** One of the arrays, with its elements in the type of the result. */
interface Side extends ArraySource {
	/** The elements without nulls. */
	readonly values: Column;
	readonly nulls: Uint8Array | undefined;
	/** Marks elements that count for nothing, because they are null or do not fit into the type of the result. */
	readonly skipped: Uint8Array | undefined;
}

function prepareSide(argument: Argument, common: DataType, resultType: ArrayType, context: FunctionContext): Side {
	const { nested } = argument.type as ArrayType;
	const wanted = removeNullable(resultType.nested);
	const isSimple = (isPlainNumber(wanted) && !/^(enum|interval|date32)/.test(wanted.id)) || isText(wanted);
	const target = isSimple
		? new ArrayType(isNullable(resultType.nested) || !isNullable(nested) ? resultType.nested : new NullableType(resultType.nested))
		: common;
	const before = arraySource(argument);
	if (target.equals(argument.type)) return withoutNulls(before, undefined);
	const after = arraySource({ column: castColumn(argument.column, argument.type, target, context), type: target });
	if (!isSimple || isNullable(nested)) return withoutNulls(after, undefined);
	if (isDateTime(nested) || isDateTime64(nested)) {
		// Proton gives the comparison after the cast the wrong types.
		const column = isDateTime(nested) ? "uint32" : "datetime64";
		const name = isDateTime(nested) ? "to_datetime" : "to_datetime64";
		throw new DbError("ILLEGAL_COLUMN", `Illegal column ${column} of first argument of function ${name}`);
	}
	return withoutNulls(after, isInteger(nested) ? overflows(after, before, context) : undefined);
}

/** Marks the elements that have another value than before the cast. */
function overflows(after: ArraySource, before: ArraySource, context: FunctionContext): Uint8Array {
	const size = before.data.size;
	const args = [after, before].map(({ data, type }) => ({ column: data, type, name: "" }));
	return (callFunction("not_equals", args, size, context).column.full() as ColumnVector).data as Uint8Array;
}

function withoutNulls(source: ArraySource, skipped: Uint8Array | undefined): Side {
	const { data } = source;
	if (!(data instanceof ColumnNullable)) return { ...source, values: data, nulls: undefined, skipped };
	return { ...source, values: data.nested, nulls: data.nulls, skipped: data.nulls };
}

const arrayIntersect: FunctionDefinition = {
	name: "array_intersect",
	returnType(args) {
		if (args.length === 0) {
			throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", "Function array_intersect requires at least one argument.");
		}
		const elements = args.map(({ type }, i) => {
			if (isArray(type)) return type.nested;
			throw new DbError(
				"ILLEGAL_TYPE_OF_ARGUMENT",
				`Argument ${i} for function array_intersect must be an array but it has type ${type.name}.`,
			);
		});
		const known = elements.filter((type) => type.id !== "nothing");
		const common = known.length > 0 ? getMostSubtype(known, { needsResult: true }) : types.nothing;
		return new ArrayType(known.length < elements.length ? types.nothing : common);
	},
	execute(args, resultType, rows, context) {
		const { nested } = resultType as ArrayType;
		if (nested.id === "nothing") return new ColumnConst(resultType.defaults(1), rows);
		if (removeNullable(nested).id === "nothing") {
			throw new DbError("ILLEGAL_COLUMN", "nullable(nothing) cannot be inside Nullable column.");
		}
		const common = getMostSubtype(
			args.map(({ type }) => type),
			{ needsResult: true, keepsNulls: true },
		);
		const sides = args.map((argument) => prepareSide(argument, common, resultType as ArrayType, context));
		const { offsets, taken, values } = intersect(sides, rows, removeNullable(nested));
		const isNullPossible = sides.every((side) => side.nulls !== undefined);
		if (!isNullPossible) return new ColumnArray(offsets, dropNullable(values.gather(taken), nested));
		const nulls = new Uint8Array(taken.length);
		for (let i = 0; i < taken.length; i++) {
			if (taken[i] !== NO_GROUP) continue;
			nulls[i] = 1;
			taken[i] = 0;
		}
		const picked = values.size > 0 ? values.gather(taken) : removeNullable(nested).defaults(taken.length);
		return new ColumnArray(offsets, dropNullable(new ColumnNullable(picked, nulls), nested));
	},
};

/** Takes nullable parts out of a column where its type has none. There is no null in them. */
function dropNullable(column: Column, type: DataType): Column {
	if (column instanceof ColumnNullable) {
		if (!isNullable(type)) return dropNullable(column.nested, type);
		return new ColumnNullable(dropNullable(column.nested, type.nested), column.nulls);
	}
	if (column instanceof ColumnArray && isArray(type)) return new ColumnArray(column.offsets, dropNullable(column.data, type.nested));
	if (column instanceof ColumnTuple && isTuple(type)) {
		return new ColumnTuple(
			column.elements.map((element, i) => dropNullable(element, type.elements[i]!)),
			column.size,
		);
	}
	return column;
}

/** For each row the places of the elements that all sides have, {@link NO_GROUP} for null. */
function intersect(sides: readonly Side[], rows: number, type: DataType): { offsets: Uint32Array; taken: Uint32Array; values: Column } {
	const values = concatColumns(sides.map((side) => side.values));
	const skipped = new Uint8Array(values.size);
	const bases: number[] = [];
	let base = 0;
	for (const side of sides) {
		if (side.skipped) skipped.set(side.skipped, base);
		bases.push(base);
		base += side.values.size;
	}
	const groups = new Uint32Array(values.size);
	const table = distinctTable([values], [type]);
	table.insert([values], values.size, groups, skipped);
	const firsts = table.fresh.slice(0, table.added);
	const order = new OrderTable(elementHashes(values, firsts, type));

	const lastSeen = new Uint32Array(table.size);
	const counts = new Uint32Array(table.size);
	const found = new Uint32Array(table.size);
	const offsets = new Uint32Array(rows + 1);
	const taken: number[] = [];
	for (let row = 0; row < rows; row++) {
		let distinct = 0;
		let common = 0;
		let haveNull = true;
		for (let k = 0; k < sides.length; k++) {
			const { nulls } = sides[k]!;
			const start = sides[k]!.start(row);
			const end = sides[k]!.end(row);
			let hasNull = false;
			for (let i = start; i < end; i++) {
				const group = groups[bases[k]! + i]!;
				if (group === NO_GROUP) {
					if (nulls && nulls[i] !== 0) hasNull = true;
					continue;
				}
				if (lastSeen[group] !== row + 1) {
					lastSeen[group] = row + 1;
					counts[group] = 0;
					found[distinct++] = group;
				}
				if (counts[group] !== k) continue;
				counts[group] = k + 1;
				if (k + 1 === sides.length) common++;
			}
			haveNull &&= hasNull;
		}
		if (haveNull) taken.push(NO_GROUP);
		order.sort(found, distinct, common > 1);
		if (common > 0) for (let i = 0; i < distinct; i++) if (counts[found[i]!] === sides.length) taken.push(firsts[found[i]!]!);
		offsets[row + 1] = taken.length;
	}
	return { offsets, taken: Uint32Array.from(taken), values };
}

const arrayJaccardIndex: FunctionDefinition = {
	name: "array_jaccard_index",
	arity: 2,
	returnType(args) {
		checkArguments("array_jaccard_index", args, [
			{ name: "array_1", expected: "Array", accepts: isArray },
			{ name: "array_2", expected: "Array", accepts: isArray },
		]);
		return types.float64;
	},
	execute(args, _type, rows, context) {
		const type = arrayIntersect.returnType(args, context) as ArrayType;
		const [left, right] = args.map(arraySource) as [ArraySource, ArraySource];
		const result = new Float64Array(rows);
		const common = type.nested.id === "nothing" ? undefined : (arrayIntersect.execute(args, type, rows, context) as ColumnArray).offsets;
		for (let row = 0; row < rows; row++) {
			const total = left.end(row) - left.start(row) + right.end(row) - right.start(row);
			if (common) {
				const both = common[row + 1]! - common[row]!;
				result[row] = both / (total - both);
			} else if (total === 0) {
				throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "array aggregate functions cannot be performed on two empty arrays");
			}
		}
		return new ColumnVector("f64", result);
	},
};

register(arrayIntersect, arrayJaccardIndex);
