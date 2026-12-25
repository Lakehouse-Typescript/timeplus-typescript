/** Hash functions of one argument: digests, checksums, hashes of integers and of URLs. */
import { type Column, ColumnConst, ColumnFixedString, type ColumnString, ColumnVector } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import {
	blake3,
	crc32,
	crc32Ieee,
	crc64Into,
	type Digest,
	HASHIDS_ALPHABET,
	Hashids,
	INT_HASH32_SALT,
	INT_HASH64_SALT,
	intHash32Words,
	intHash64Column,
	md4,
	md5,
	sha1,
	sha224,
	sha256,
	sha384,
	sha512,
	updateWeakHash,
	urlHashInto,
	urlLevelEnd,
	weakHash,
} from "../../common/hash/index.ts";
import { type DataType, FixedStringType, isInteger, isStringOrFixedString, types } from "../../types/index.ts";
import { dataOf, register } from "../core/define.ts";
import { constantValue, type FunctionDefinition, illegalType } from "../function.ts";

/** True for all integers. Proton has `bool` as another name of `uint8`. */
export function isWhole(type: DataType): boolean {
	return isInteger(type) || type.id === "bool";
}

export function isUnsigned(type: DataType): boolean {
	return isWhole(type) && !(isInteger(type) && type.signed);
}

/** Calls `visit` with the place of the text of each row. */
function eachText(column: Column, visit: (chars: Uint8Array, start: number, end: number, row: number) => void): void {
	const text = dataOf(column);
	if (text instanceof ColumnFixedString) {
		const { chars, width, size } = text;
		for (let row = 0; row < size; row++) visit(chars, row * width, (row + 1) * width, row);
		return;
	}
	const { chars, offsets, size } = text as ColumnString;
	for (let row = 0; row < size; row++) visit(chars, offsets[row]!, offsets[row + 1]!, row);
}

/** The values of a column of integers, or of numbers held as such, as pairs of 32-bit words with their sign. */
export function wordsWithSign(column: ColumnVector): Int32Array {
	const { data, kind } = column;
	if (kind === "u64" || kind === "i64") return column.words;
	const words = new Int32Array(data.length * 2);
	const numbers = data as Int32Array;
	const signed = kind.startsWith("i");
	for (let i = 0; i < numbers.length; i++) {
		const value = numbers[i]!;
		words[2 * i] = value;
		if (signed) words[2 * i + 1] = value >> 31;
	}
	return words;
}

const digests: Record<string, Digest> = { md4, md5, sha1, sha224, sha256, sha384, sha512, blake3 };

function digestFunction([name, digest]: [string, Digest]): FunctionDefinition {
	const resultType = new FixedStringType(digest.size);
	return {
		name,
		anyCase: digest !== blake3,
		arity: 1,
		returnType([arg]) {
			if (!isStringOrFixedString(arg!.type) && arg!.type.id !== "ipv6") illegalType({ name }, arg!.type);
			return resultType;
		},
		execute([arg]) {
			const chars = new Uint8Array(dataOf(arg!.column).size * digest.size);
			eachText(arg!.column, (bytes, start, end, row) => digest.into(bytes, start, end, chars, row * digest.size));
			return new ColumnFixedString(digest.size, chars);
		},
	};
}

const intHashTypes = new Set(
	"bool uint8 uint16 uint32 uint64 int8 int16 int32 int64 date date32 datetime decimal32 decimal64 ipv4".split(" "),
);

function intHashFunction(name: string, resultType: DataType, hash: (words: Int32Array) => Column): FunctionDefinition {
	return {
		name,
		arity: 1,
		dynamicResult: resultType,
		returnType([arg]) {
			if (!intHashTypes.has(arg!.type.id)) illegalType({ name }, arg!.type);
			return resultType;
		},
		execute: ([arg]) => hash(wordsWithSign(dataOf(arg!.column) as ColumnVector)),
	};
}

const intHashes = [
	intHashFunction("int_hash64", types.uint64, (words) => {
		return new ColumnVector("u64", new BigUint64Array(intHash64Column(words, undefined, ...INT_HASH64_SALT).buffer));
	}),
	intHashFunction("int_hash32", types.uint32, (words) => {
		const hashes = new Uint32Array(words.length / 2);
		for (let i = 0; i < hashes.length; i++) hashes[i] = intHash32Words(words[2 * i]!, words[2 * i + 1]!, ...INT_HASH32_SALT);
		return new ColumnVector("u32", hashes);
	}),
];

/** Types that these functions take but only to fail on them, with what the message calls them. */
const notForChecksums: Record<string, string> = { array: "array", map: "array", uuid: "uuid", ipv6: "ipv4", ipv4: "ipv6" };

