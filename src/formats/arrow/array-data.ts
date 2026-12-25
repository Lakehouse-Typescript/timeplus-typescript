import { type Column, ColumnFixedString, ColumnString, ColumnVector, ColumnWide, type VectorKind } from "../../columns/index.ts";
import { unpackBytes } from "../parquet/bits.ts";
import { type ArrowError, invalid } from "./errors.ts";
import { type ArrowArray, type ArrowType, describeArrow } from "./types.ts";

/** An array as Arrow lays it out in memory and in files. */
export interface ArrayData {
	readonly type: ArrowType;
	readonly length: number;
	/** -1 if nobody has counted. */
	nullCount: number;
	/** What {@link layoutOf} says of them; those that are not needed can be undefined. */
	buffers: (Uint8Array | undefined)[];
	readonly children: readonly ArrayData[];
	dictionary?: DictionaryParts;
}

/** The values of a dictionary, to which a stream can add more. Those for which something was added are another object. */
export interface DictionaryParts {
	readonly parts: readonly ArrayData[];
}

/** What a buffer holds: one bit for each row, the ends of its values, its values, or bytes that the ends divide. */
export type BufferKind = "bits" | "nulls" | "offsets" | "long offsets" | "bytes" | { readonly width: number };

const widths: Partial<Record<ArrowType["id"], number>> = {
	int8: 1,
	uint8: 1,
	int16: 2,
	uint16: 2,
	halffloat: 2,
	int32: 4,
	uint32: 4,
	float: 4,
	date32: 4,
	time32: 4,
	month_interval: 4,
	int64: 8,
	uint64: 8,
	double: 8,
	date64: 8,
	time64: 8,
	timestamp: 8,
	duration: 8,
	day_time_interval: 8,
	month_day_nano_interval: 16,
	decimal: 16,
	decimal256: 32,
};

const layouts = new Map<ArrowType["id"], readonly BufferKind[]>([
	["null", []],
	["bool", ["nulls", "bits"]],
	["utf8", ["nulls", "offsets", "bytes"]],
	["binary", ["nulls", "offsets", "bytes"]],
	["large_utf8", ["nulls", "long offsets", "bytes"]],
	["large_binary", ["nulls", "long offsets", "bytes"]],
	["list", ["nulls", "offsets"]],
	["map", ["nulls", "offsets"]],
	["large_list", ["nulls", "long offsets"]],
	["fixed_size_list", ["nulls"]],
	["struct", ["nulls"]],
	// Behind these there are buffers with long texts, of which a batch tells the number.
	["binary_view", ["nulls", { width: 16 }]],
	["utf8_view", ["nulls", { width: 16 }]],
	["list_view", ["nulls", { width: 4 }, { width: 4 }]],
	["large_list_view", ["nulls", { width: 8 }, { width: 8 }]],
	["run_end_encoded", []],
	["sparse_union", ["nulls", { width: 1 }]],
	["dense_union", ["nulls", { width: 1 }, { width: 4 }]],
	...Object.entries(widths).map(([id, width]) => [id as ArrowType["id"], ["nulls", { width }]] as const),
]);

/** The buffers of an array without those of its children. Unions of today have no nulls of their own. */
export function layoutOf(type: ArrowType): readonly BufferKind[] {
	if (type.id === "dictionary") return layoutOf(type.index);
	if (type.id === "fixed_size_binary") return ["nulls", { width: type.width }];
	return layouts.get(type.id)!;
}

export const isUnion = ({ id }: ArrowType): boolean => id === "sparse_union" || id === "dense_union";

/** Marks the rows that are null, of which the bits are 0. */
function readNulls({ nullCount, buffers, length, type }: ArrayData): Uint8Array | undefined {
	const bits = buffers[0];
	if (nullCount === 0 || !bits || type.id === "null") return undefined;
	checkSize(type, 0, bits, Math.ceil(length / 8), length);
	const nulls = new Uint8Array(length);
	unpackBytes(bits, 0, 1, length, nulls, 0);
	let count = 0;
	for (let i = 0; i < length; i++) count += nulls[i]! ^= 1;
	return nullCount > 0 || count > 0 ? nulls : undefined;
}

