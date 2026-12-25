import { type Column, ColumnArray, ColumnConst, ColumnNullable, ColumnTuple, ColumnVector, concatColumns } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { castColumn } from "../../interpreter/cast.ts";
import {
	ArrayType,
	type DataType,
	getLeastSupertype,
	isArray,
	isInteger,
	isNullable,
	removeNullable,
	TupleType,
} from "../../types/index.ts";
import { register } from "../core/define.ts";
import type { Argument, FunctionDefinition } from "../function.ts";
import { arraySource, arraysOf, fixedRows, integerReader, needArray, sameOffsets, takeRanges } from "./support.ts";
import { type MappedFunction, mappedFunction } from "./mapped.ts";

/** Functions that put arrays together, cut them, or change the order of elements. */

const isNull = (type: DataType): boolean => isNullable(type) && type.onlyNull;

function wrongType(message: string): never {
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
}

function checkCount(name: string, count: number): void {
	if (count === 2 || count === 3) return;
	throw new DbError(
		"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
		`Number of arguments for function ${name} doesn't match: passed ${count}, should be 2 or 3`,
	);
}

/** Columns put one after another, and for each where its first row went and how far to go from row to row. */
function pool(columns: readonly Column[]): { data: Column; starts: number[]; steps: number[] } {
	const starts: number[] = [];
	let total = 0;
	const plain = columns.map((column) => (column instanceof ColumnConst ? column.data : column));
	for (const column of plain) {
		starts.push(total);
		total += column.size;
	}
	return { data: concatColumns(plain), starts, steps: columns.map((column) => (column.isConst ? 0 : 1)) };
}

const arrayConcat: FunctionDefinition = {
	name: "array_concat",
	returnType(args) {
		if (args.length === 0) {
			throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", "Function array_concat requires at least one argument.");
		}
		const wrong = args.findIndex(({ type }) => !isArray(type));
		if (wrong >= 0) wrongType(`Argument ${wrong} for function array_concat must be an array but it has type ${args[wrong]!.type.name}.`);
		return getLeastSupertype(args.map(({ type }) => type));
	},
	execute(args, resultType, rows, context) {
		const sources = args.map(({ column, type }) =>
			arraySource({ column: castColumn(column, type, resultType, context), type: resultType }),
		);
		if (sources.length === 1) return args[0]!.column;
		const { data, starts } = pool(sources.map((source) => source.data));
		const offsets = new Uint32Array(rows + 1);
		for (let row = 0; row < rows; row++) {
			let length = 0;
			for (const source of sources) length += source.end(row) - source.start(row);
			offsets[row + 1] = offsets[row]! + length;
		}
		const taken = new Uint32Array(offsets[rows]!);
		let at = 0;
		for (let row = 0; row < rows; row++) {
			for (let k = 0; k < sources.length; k++) {
				const base = starts[k]!;
				const end = base + sources[k]!.end(row);
				for (let i = base + sources[k]!.start(row); i < end; i++) taken[at++] = i;
			}
		}
		return new ColumnArray(offsets, data.gather(taken));
	},
};

/** `array_push_back` and `array_push_front` */
function pushFunction(name: string, isFront: boolean): FunctionDefinition {
	return {
		name,
		arity: 2,
		ownNulls: true,
		returnType(args) {
			const [list, value] = args;
			if (isNull(list!.type)) return list!.type;
			return new ArrayType(getLeastSupertype([needArray({ name }, list!.type).nested, value!.type]));
		},
		execute([list, value], resultType, rows, context) {
			if (!isArray(resultType)) return resultType.defaults(rows);
			const source = arraySource({ column: castColumn(list!.column, list!.type, resultType, context), type: resultType });
			const added = castColumn(value!.column, value!.type, resultType.nested, context);
			const { data, starts, steps } = pool([source.data, added]);
			const offsets = new Uint32Array(rows + 1);
			for (let row = 0; row < rows; row++) offsets[row + 1] = offsets[row]! + source.end(row) - source.start(row) + 1;
			const taken = new Uint32Array(offsets[rows]!);
			let at = 0;
			for (let row = 0; row < rows; row++) {
				const extra = starts[1]! + row * steps[1]!;
				if (isFront) taken[at++] = extra;
				for (let i = source.start(row); i < source.end(row); i++) taken[at++] = i;
				if (!isFront) taken[at++] = extra;
			}
			return new ColumnArray(offsets, data.gather(taken));
		},
	};
}

