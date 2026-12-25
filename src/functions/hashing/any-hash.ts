/** Hashes of any number of arguments of any types, such as `city_hash64`. */
import {
	type Column,
	type ColumnArray,
	ColumnConst,
	ColumnFixedString,
	ColumnMap,
	type ColumnNullable,
	type ColumnString,
	ColumnTuple,
	ColumnVector,
	type ColumnWide,
} from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import {
	cityHash64Into,
	farmFingerprint64Into,
	farmHash64Into,
	farmJoin,
	gccMurmurHashInto,
	give,
	type HashInto,
	hash128to64,
	high,
	INT_HASH32_SALT,
	INT_HASH64_SALT,
	intHash32Words,
	intHash64Column,
	intHash64Words,
	javaHashInto,
	md5,
	metroHash64Into,
	murmurHash2With32,
	murmurHash2With64Into,
	murmurHash3With32,
	murmurHash3With64Into,
	murmurHash3With128Into,
	sipHash64Into,
	sipHash128Into,
	wyHash64Into,
	xxHash32,
	xxHash64Into,
	xxh3Into,
} from "../../common/hash/index.ts";
import {
	type ArrayType,
	type DataType,
	FixedStringType,
	type MapType,
	type NullableType,
	type TupleType,
	types,
} from "../../types/index.ts";
import { register } from "../core/define.ts";
import type { FunctionDefinition } from "../function.ts";

/** Joins the hash at `at` of the first array with the one at `otherAt` of the second, and puts the result in place of the first. */
type JoinHashes = (hashes: Int32Array, at: number, others: Int32Array, otherAt: number) => void;

interface AnyHash {
	readonly name: string;
	/** Number of 32-bit words. */
	readonly width: 1 | 2 | 4;
	readonly signed?: boolean;
	readonly apply: HashInto;
	readonly join: JoinHashes;
	/** Numbers of up to 64 bits go through `int_hash64`. */
	readonly intHashForNumbers?: boolean;
	/** Overrides how a column of integers is hashed. */
	readonly integers?: (column: ColumnVector, out: Int32Array) => void;
	readonly anyCase?: false;
}

/** Hash of no arguments. */
const EMPTY = [0xfe22e41c | 0, 0xe28dbde7 | 0] as const;

const pairWords = new Int32Array(8);
const pairBytes = new Uint8Array(pairWords.buffer);

/** Joins two hashes by hashing the bytes of both. */
function joinByHash(apply: HashInto, width: 2 | 4): JoinHashes {
	return (hashes, at, others, otherAt) => {
		for (let i = 0; i < width; i++) {
			pairWords[i] = hashes[at + i]!;
			pairWords[width + i] = others[otherAt + i]!;
		}
		apply(pairBytes, 0, 8 * width, hashes, at);
	};
}

function joinWith(join: (ul: number, uh: number, vl: number, vh: number) => number): JoinHashes {
	return (hashes, at, others, otherAt) => {
		hashes[at] = join(hashes[at]!, hashes[at + 1]!, others[otherAt]!, others[otherAt + 1]!);
		hashes[at + 1] = high;
	};
}

const join128to64 = joinWith(hash128to64);

const joinInt32: JoinHashes = (hashes, at, others, otherAt) => {
	hashes[at] = intHash32Words(hashes[at]!, 0, ...INT_HASH32_SALT) ^ others[otherAt]!;
};

const joinInt64 = joinWith((ul, uh, vl, vh) => {
	const low = intHash64Words(ul ^ INT_HASH64_SALT[0], uh ^ INT_HASH64_SALT[1]);
	return give(low ^ vl, high ^ vh);
});

function cannotJoin(name: string): JoinHashes {
	return () => {
		throw new DbError("NOT_IMPLEMENTED", `${name} hash is not combineable for multiple arguments`);
	};
}

const into32 =
	(hash: (bytes: Uint8Array, start: number, end: number) => number): HashInto =>
	(bytes, start, end, out, at) => {
		out[at] = hash(bytes, start, end);
	};

const digest = new Uint8Array(16);
const digestView = new DataView(digest.buffer);

/** The first half of MD5 as a big-endian number. */
const halfMd5Into: HashInto = (bytes, start, end, out, at) => {
	md5.into(bytes, start, end, digest, 0);
	out[at] = digestView.getInt32(4);
	out[at + 1] = digestView.getInt32(0);
};

const javaHashUtf16Into: HashInto = (bytes, start, end, out, at) => {
	if (end - start >= 2 && bytes[start] === 0xff && bytes[start + 1] === 0xfe) start += 2;
	if ((end - start) % 2 !== 0) throw new DbError("BAD_ARGUMENTS", "Arguments for javaHashUTF16LE must be in the form of UTF-16");
	let hash = 0;
	for (let i = start; i < end; i += 2) hash = (Math.imul(31, hash) + (bytes[i]! | (bytes[i + 1]! << 8))) | 0;
	out[at] = hash;
};

