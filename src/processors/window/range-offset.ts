import type { Column, ColumnVector, Value } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { convertValueOrThrow } from "../../interpreter/convert-value.ts";
import { type DataType, type FloatType, isDecimal, types } from "../../types/index.ts";
import { hasIntegerFields } from "./fields.ts";

/** The numbers of a column that rows are sorted by. Big integers are there only if a float cannot hold some of them. */
export type RangeKeys = ArrayLike<number> | ArrayLike<bigint>;

const EXACT = 2 ** 52;

/** Names of the classes that hold values in Proton, for messages. */
function columnClass(type: DataType): string {
	const { id } = type;
	if (id === "datetime64") return "DB::ColumnDecimal<DB::DateTime64>";
	if (isDecimal(type)) {
		const values = {
			decimal32: "int",
			decimal64: "long",
			decimal128: "wide::integer<128ul, int>",
			decimal256: "wide::integer<256ul, int>",
		};
		return `DB::ColumnDecimal<DB::Decimal<${values[type.id as keyof typeof values]}>>`;
	}
	const wide = /^(u?)int(128|256)$/.exec(id);
	if (wide) return `DB::ColumnVector<wide::integer<${wide[2]}ul, ${wide[1] ? "unsigned int" : "int"}>>`;
	if (id === "uuid") return "DB::ColumnVector<StrongTypedef<wide::integer<128ul, unsigned int>, DB::UUIDTag>>";
	if (id === "ipv4") return "DB::ColumnVector<DB::IPv4>";
	if (id === "ipv6") return "DB::ColumnVector<DB::IPv6>";
	const name = id.replace(/(^|_)(\w)/g, (_, _line, letter: string) => letter.toUpperCase());
	return `DB::Column${name}`;
}

/** A bound of a frame such as `RANGE 5 PRECEDING`. */
export class RangeOffset {
	readonly #offset: number | bigint;
	readonly #isPreceding: boolean;
	readonly #isFloat32: boolean;

	/** `type` is that of the column that rows are sorted by. */
	constructor(type: DataType, offset: Value, isPreceding: boolean) {
		const { kind } = type as FloatType;
		const isFloat = kind === "f32" || kind === "f64";
		if (!isFloat && !hasIntegerFields(type) && type.id !== "int128") {
			throw new DbError("NOT_IMPLEMENTED", `The RANGE OFFSET frame for '${columnClass(type)}' ORDER BY column is not implemented`);
		}
		const converted = convertValueOrThrow(offset, typeOf(offset), type) as number | bigint;
		if (converted < 0) throw new DbError("BAD_ARGUMENTS", `Window frame start offset must be nonnegative, ${converted} given`);
		this.#offset = converted <= EXACT ? Number(converted) : converted;
		this.#isPreceding = isPreceding;
		this.#isFloat32 = kind === "f32";
	}

	/** Less than 0 if `value` comes before `reference` with the offset added or taken away, 0 if it is that. */
	compare(value: number | bigint, reference: number | bigint): number {
		let bound: number | bigint;
		if (typeof reference === "number" && typeof this.#offset === "number") {
			bound = this.#isPreceding ? reference - this.#offset : reference + this.#offset;
			if (this.#isFloat32) bound = Math.fround(bound);
		} else {
			const [from, offset] = [BigInt(reference), BigInt(this.#offset)];
			bound = this.#isPreceding ? from - offset : from + offset;
		}
		return value < bound ? -1 : value <= bound ? 0 : 1;
	}
}

/** The type of a literal. */
function typeOf(value: Value): DataType {
	if (typeof value === "string") return types.string;
	if (typeof value === "number" && !Number.isInteger(value)) return types.float64;
	return (value as number | bigint) < 0 ? types.int64 : types.uint64;
}

/** Numbers of a column whose type {@link RangeOffset} takes. */
export function rangeKeys(column: Column): RangeKeys {
	if (column.kind === "i128") return Array.from({ length: column.size }, (_, row) => column.get(row) as bigint);
	const { data } = column as ColumnVector;
	if (!(data instanceof BigInt64Array || data instanceof BigUint64Array)) return data as ArrayLike<number>;
	const words = new Uint32Array(data.buffer, data.byteOffset, data.length * 2);
	const numbers = new Float64Array(data.length);
	const isSigned = data instanceof BigInt64Array;
	for (let row = 0; row < numbers.length; row++) {
		const high = isSigned ? words[2 * row + 1]! | 0 : words[2 * row + 1]!;
		const value = high * 4294967296 + words[2 * row]!;
		if (value > EXACT || value < -EXACT) return data;
		numbers[row] = value;
	}
	return numbers;
}