function checksumFunction(name: string, resultType: DataType, hash: (column: Column, rows: number) => Column): FunctionDefinition {
	return {
		name,
		arity: 1,
		dynamicResult: resultType,
		returnType([arg]) {
			if (!isStringOrFixedString(arg!.type) && !(arg!.type.id in notForChecksums)) illegalType({ name }, arg!.type);
			return resultType;
		},
		execute([arg]) {
			const wrong = notForChecksums[arg!.type.id];
			if (wrong) throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Cannot apply function ${name} to ${wrong} argument`);
			const data = dataOf(arg!.column);
			// Proton computes the first row of a column of fixed strings and gives the result to all of them.
			const rows = data.kind === "fixed_string" ? Math.min(data.size, 1) : data.size;
			const result = hash(data.slice(0, rows), rows);
			return rows === data.size ? result : new ColumnConst(result, data.size).full();
		},
	};
}

const checksum32 = (hash: (bytes: Uint8Array, start: number, end: number) => number) => (column: Column, rows: number) => {
	const data = new Uint32Array(rows);
	eachText(column, (bytes, start, end, row) => {
		data[row] = hash(bytes, start, end);
	});
	return new ColumnVector("u32", data);
};

const checksums = [
	checksumFunction(
		"crc32",
		types.uint32,
		checksum32((bytes, start, end) => crc32(bytes, start, end)),
	),
	checksumFunction("crc32_ieee", types.uint32, checksum32(crc32Ieee)),
	checksumFunction("crc64", types.uint64, (column, rows) => {
		const words = new Int32Array(rows * 2);
		eachText(column, (bytes, start, end, row) => crc64Into(bytes, start, end, words, row * 2));
		return new ColumnVector("u64", new BigUint64Array(words.buffer));
	}),
];

const urlHash: FunctionDefinition = {
	name: "url_hash",
	constantArguments: [1],
	dynamicResult: types.uint64,
	returnType(args) {
		if (args.length !== 1 && args.length !== 2) {
			throw new DbError(
				"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
				`Number of arguments for function url_hash doesn't match: passed ${args.length}, should be 1 or 2.`,
			);
		}
		if (args[0]!.type.id !== "string") illegalType(urlHash, args[0]!.type);
		if (args[1] && !isWhole(args[1].type)) illegalType(urlHash, args[1].type);
		return types.uint64;
	},
	execute(args) {
		const level = args[1] && Number(constantValue(args[1]));
		const words = new Int32Array(dataOf(args[0]!.column).size * 2);
		eachText(args[0]!.column, (bytes, start, end, row) => {
			urlHashInto(bytes, start, level === undefined ? end : urlLevelEnd(level, bytes, start, end), words, row * 2);
		});
		return new ColumnVector("u64", new BigUint64Array(words.buffer));
	},
};

const weakHash32: FunctionDefinition = {
	name: "weak_hash32",
	arity: 1,
	returnType([arg]) {
		try {
			updateWeakHash(arg!.type.createColumn(), new Uint32Array(0), arg!.type);
		} catch {
			illegalType(weakHash32, arg!.type);
		}
		return types.uint32;
	},
	execute: ([arg]) => new ColumnVector("u32", weakHash(dataOf(arg!.column), arg!.type)),
};

function makeHashids(salt: string, minLength: number, alphabet: string): Hashids {
	try {
		return new Hashids(salt, minLength, alphabet);
	} catch (error) {
		const { message } = error as RangeError;
		throw new DbError("STD_EXCEPTION", `std::exception. Code: 1001, type: std::runtime_error, e.what() = ${message}`);
	}
}

const hashidArguments = [
	["Second", "string"],
	["Third", "uint8"],
	["Fourth", "string"],
] as const;

const hashid: FunctionDefinition = {
	name: "hashid",
	constantArguments: [1, 2, 3],
	returnType(args, { settings }) {
		if (!settings.bool("allow_experimental_hash_functions")) {
			throw new DbError(
				"SUPPORT_IS_DISABLED",
				"Hashing function 'hashid' is experimental. Set `allow_experimental_hash_functions` setting to enable it",
			);
		}
		if (args.length === 0) throw new DbError("TOO_FEW_ARGUMENTS_FOR_FUNCTION", "Function hashid expects at least one argument");
		const [id, ...rest] = args.map(({ type }) => type);
		if (!isUnsigned(id!)) {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `First argument of function hashid must be unsigned integer, got ${id!.name}`);
		}
		for (const [i, [which, wanted]] of hashidArguments.entries()) {
			const type = rest[i];
			if (!type || type.id === wanted || (wanted === "uint8" && type.id === "bool")) continue;
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `${which} argument of function hashid must be ${wanted}, got ${type.name}`);
		}
		if (args.length > 4) {
			throw new DbError(
				"TOO_MANY_ARGUMENTS_FOR_FUNCTION",
				`Function hashid expect no more than four arguments (integer, salt, min_length, optional_alphabet), got ${args.length}`,
			);
		}
		return types.string;
	},
	execute(args, resultType) {
		const ids = dataOf(args[0]!.column);
		if (!(ids instanceof ColumnVector)) {
			throw new DbError("ILLEGAL_COLUMN", `Illegal column ${args[0]!.type.name} of first argument of function hashid`);
		}
		const [salt = "", minLength = 0, alphabet = HASHIDS_ALPHABET] = args.slice(1).map(constantValue);
		if ((alphabet as string).includes("\0")) throw new DbError("BAD_ARGUMENTS", "Custom alphabet must not contain null character");
		const hashids = makeHashids(salt as string, Number(minLength), alphabet as string);
		return resultType.columnOf(Array.from({ length: ids.size }, (_, row) => hashids.encode(BigInt(ids.data[row]!))));
	},
};

register(...Object.entries(digests).map(digestFunction), ...intHashes, ...checksums, urlHash, weakHash32, hashid);