/** Cuts a range out of each array. `cut` gets the length and puts the range into `range`. */
function cutArrays(list: Argument, rows: number, cut: (row: number, length: number, range: Range) => void): Column {
	const source = arraySource(list);
	const starts = new Uint32Array(rows);
	const offsets = new Uint32Array(rows + 1);
	const range: Range = { start: 0, length: 0 };
	for (let row = 0; row < rows; row++) {
		const start = source.start(row);
		range.start = 0;
		range.length = 0;
		cut(row, source.end(row) - start, range);
		starts[row] = start + range.start;
		offsets[row + 1] = offsets[row]! + range.length;
	}
	return takeRanges(source.data, starts, offsets);
}

interface Range {
	start: number;
	length: number;
}

/** `array_pop_back` and `array_pop_front` */
function popFunction(name: string, isFront: boolean): FunctionDefinition {
	return {
		name,
		arity: 1,
		ownNulls: true,
		returnType: ([list]) => (isNull(list!.type) ? list!.type : needArray({ name }, list!.type)),
		execute([list], resultType, rows) {
			if (!isArray(resultType)) return resultType.defaults(rows);
			return cutArrays(list!, rows, (_row, length, range) => {
				if (length === 0) return;
				range.start = isFront ? 1 : 0;
				range.length = length - 1;
			});
		},
	};
}

/** Reads numbers that can be null. */
function nullableReader({ column, type }: Argument): (row: number) => number | null {
	if (isNull(type)) return () => null;
	if (column instanceof ColumnConst) {
		const value = column.isNullAt() ? null : integerReader(column.data)(0);
		return () => value;
	}
	const read = integerReader(column);
	return column instanceof ColumnNullable ? (row) => (column.nulls[row] !== 0 ? null : read(row)) : read;
}

/** The part of an array of `size` elements that begins at `offset`, counted from 1 or back from the end, and goes on for `length`. */
function slice(size: number, offset: number, length: number | null, range: Range): void {
	if (offset === 0) return;
	const fromEnd = offset < 0;
	let count = length ?? size;
	if (count < 0) count += fromEnd ? -offset : size - (offset - 1);
	if (count <= 0) return;
	if (!fromEnd) {
		if (offset > size) return;
		range.start = offset - 1;
		range.length = Math.min(count, size - offset + 1);
	} else if (-offset <= size) {
		range.start = size + offset;
		range.length = Math.min(count, -offset);
	} else if (length === null) range.length = size;
	else range.length = Math.max(Math.min(size, count + size + offset), 0);
}

const arraySlice: FunctionDefinition = {
	name: "array_slice",
	ownNulls: true,
	returnType(args) {
		checkCount("array_slice", args.length);
		const [list, ...numbers] = args;
		if (isNull(list!.type)) return list!.type;
		needArray(arraySlice, list!.type);
		for (const [i, { type }] of numbers.entries()) {
			if (!isWhole(removeNullable(type)) && !isNull(type)) {
				wrongType(`Argument ${i + 1} for function array_slice must be integer but it has type ${type.name}.`);
			}
		}
		return list!.type;
	},
	execute(args, resultType, rows) {
		if (!isArray(resultType)) return resultType.defaults(rows);
		const [list, offset, length] = args;
		const isConstant = ({ column }: Argument) => column.isConst;
		const hasRows = !args.every(isConstant);
		// A null that is the same for all rows is no length at all, which matters if the slice begins before the array.
		const isMissing = (number: Argument) => isNull(number.type) || (hasRows && isConstant(number) && number.column.isNullAt(0));
		for (const [number, method] of [[offset!, "getUInt"] as const, ...(length ? [[length, "getInt"] as const] : [])]) {
			// Proton does not read them if the array itself is not constant.
			if (!hasRows || !isConstant(number) || !isNullable(number.type) || isMissing(number)) continue;
			throw new DbError("NOT_IMPLEMENTED", `Method ${method} is not supported for ${number.type.name}`);
		}
		const hasLength = length !== undefined && !isMissing(length);
		const offsetAt = nullableReader(offset!);
		const lengthAt = hasLength ? nullableReader(length) : () => null;
		return cutArrays(list!, rows, (row, size, range) => slice(size, offsetAt(row) ?? 1, hasLength ? (lengthAt(row) ?? size) : null, range));
	},
};