function checkSize(type: ArrowType, buffer: number, bytes: Uint8Array, needed: number, length: number): void {
	if (bytes.length >= needed) return;
	throw invalid(
		`Buffer #${buffer} too small in array of type ${describeArrow(type)} and length ${length}: expected at least ${needed} byte(s), got ${bytes.length}`,
	);
}

/** A copy of numbers that starts where such numbers may start. */
function numbersOf({ type, length, buffers }: ArrayData, buffer: number, width: number, count = length): ArrayBuffer {
	const bytes = buffers[buffer] ?? new Uint8Array(0);
	checkSize(type, buffer, bytes, count * width, length);
	return bytes.slice(0, count * width).buffer as ArrayBuffer;
}

const wrongOffsets = ({ type }: ArrayData): ArrowError => invalid(`Offsets of an array of type ${describeArrow(type)} are out of order`);

/** Where rows start and end in their values, of which there are `size`. */
function offsetsOf(data: ArrayData, size: number): Uint32Array {
	const { length, buffers } = data;
	if (length === 0) return new Uint32Array(1);
	let offsets: Uint32Array;
	if (layoutOf(data.type)[1] === "long offsets") {
		const words = new Uint32Array(numbersOf(data, 1, 8, length + 1));
		offsets = new Uint32Array(length + 1);
		for (let i = 0; i <= length; i++) {
			if (words[2 * i + 1] !== 0) throw wrongOffsets(data);
			offsets[i] = words[2 * i]!;
		}
	} else {
		// Some writers leave out the only offset of arrays without rows.
		offsets = new Uint32Array(numbersOf(data, 1, 4, length + 1));
	}
	let isWrong = offsets[length]! > size;
	for (let i = 0; i < length; i++) if (offsets[i]! > offsets[i + 1]!) isWrong = true;
	if (isWrong || !buffers[1]) throw wrongOffsets(data);
	return offsets;
}

/** Texts; those of null rows are empty. */
function readTexts(data: ArrayData, nulls: Uint8Array | undefined): ColumnString {
	const { length } = data;
	const chars = data.buffers[2] ?? new Uint8Array(0);
	const offsets = offsetsOf(data, chars.length);
	let holdsMore = false;
	if (nulls) for (let i = 0; i < length; i++) if (nulls[i] === 1 && offsets[i] !== offsets[i + 1]) holdsMore = true;
	const first = offsets[0]!;
	const last = offsets[length]!;
	if (holdsMore) {
		const kept = new Uint8Array(last - first);
		const ends = new Uint32Array(length + 1);
		let at = 0;
		for (let i = 0; i < length; i++) {
			if (nulls![i] === 0) {
				kept.set(chars.subarray(offsets[i]!, offsets[i + 1]!), at);
				at += offsets[i + 1]! - offsets[i]!;
			}
			ends[i + 1] = at;
		}
		return new ColumnString(ends, kept.subarray(0, at));
	}
	if (first !== 0) for (let i = 0; i <= length; i++) offsets[i]! -= first;
	return new ColumnString(offsets, chars.slice(first, last));
}

/** The number that 16 bits stand for. */
export function floatOfHalf(half: number): number {
	const sign = half & 0x8000 ? -1 : 1;
	const exponent = (half >> 10) & 31;
	const fraction = half & 1023;
	if (exponent === 31) return fraction === 0 ? sign * Number.POSITIVE_INFINITY : Number.NaN;
	return exponent === 0 ? sign * fraction * 2 ** -24 : sign * (1024 + fraction) * 2 ** (exponent - 25);
}