const hiveHashInto: HashInto = (bytes, start, end, out, at) => {
	javaHashInto(bytes, start, end, out, at);
	out[at]! &= 0x7fffffff;
};

/** Hash codes of `Integer` and `Long`. */
function javaIntegers(column: ColumnVector, out: Int32Array): void {
	const { kind, data } = column;
	if (kind[0] === "u" && data.length > 0) throw new DbError("NOT_IMPLEMENTED", "Unsigned types are not supported");
	if (kind === "i64") for (let i = 0; i < out.length; i++) out[i] = column.words[2 * i]! ^ column.words[2 * i + 1]!;
	else out.set(data as Int32Array);
}

const hashes: readonly AnyHash[] = [
	{ name: "city_hash64", width: 2, apply: cityHash64Into, join: join128to64, intHashForNumbers: true },
	{ name: "farm_hash64", width: 2, apply: farmHash64Into, join: join128to64, intHashForNumbers: true },
	{ name: "farm_fingerprint64", width: 2, apply: farmFingerprint64Into, join: joinWith(farmJoin), intHashForNumbers: true },
	{ name: "metro_hash64", width: 2, apply: metroHash64Into, join: join128to64, intHashForNumbers: true },
	{ name: "sip_hash64", width: 2, apply: sipHash64Into, join: joinByHash(sipHash64Into, 2) },
	{ name: "sip_hash128", width: 4, apply: sipHash128Into, join: joinByHash(sipHash128Into, 4) },
	{ name: "half_md5", width: 2, apply: halfMd5Into, join: joinByHash(halfMd5Into, 2) },
	{ name: "xx_hash32", width: 1, apply: into32(xxHash32), join: joinInt32 },
	{ name: "xx_hash64", width: 2, apply: xxHash64Into, join: join128to64 },
	{ name: "xxh3", width: 2, apply: xxh3Into, join: join128to64, anyCase: false },
	{ name: "wy_hash64", width: 2, apply: wyHash64Into, join: joinByHash(wyHash64Into, 2) },
	{ name: "murmur_hash2_32", width: 1, apply: into32(murmurHash2With32), join: joinInt32 },
	{ name: "murmur_hash2_64", width: 2, apply: murmurHash2With64Into, join: joinInt64 },
	{ name: "gcc_murmur_hash", width: 2, apply: gccMurmurHashInto, join: joinInt64 },
	{ name: "murmur_hash3_32", width: 1, apply: into32(murmurHash3With32), join: joinInt32 },
	{ name: "murmur_hash3_64", width: 2, apply: murmurHash3With64Into, join: joinInt64 },
	{ name: "murmur_hash3_128", width: 4, apply: murmurHash3With128Into, join: joinByHash(murmurHash3With128Into, 4) },
	{ name: "java_hash", width: 1, signed: true, apply: javaHashInto, join: cannotJoin("Java"), integers: javaIntegers },
	{ name: "java_hash_utf16_le", width: 1, signed: true, apply: javaHashUtf16Into, join: cannotJoin("Java") },
	{ name: "hive_hash", width: 1, signed: true, apply: hiveHashInto, join: cannotJoin("Hive") },
];

/** The words of each value without its sign: `out` gets the low and the high one. */
function widen(column: ColumnVector): Int32Array {
	const { data } = column;
	if (data.BYTES_PER_ELEMENT === 8) return new Int32Array(data.buffer, data.byteOffset, data.length * 2);
	const words = new Int32Array(data.length * 2);
	const { buffer, byteOffset, length } = data;
	const small =
		data.BYTES_PER_ELEMENT === 1
			? new Uint8Array(buffer, byteOffset, length)
			: data.BYTES_PER_ELEMENT === 2
				? new Uint16Array(buffer, byteOffset, length)
				: new Int32Array(buffer, byteOffset, length);
	for (let i = 0; i < length; i++) words[2 * i] = small[i]!;
	return words;
}

/** The hash of a number of 64 bits, for lengths of arrays and for constants, whatever the function is. */
function hashNumber({ width }: AnyHash, low: number, top: number, out: Int32Array, at: number): void {
	if (width === 2) {
		out[at] = intHash64Words(low ^ INT_HASH64_SALT[0], top ^ INT_HASH64_SALT[1]);
		out[at + 1] = high;
	} else {
		out[at] = intHash32Words(low, 0, ...INT_HASH32_SALT);
		if (width === 4) out.fill(0, at + 1, at + 4);
	}
}

/** Types that are numbers of up to 64 bits for these functions. Decimals and `datetime64` are hashed by their bytes. */
const plainNumbers = new Set(
	"bool uint8 uint16 uint32 uint64 int8 int16 int32 int64 float32 float64 enum8 enum16 date date32 datetime ipv4".split(" "),
);