const isWhole = (type: DataType): boolean => isInteger(type) || type.id === "bool";

const longestArray = 1 << 30;

const arrayResize: FunctionDefinition = {
	name: "array_resize",
	ownNulls: true,
	returnType(args) {
		checkCount("array_resize", args.length);
		const [list, size, value] = args;
		if (isNull(list!.type)) return list!.type;
		const { nested } = needArray(arrayResize, list!.type);
		if (nested.id === "nothing") wrongType(`Function array_resize cannot resize ${list!.type.name}`);
		if (!isWhole(removeNullable(size!.type)) && !isNull(size!.type)) {
			wrongType(`Argument 1 for function array_resize must be integer but it has type ${size!.type.name}.`);
		}
		return value ? new ArrayType(getLeastSupertype([nested, value.type])) : list!.type;
	},
	execute(args, resultType, rows, context) {
		if (!isArray(resultType)) return resultType.defaults(rows);
		const [list, size, value] = args as [Argument, Argument, Argument?];
		const source = arraySource({ column: castColumn(list.column, list.type, resultType, context), type: resultType });
		const { nested } = resultType;
		const added = value ? castColumn(value.column, value.type, nested, context) : new ColumnConst(nested.defaults(1), rows);
		const { data, starts, steps } = pool([source.data, added]);
		const sizeAt = sizeReader(
			size,
			args.every(({ column }) => column.isConst),
		);
		const offsets = new Uint32Array(rows + 1);
		for (let row = 0; row < rows; row++) {
			const length = Math.abs(sizeAt(row) ?? source.end(row) - source.start(row));
			if (length > longestArray) {
				throw new DbError("TOO_LARGE_ARRAY_SIZE", `Too large array size: ${length}, maximum: ${longestArray}`);
			}
			offsets[row + 1] = offsets[row]! + length;
		}
		const taken = new Uint32Array(offsets[rows]!);
		for (let row = 0; row < rows; row++) {
			const start = source.start(row);
			const end = source.end(row);
			const extra = starts[1]! + row * steps[1]!;
			const from = offsets[row]!;
			const to = offsets[row + 1]!;
			// Negative sizes keep the end of the array.
			let at = (sizeAt(row) ?? 0) < 0 ? end - (to - from) : start;
			for (let i = from; i < to; i++, at++) taken[i] = at >= start && at < end ? at : extra;
		}
		return new ColumnArray(offsets, data.gather(taken));
	},
};

const noInteger = (type: DataType): DbError => new DbError("NOT_IMPLEMENTED", `Method getInt is not supported for ${type.name}`);

/** Proton takes nulls of sizes the wrong way round: null is the size that is stored under it, and with a size the array stays as it is. */
function sizeReader({ column, type }: Argument, areAllConstant: boolean): (row: number) => number | undefined {
	if (isNullable(type)) {
		if (type.onlyNull) throw noInteger(type.nested);
		if (column instanceof ColumnConst) {
			if (!areAllConstant) throw noInteger(type);
			return sizeReader({ name: "", type, column: column.data }, true);
		}
		const read = integerReader(column);
		return (row) => (column.isNullAt(row) ? read(row) : undefined);
	}
	return integerReader(column);
}