/** Decimals in the column that their precision asks for, which has the lower bytes of the numbers. */
function readDecimals(data: ArrayData, nulls: Uint8Array | undefined, precision: number, width: number): Column {
	const { length } = data;
	const kind = precision <= 9 ? "i32" : precision <= 18 ? "i64" : precision <= 38 ? "i128" : "i256";
	const kept = kind === "i32" ? 1 : kind === "i64" ? 2 : kind === "i128" ? 4 : 8;
	const source = new Uint32Array(numbersOf(data, 1, width));
	const step = width >> 2;
	const words = kept === step ? source : new Uint32Array(length * kept);
	if (words !== source) {
		for (let i = 0; i < length; i++) for (let k = 0; k < kept; k++) words[i * kept + k] = source[i * step + k]!;
	}
	if (nulls) for (let i = 0; i < length; i++) if (nulls[i] === 1) words.fill(0, i * kept, (i + 1) * kept);
	if (kind === "i32") return new ColumnVector("i32", new Int32Array(words.buffer));
	if (kind === "i64") return new ColumnVector("i64", new BigInt64Array(words.buffer));
	return new ColumnWide(kind, new BigUint64Array(words.buffer));
}

/** Numbers of rows in a dictionary; negative ones become so large that no dictionary has them. */
function readIndexes(data: ArrayData, index: ArrowType): Uint32Array {
	const { length } = data;
	const width = widths[index.id]!;
	const bytes = numbersOf(data, 1, width);
	if (width === 4) return new Uint32Array(bytes);
	if (width < 4) return Uint32Array.from(width === 1 ? new Uint8Array(bytes) : new Uint16Array(bytes));
	const words = new Uint32Array(bytes);
	const indexes = new Uint32Array(length);
	for (let i = 0; i < length; i++) indexes[i] = words[2 * i + 1] === 0 ? words[2 * i]! : 0xffff_ffff;
	return indexes;
}

const vectors: Partial<Record<ArrowType["id"], readonly [kind: VectorKind, make: (bytes: ArrayBuffer) => ColumnVector["data"]]>> = {
	int8: ["i8", (bytes) => new Int8Array(bytes)],
	int16: ["i16", (bytes) => new Int16Array(bytes)],
	int32: ["i32", (bytes) => new Int32Array(bytes)],
	int64: ["i64", (bytes) => new BigInt64Array(bytes)],
	uint8: ["u8", (bytes) => new Uint8Array(bytes)],
	uint16: ["u16", (bytes) => new Uint16Array(bytes)],
	uint32: ["u32", (bytes) => new Uint32Array(bytes)],
	uint64: ["u64", (bytes) => new BigUint64Array(bytes)],
	halffloat: ["f32", (bytes) => Float32Array.from(new Uint16Array(bytes), floatOfHalf)],
	float: ["f32", (bytes) => new Float32Array(bytes)],
	double: ["f64", (bytes) => new Float64Array(bytes)],
	date32: ["i32", (bytes) => new Int32Array(bytes)],
	date64: ["i64", (bytes) => new BigInt64Array(bytes)],
	timestamp: ["i64", (bytes) => new BigInt64Array(bytes)],
	duration: ["i64", (bytes) => new BigInt64Array(bytes)],
};

const converted = new WeakMap<DictionaryParts, ArrowArray>();