/** Hashes the values of a column that are plain bytes. */
function hashValues(hash: AnyHash, type: DataType, column: Column, out: Int32Array): void {
	const { apply, width } = hash;
	switch (column.kind) {
		case "string": {
			const { chars, offsets } = column as ColumnString;
			for (let i = 0; i < column.size; i++) apply(chars, offsets[i]!, offsets[i + 1]!, out, i * width);
			return;
		}
		case "fixed_string": {
			const { chars, width: size } = column as ColumnFixedString;
			for (let i = 0; i < column.size; i++) apply(chars, i * size, (i + 1) * size, out, i * width);
			return;
		}
		case "nullable": {
			const { nested, nulls } = column as ColumnNullable;
			if (nulls.includes(1)) {
				const name = (type as NullableType).nested.id;
				throw new DbError("NOT_IMPLEMENTED", `Method getDataAt is not supported for nullable(${name}) in case if value is NULL`);
			}
			hashValues(hash, type, nested, out);
			return;
		}
		case "u128":
		case "i128":
		case "u256":
		case "i256":
			break;
		default:
			if (!(column instanceof ColumnVector)) throw new DbError("NOT_IMPLEMENTED", `Method getDataAt is not supported for ${type.name}`);
	}
	const { data } = column as ColumnVector | ColumnWide;
	const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	const size = bytes.length / column.size;
	for (let i = 0; i < column.size; i++) apply(bytes, i * size, (i + 1) * size, out, i * width);
}

/** The hash of each value, for all types that are not made of others. */
function hashColumn(hash: AnyHash, type: DataType, column: Column, out: Int32Array): void {
	const { width } = hash;
	if (column instanceof ColumnConst) {
		if (plainNumbers.has(type.id)) {
			// A constant next to other columns is always hashed like this, even where a column with the same value is not.
			const words = widen(column.data as ColumnVector);
			hashNumber(hash, words[0]!, words[1]!, out, 0);
		} else hashColumn(hash, type, column.data, out);
		for (let filled = width; filled < out.length; filled *= 2) out.copyWithin(filled, 0, filled);
		return;
	}
	if (plainNumbers.has(type.id)) {
		if (hash.intHashForNumbers) {
			intHash64Column(widen(column as ColumnVector), out, ...INT_HASH64_SALT);
			return;
		}
		if (hash.integers && !(column as ColumnVector).kind.startsWith("f") && type.id !== "ipv4") {
			hash.integers(column as ColumnVector, out);
			return;
		}
	}
	hashValues(hash, type, column, out);
}

/** Adds a column to the hashes of the rows. */
function addColumn(hash: AnyHash, type: DataType, column: Column, out: Int32Array, first: boolean): void {
	const { width, join } = hash;
	const data = column instanceof ColumnConst ? column.data : column;
	const rows = out.length / width;
	if (data instanceof ColumnTuple) {
		for (const [i, element] of data.elements.entries()) {
			const inner = column === data ? element : new ColumnConst(element, rows);
			addColumn(hash, (type as TupleType).elements[i]!, inner, out, first && i === 0);
		}
		return;
	}
	if (data instanceof ColumnMap) {
		addColumn(hash, (type as MapType).nested, column === data ? data.nested : new ColumnConst(data.nested, rows), out, first);
		return;
	}
	const own = first ? out : new Int32Array(out.length);
	if (data.kind !== "array") {
		hashColumn(hash, type, column, own);
		if (!first) for (let i = 0; i < out.length; i += width) join(out, i, own, i);
		return;
	}
	const { offsets, data: items } = (column.full() as ColumnArray).compact();
	const itemHashes = new Int32Array(items.size * width);
	addColumn(hash, (type as ArrayType).nested, items, itemHashes, true);
	for (let row = 0; row < rows; row++) {
		const at = row * width;
		const start = offsets[row]!;
		const end = offsets[row + 1]!;
		hashNumber(hash, end - start, 0, own, at);
		if (!first) join(out, at, own, at);
		for (let i = start; i < end; i++) join(out, at, itemHashes, i * width);
	}
}

function makeResult({ width, signed }: AnyHash, words: Int32Array): Column {
	if (width === 4) return new ColumnFixedString(16, new Uint8Array(words.buffer));
	if (width === 2) return new ColumnVector("u64", new BigUint64Array(words.buffer));
	return signed ? new ColumnVector("i32", words) : new ColumnVector("u32", new Uint32Array(words.buffer));
}

function define(hash: AnyHash): FunctionDefinition {
	const { name, width, signed, anyCase } = hash;
	const type = width === 4 ? new FixedStringType(16) : width === 2 ? types.uint64 : signed ? types.int32 : types.uint32;
	return {
		name,
		...(anyCase === false && { anyCase }),
		dynamicResult: type,
		foldable: "with arguments",
		returnType: () => type,
		execute(args, _resultType, rows) {
			const words = new Int32Array(rows * width);
			if (args.length === 0) for (let i = 0; i < words.length; i++) words[i] = EMPTY[i % width] ?? 0;
			const allConstant = args.every((arg) => arg.column.isConst);
			for (const [i, { type, column }] of args.entries()) addColumn(hash, type, allConstant ? column.full() : column, words, i === 0);
			return makeResult(hash, words);
		},
	};
}

register(...hashes.map(define));