const arrayReverse: FunctionDefinition = {
	name: "array_reverse",
	arity: 1,
	returnType([list]) {
		if (isArray(list!.type)) return list!.type;
		return wrongType("Argument for function array_reverse must be array.");
	},
	execute([list]) {
		const { offsets, data } = arraysOf(list!.column);
		const taken = new Uint32Array(data.size);
		for (let row = 0; row + 1 < offsets.length; row++) {
			let from = offsets[row + 1]!;
			for (let i = offsets[row]!; i < offsets[row + 1]!; i++) taken[i] = --from;
		}
		return new ColumnArray(offsets, data.gather(taken));
	},
};

/** Leaves out elements that are the same as the one before, by what the lambda gives for them. */
const arrayCompact: MappedFunction = {
	name: "array_compact",
	resultType: (_mapped, element) => new ArrayType(element),
	execute(array, mapped) {
		const { offsets, data } = array;
		const values = mapped.full();
		// Elements that are kept by their own value are compared bit by bit, so that nan equals nan but -0 is not 0.
		const fixed = values instanceof ColumnVector && values.kind === data.kind ? fixedRows(values) : undefined;
		const isRepeated = (i: number): boolean => {
			if (!fixed) return values.compare(i - 1, values, i, 1) === 0;
			for (let k = i * fixed.width; k < (i + 1) * fixed.width; k++) if (fixed.data[k] !== fixed.data[k - fixed.width]) return false;
			return true;
		};
		const kept = new Uint8Array(data.size);
		const ends = new Uint32Array(offsets.length);
		let count = 0;
		for (let row = 0; row + 1 < offsets.length; row++) {
			const start = offsets[row]!;
			for (let i = start; i < offsets[row + 1]!; i++) {
				if (i > start && isRepeated(i)) continue;
				kept[i] = 1;
				count++;
			}
			ends[row + 1] = count;
		}
		return new ColumnArray(ends, data.filter(kept, count));
	},
};

const arrayFlatten: FunctionDefinition = {
	name: "array_flatten",
	arity: 1,
	returnType(args) {
		if (args.length !== 1) {
			throw new DbError(
				"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
				`Number of arguments for function array_flatten doesn't match: passed ${args.length}, should be 1`,
			);
		}
		const { type } = args[0]!;
		if (!isArray(type)) return wrongType(`Illegal type ${type.name} of argument of function array_flatten, expected array`);
		let inner = type;
		while (isArray(inner.nested)) inner = inner.nested;
		return inner;
	},
	execute([list]) {
		let { offsets, data } = list!.column.full() as ColumnArray;
		while (data instanceof ColumnArray) {
			const inner = data.offsets;
			offsets = offsets.map((offset) => inner[offset]!);
			data = data.data;
		}
		return new ColumnArray(offsets, data);
	},
};

const arrayZip: FunctionDefinition = {
	name: "array_zip",
	returnType(args) {
		if (args.length === 0) {
			throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", "Function array_zip needs at least one argument; passed 0.");
		}
		const elements = args.map(({ type }, i) =>
			isArray(type)
				? type.nested
				: wrongType(`Argument ${i + 1} of function array_zip must be array. Found ${args[0]!.type.name} instead.`),
		);
		return new ArrayType(new TupleType(elements));
	},
	execute(args) {
		const arrays = args.map(({ column }) => arraysOf(column));
		const { offsets, data } = arrays[0]!;
		const wrong = arrays.findIndex((array) => !sameOffsets(array.offsets, offsets));
		if (wrong >= 0) {
			throw new DbError(
				"SIZES_OF_ARRAYS_DOESNT_MATCH",
				`The argument 1 and argument ${wrong + 1} of function array_zip have different array sizes`,
			);
		}
		return new ColumnArray(
			offsets,
			new ColumnTuple(
				arrays.map((array) => array.data),
				data.size,
			),
		);
	},
};

register(
	arrayConcat,
	pushFunction("array_push_back", false),
	pushFunction("array_push_front", true),
	popFunction("array_pop_back", false),
	popFunction("array_pop_front", true),
	arraySlice,
	arrayResize,
	arrayReverse,
	mappedFunction(arrayCompact),
	arrayFlatten,
	// Unlike other aliases, this one stays in the names of columns, though not in errors.
	{ ...arrayFlatten, name: "flatten", arity: undefined, anyCase: false },
	arrayZip,
);
