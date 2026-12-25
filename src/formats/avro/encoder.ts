import type {
	Column,
	ColumnArray,
	ColumnFixedString,
	ColumnLowCardinality,
	ColumnMap,
	ColumnNullable,
	ColumnString,
	ColumnTuple,
	ColumnVector,
	ColumnWide,
} from "../../columns/index.ts";
import { ByteWriter } from "../../common/bytes.ts";
import { writeUuidText } from "../../serialization/quoted.ts";
import type { EnumType, TypeId } from "../../types/index.ts";

/** Writes values as Avro does. */
export class AvroEncoder extends ByteWriter {
	/** An integer of 32 bits. */
	int(value: number): void {
		let rest = ((value << 1) ^ (value >> 31)) >>> 0;
		this.reserve(5);
		const { bytes } = this;
		let at = this.length;
		while (rest > 127) {
			bytes[at++] = (rest & 127) | 128;
			rest >>>= 7;
		}
		bytes[at++] = rest;
		this.length = at;
	}

	/** An integer of 64 bits, given as two words. */
	long(low: number, high: number): void {
		const sign = high >> 31;
		if (high === sign && low >> 31 === sign) {
			this.int(low);
			return;
		}
		let rest = (low << 1) ^ sign;
		let more = ((high << 1) | (low >>> 31)) ^ sign;
		this.reserve(10);
		const { bytes } = this;
		let at = this.length;
		while (more !== 0 || rest >>> 7 !== 0) {
			bytes[at++] = (rest & 127) | 128;
			rest = (rest >>> 7) | (more << 25);
			more >>>= 7;
		}
		bytes[at++] = rest;
		this.length = at;
	}

	/** Bytes behind their number. */
	sized(bytes: Uint8Array, start: number, end: number): void {
		this.int(end - start);
		this.copyFrom(bytes, start, end);
	}

	copyFrom(bytes: Uint8Array, start: number, end: number): void {
		const size = end - start;
		this.reserve(size);
		const target = this.bytes;
		const at = this.length;
		if (size > 32) target.set(bytes.subarray(start, end), at);
		else for (let i = 0; i < size; i++) target[at + i] = bytes[start + i]!;
		this.length = at + size;
	}
}

/** Writes the value of one row. */
export type ValueWriter = (column: Column, row: number) => void;

/** The memory of a column, which is asked for once for each column. */
function memory(): (column: Column) => Uint8Array {
	let known: Column | undefined;
	let bytes: Uint8Array = new Uint8Array(0);
	return (column) => {
		if (column !== known) {
			const { data } = column as ColumnVector | ColumnWide;
			bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
			known = column;
		}
		return bytes;
	};
}

const ints = (out: AvroEncoder): ValueWriter => {
	return (column, row) => out.int((column as ColumnVector).data[row] as number);
};

const longs = (out: AvroEncoder): ValueWriter => {
	return (column, row) => {
		const { words } = column as ColumnVector;
		out.long(words[row * 2]!, words[row * 2 + 1]!);
	};
};

/** Numbers of a fixed size as they are in memory. */
const fixedNumbers = (size: number): ((out: AvroEncoder) => ValueWriter) => {
	return (out) => {
		const bytesOf = memory();
		return (column, row) => out.copyFrom(bytesOf(column), row * size, (row + 1) * size);
	};
};

/** Numbers behind their size, the highest byte first. */
const decimals = (size: number): ((out: AvroEncoder) => ValueWriter) => {
	return (out) => {
		const bytesOf = memory();
		return (column, row) => {
			const bytes = bytesOf(column);
			out.int(size);
			out.reserve(size);
			const { bytes: target, length: at } = out;
			const last = (row + 1) * size - 1;
			for (let i = 0; i < size; i++) target[at + i] = bytes[last - i]!;
			out.length = at + size;
		};
	};
};

const fixedTexts = (out: AvroEncoder): ValueWriter => {
	return (column, row) => {
		const { chars, width } = column as ColumnFixedString;
		out.copyFrom(chars, row * width, (row + 1) * width);
	};
};