/** Turns the buffers of an array into columns. Arrays of types that nobody can read have no values. */
export function toArray(data: ArrayData): ArrowArray {
	const { type, length } = data;
	const nulls = readNulls(data);
	switch (type.id) {
		case "bool": {
			const values = new Uint8Array(length);
			const bits = data.buffers[1] ?? new Uint8Array(0);
			checkSize(type, 1, bits, Math.ceil(length / 8), length);
			unpackBytes(bits, 0, 1, length, values, 0);
			return { type, length, nulls, values: new ColumnVector("u8", values) };
		}
		case "utf8":
		case "binary":
		case "large_utf8":
		case "large_binary":
			return { type, length, nulls, values: readTexts(data, nulls) };
		case "fixed_size_binary":
			return { type, length, nulls, values: new ColumnFixedString(type.width, new Uint8Array(numbersOf(data, 1, type.width))) };
		case "decimal":
		case "decimal256":
			return { type, length, nulls, values: readDecimals(data, nulls, type.precision, type.id === "decimal" ? 16 : 32) };
		case "list":
		case "map": {
			const [child] = data.children;
			const offsets = offsetsOf(data, child!.length);
			const values = toArray(child!);
			const first = offsets[0]!;
			const last = offsets[length]!;
			if (first === 0 && last === child!.length) return { type, length, nulls, offsets, children: [values] };
			if (first !== 0) for (let i = 0; i <= length; i++) offsets[i]! -= first;
			return { type, length, nulls, offsets, children: [sliceArray(values, first, last)] };
		}
		case "struct":
			for (const child of data.children) {
				if (child.length >= length) continue;
				throw invalid(`Struct child array #${data.children.indexOf(child)} has length smaller than expected for struct array`);
			}
			return {
				type,
				length,
				nulls,
				children: data.children.map((child) => (child.length === length ? toArray(child) : sliceArray(toArray(child), 0, length))),
			};
		case "dictionary": {
			// Batches share their dictionaries, so that these are converted once.
			let dictionary = converted.get(data.dictionary!);
			if (!dictionary) converted.set(data.dictionary!, (dictionary = joinArrays(data.dictionary!.parts.map(toArray))));
			return { type, length, nulls, indexes: readIndexes(data, type.index), dictionary };
		}
		default: {
			const vector = vectors[type.id];
			if (!vector) return { type, length, nulls };
			const [kind, make] = vector;
			return { type, length, nulls, values: new ColumnVector(kind, make(numbersOf(data, 1, widths[type.id]!))) };
		}
	}
}

/** Some of the rows of an array. */
export function sliceArray(array: ArrowArray, start: number, end: number): ArrowArray {
	const { type, nulls, values, offsets, children, indexes, dictionary } = array;
	const cut = { type, length: end - start, nulls: nulls?.subarray(start, end) };
	if (values) return { ...cut, values: values.slice(start, end) };
	if (indexes) return { ...cut, indexes: indexes.slice(start, end), dictionary: dictionary! };
	if (offsets) {
		const first = offsets[start]!;
		const kept = offsets.slice(start, end + 1);
		for (let i = 0; i < kept.length; i++) kept[i]! -= first;
		return { ...cut, offsets: kept, children: [sliceArray(children![0]!, first, offsets[end]!)] };
	}
	return children ? { ...cut, children: children.map((child) => sliceArray(child, start, end)) } : cut;
}

/** Puts arrays of one type behind one another. */
export function joinArrays(parts: readonly ArrowArray[]): ArrowArray {
	const [first] = parts;
	if (parts.length === 1) return first!;
	const { type } = first!;
	const length = parts.reduce((sum, part) => sum + part.length, 0);
	let nulls: Uint8Array | undefined;
	if (parts.some((part) => part.nulls)) {
		nulls = new Uint8Array(length);
		let at = 0;
		for (const part of parts) {
			if (part.nulls) nulls.set(part.nulls, at);
			at += part.length;
		}
	}
	if (first!.values) {
		const builder = first!.values.builder(length);
		for (const { values } of parts) builder.appendRange(values!, 0, values!.size);
		return { type, length, nulls, values: builder.finish() };
	}
	if (first!.offsets) {
		const offsets = new Uint32Array(length + 1);
		let at = 0;
		for (const part of parts) {
			const shift = offsets[at]!;
			for (let i = 1; i <= part.length; i++) offsets[at + i] = shift + part.offsets![i]!;
			at += part.length;
		}
		return { type, length, nulls, offsets, children: [joinArrays(parts.map(({ children }) => children![0]!))] };
	}
	return { type, length, nulls, children: (first!.children ?? []).map((_, i) => joinArrays(parts.map(({ children }) => children![i]!))) };
}
