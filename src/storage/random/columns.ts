import {
	allocateVector,
	type Column,
	ColumnArray,
	ColumnFixedString,
	ColumnMap,
	ColumnNullable,
	ColumnString,
	ColumnTuple,
	ColumnVector,
	ColumnWide,
	type NumberArray,
	type VectorArray,
	type VectorKind,
	vectorWidth,
	type WideKind,
} from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { type DataType, type EnumType, isArray, isDateTime64, isMap, isNullable, isTuple } from "../../types/index.ts";
import type { Pcg64 } from "./pcg64.ts";

/** What random columns are made with. */
export interface RandomColumnOptions {
	readonly random: Pcg64;
	readonly maxStringLength: number;
	readonly maxArrayLength: number;
	/** Most bytes that a column may take. */
	readonly maxBytes: number;
	/** Name of what makes the rows, for errors. */
	readonly maker: string;
	/** Types that are not possible, though random streams know them. */
	readonly without?: ReadonlySet<string>;
}

/** Plain random bits are fine as values of these types. */
const plain = new Set(
	(
		"bool uint8 uint16 uint32 uint64 uint128 uint256 int8 int16 int32 int64 int128 int256 float32 float64 " +
		"decimal32 decimal64 decimal128 decimal256 date date32 datetime uuid ipv4"
	).split(" "),
);

class RandomColumns {
	readonly #options: RandomColumnOptions;
	readonly #random: Pcg64;

	constructor(options: RandomColumnOptions) {
		this.#options = options;
		this.#random = options.random;
	}

	#checkSize(bytes: number): void {
		const { maxBytes } = this.#options;
		if (bytes <= maxBytes) return;
		throw new DbError("MEMORY_LIMIT_EXCEEDED", `Memory limit exceeded: would use ${bytes} bytes, maximum: ${maxBytes}`);
	}

	/** Memory with random bits. Proton always takes whole numbers of 64 bits. */
	#bits(bytes: number): ArrayBuffer {
		this.#checkSize(bytes);
		const words = new Int32Array(2 * Math.ceil(bytes / 8));
		this.#random.fill(words);
		return words.buffer;
	}

	#numbers(kind: VectorKind | WideKind, rows: number): Column {
		const bits = this.#bits(rows * vectorWidth[kind]);
		if (kind === "u128" || kind === "i128" || kind === "u256" || kind === "i256") return new ColumnWide(kind, new BigUint64Array(bits));
		const { constructor } = allocateVector(kind, 0);
		return new ColumnVector(
			kind,
			new (constructor as new (memory: ArrayBuffer, start: number, length: number) => VectorArray)(bits, 0, rows),
		);
	}

	/** Texts of printable characters: 4 for each random number. */
	#strings(rows: number): Column {
		const { maxStringLength } = this.#options;
		const random = this.#random;
		const offsets = new Uint32Array(rows + 1);
		let chars = new Uint8Array(rows * Math.ceil(maxStringLength / 2) + maxStringLength + 4);
		let end = 0;
		for (let row = 0; row < rows; row++) {
			const start = end;
			end += random.below(maxStringLength + 1);
			offsets[row + 1] = end;
			if (end + 4 > chars.length) {
				this.#checkSize(end);
				const grown = new Uint8Array(Math.max(2 * chars.length, end + 4));
				grown.set(chars);
				chars = grown;
			}
			for (let at = start; at < end; at += 4) {
				random.next();
				const { low, high } = random;
				chars[at] = 32 + (((low & 65535) * 95) >>> 16);
				chars[at + 1] = 32 + (((low >>> 16) * 95) >>> 16);
				chars[at + 2] = 32 + (((high & 65535) * 95) >>> 16);
				chars[at + 3] = 32 + (((high >>> 16) * 95) >>> 16);
			}
		}
		return new ColumnString(offsets, chars);
	}

	#enums({ id, kind, values }: EnumType, rows: number): Column {
		const random = this.#random;
		const data = allocateVector(kind, rows) as NumberArray;
		const isSmall = id === "enum8";
		for (let row = 0; row < rows; row++) {
			random.next();
			// For large enums, too, Proton keeps only 8 bits of the place.
			const place = isSmall ? (random.low & 255) % values.length : ((random.low & 65535) % values.length) & 255;
			data[row] = values[place]![1];
		}
		return new ColumnVector(kind, data);
	}

	/** Times from 1970 to 2106. */
	#times(scale: number, rows: number): Column {
		const data = new BigInt64Array(this.#bits(8 * rows));
		const words = new Int32Array(data.buffer);
		const ticks = 10 ** scale;
		for (let at = 1; at < words.length; at += 2) words[at] = (words[at]! >>> 0) % ticks;
		return new ColumnVector("i64", data);
	}

	#offsets(rows: number): Uint32Array {
		const { maxArrayLength } = this.#options;
		const offsets = new Uint32Array(rows + 1);
		let end = 0;
		for (let row = 0; row < rows; row++) {
			end += this.#random.below(maxArrayLength + 1);
			offsets[row + 1] = end;
		}
		this.#checkSize(end);
		return offsets;
	}

	make(type: DataType, rows: number): Column {
		const { id } = type;
		if (this.#options.without?.has(id)) this.#refuse(type);
		if (plain.has(id)) {
			const { kind } = type.createColumn() as ColumnVector | ColumnWide;
			return this.#numbers(kind, rows);
		}
		if (id === "string") return this.#strings(rows);
		if (id === "fixed_string" || id === "ipv6") {
			const { width } = type.createColumn() as ColumnFixedString;
			return new ColumnFixedString(width, new Uint8Array(this.#bits(rows * width), 0, rows * width));
		}
		if (id === "enum8" || id === "enum16") return this.#enums(type as EnumType, rows);
		if (isDateTime64(type)) return this.#times(type.scale, rows);
		if (isArray(type)) {
			const offsets = this.#offsets(rows);
			return new ColumnArray(offsets, this.make(type.nested, offsets[rows]!));
		}
		if (isMap(type)) {
			const offsets = this.#offsets(rows);
			const keys = this.make(type.key, offsets[rows]!);
			return ColumnMap.from(offsets, keys, this.make(type.value, offsets[rows]!));
		}
		if (isTuple(type)) {
			return new ColumnTuple(
				type.elements.map((element) => this.make(element, rows)),
				rows,
			);
		}
		if (isNullable(type)) {
			const nested = this.make(type.nested, rows);
			const nulls = new Uint8Array(rows);
			for (let row = 0; row < rows; row++) {
				this.#random.next();
				nulls[row] = (this.#random.low & 15) === 0 ? 1 : 0;
			}
			return new ColumnNullable(nested, nulls);
		}
		return this.#refuse(type);
	}

	#refuse(type: DataType): never {
		throw new DbError("NOT_IMPLEMENTED", `The '${this.#options.maker}' is not implemented for type ${type.name}`);
	}
}

/** Makes a column of random values, which are always the same ones for the same state of the generator. */
export function randomColumn(type: DataType, rows: number, options: RandomColumnOptions): Column {
	return new RandomColumns(options).make(type, rows);
}