/** Writers of types that have only one way to be written. */
const simple: Readonly<Partial<Record<TypeId, (out: AvroEncoder) => ValueWriter>>> = {
	bool: (out) => (column, row) => out.u8((column as ColumnVector).data[row] as number),
	uint8: ints,
	uint16: ints,
	uint32: ints,
	int8: ints,
	int16: ints,
	int32: ints,
	date: ints,
	date32: ints,
	datetime: ints,
	ipv4: ints,
	uint64: longs,
	int64: longs,
	float32: (out) => (column, row) => out.f32((column as ColumnVector).data[row] as number),
	float64: (out) => (column, row) => out.f64((column as ColumnVector).data[row] as number),
	uint128: fixedNumbers(16),
	int128: fixedNumbers(16),
	uint256: fixedNumbers(32),
	int256: fixedNumbers(32),
	decimal32: decimals(4),
	decimal64: decimals(8),
	decimal128: decimals(16),
	decimal256: decimals(32),
	nothing: () => () => {},
	string: (out) => (column, row) => {
		const { chars, offsets } = column as ColumnString;
		out.sized(chars, offsets[row]!, offsets[row + 1]!);
	},
	fixed_string: fixedTexts,
	ipv6: fixedTexts,
	uuid: (out) => {
		const bytesOf = memory();
		return (column, row) => {
			out.int(36);
			writeUuidText(out, bytesOf(column), row * 16);
		};
	},
};

/** Writes the values of a type that has no other types in it, if there is only one way to do that. */
export const simpleWriter = (type: TypeId, out: AvroEncoder): ValueWriter | undefined => simple[type]?.(out);

export const longWriter = longs;
/** For times with parts of seconds that no logical type fits. */
export const shortDecimalWriter: (out: AvroEncoder) => ValueWriter = decimals(8);

/** Writes the place that a name has in an enum. */
export function enumWriter({ values }: EnumType, out: AvroEncoder): ValueWriter {
	const places = new Map(values.map(([, value], i) => [value, i]));
	return (column, row) => out.int(places.get((column as ColumnVector).data[row] as number)!);
}

/** Writes `count` things and what ends them. */
function writeItems(out: AvroEncoder, count: number): void {
	if (count > 0) out.int(count);
}

export function arrayWriter(items: ValueWriter, out: AvroEncoder): ValueWriter {
	return (column, row) => {
		const { offsets, data } = column as ColumnArray;
		const end = offsets[row + 1]!;
		let i = offsets[row]!;
		writeItems(out, end - i);
		for (; i < end; i++) items(data, i);
		out.u8(0);
	};
}

export function mapWriter(keys: ValueWriter, values: ValueWriter, out: AvroEncoder): ValueWriter {
	return (column, row) => {
		const map = column as ColumnMap;
		const { offsets, keys: keyColumn, values: valueColumn } = map;
		const end = offsets[row + 1]!;
		let i = offsets[row]!;
		writeItems(out, end - i);
		for (; i < end; i++) {
			keys(keyColumn, i);
			values(valueColumn, i);
		}
		out.u8(0);
	};
}

export function tupleWriter(elements: readonly ValueWriter[]): ValueWriter {
	return (column, row) => {
		const { elements: columns } = column as ColumnTuple;
		for (let i = 0; i < elements.length; i++) elements[i]!(columns[i]!, row);
	};
}

/** `nullAt` is the place of the null in the union. */
export function nullableWriter(nested: ValueWriter, nullAt: 0 | 1, out: AvroEncoder): ValueWriter {
	return (column, row) => {
		const { nulls, nested: values } = column as ColumnNullable;
		const isNull = nulls[row] !== 0;
		out.int(isNull ? nullAt : 1 - nullAt);
		if (!isNull) nested(values, row);
	};
}

export function lowCardinalityWriter(nested: ValueWriter): ValueWriter {
	return (column, row) => {
		const { dictionary, indexes } = column as ColumnLowCardinality;
		nested(dictionary, indexes[row]!);
	};
}
