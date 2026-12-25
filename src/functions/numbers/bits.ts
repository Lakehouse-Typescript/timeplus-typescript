/** Functions on the bits of two numbers. */
import { allocateVector, type Column, ColumnVector, ColumnWide, type VectorKind, type WideKind } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { types } from "../../types/index.ts";
import { type BinaryOperator, binaryFunction, type Operation } from "../core/arithmetic.ts";
import { andBigs, andDoubles, orBigs, orDoubles, xorBigs, xorDoubles } from "../core/arithmetic-loops.ts";
import { columnName } from "../core/convert-numbers.ts";
import { register } from "../core/define.ts";
import {
	type BigLoop,
	bigintReader,
	convertIntegers,
	type DoubleLoop,
	type NumberShape,
	numberShape,
	runBigints,
	runBigs,
	runDoubles,
	typeOfShape,
	wrapBigint,
} from "../core/numbers.ts";
import type { FunctionDefinition } from "../function.ts";
import { bitStrings, shiftStrings } from "./bit-strings.ts";
import { floatsToIntegers } from "./float-integers.ts";

/** Signed if one of them is, as large as the larger one. */
function bitsOfBoth(left: NumberShape, right: NumberShape) {
	if (left.float || right.float) return undefined;
	return typeOfShape(left.signed || right.signed, false, Math.max(left.bytes, right.bytes));
}

type WordOperation = (a: bigint, b: bigint) => bigint;

/** Both sides in the kind of the result, word by word. */
function runWords(f: WordOperation, a: Column, b: Column, kind: WideKind): Column {
	const [left, right] = [a, b].map((column) => (convertIntegers(column.full(), kind) as ColumnWide).data) as [
		BigUint64Array,
		BigUint64Array,
	];
	const result = new BigUint64Array(left.length);
	for (let i = 0; i < result.length; i++) result[i] = f(left[i]!, right[i]!);
	return new ColumnWide(kind, result);
}

function bitwise(name: string, doubles: DoubleLoop, bigs: BigLoop, words: WordOperation): BinaryOperator {
	return {
		name,
		numbers: bitsOfBoth,
		run({ a, b, result, rows }) {
			if (result.bytes > 8) return runWords(words, a, b, result.kind as WideKind);
			return result.bytes === 8
				? runBigs(bigs, a, b, result.kind as VectorKind, rows)
				: runDoubles(doubles, a, b, result.kind as VectorKind, rows);
		},
		special: ({ type: left }, { type: right }) =>
			left.id === "fixed_string" && left.name === right.name
				? { type: left, execute: ([a, b], rows) => bitStrings(name, a!.column, b!.column, rows) }
				: undefined,
	};
}

/**
 * How a shift or rotation is computed for each size. By more bits than a number has, C++ may do anything; here it is what Proton gives for single
 * rows: only the low 5 bits of the count matter, or 6 for numbers of 64 bits.
 */
interface ShiftLoops {
	readonly signed: DoubleLoop;
	readonly unsigned: DoubleLoop;
	readonly signedBigs: BigLoop;
	readonly unsignedBigs: BigLoop;
}

const shiftLeft: ShiftLoops = (() => {
	const doubles: DoubleLoop = (a, b, out, count) => {
		for (let i = 0; i < count; i++) out[i] = a[i]! << b[i]!;
	};
	const bigs: BigLoop = (a, b, out, count) => {
		for (let i = 0; i < count; i++) out[i] = BigInt.asIntN(64, a[i]! << (b[i]! & 63n));
	};
	return { signed: doubles, unsigned: doubles, signedBigs: bigs, unsignedBigs: bigs };
})();

const shiftRight: ShiftLoops = {
	signed(a, b, out, count) {
		for (let i = 0; i < count; i++) out[i] = a[i]! >> b[i]!;
	},
	unsigned(a, b, out, count) {
		for (let i = 0; i < count; i++) out[i] = a[i]! >>> b[i]!;
	},
	signedBigs(a, b, out, count) {
		for (let i = 0; i < count; i++) out[i] = BigInt.asIntN(64, a[i]! >> (b[i]! & 63n));
	},
	unsignedBigs(a, b, out, count) {
		for (let i = 0; i < count; i++) out[i] = BigInt.asIntN(64, BigInt.asUintN(64, a[i]!) >> (b[i]! & 63n));
	},
};

function shift(name: string, loops: ShiftLoops, wide: (value: bigint, bits: bigint) => bigint): BinaryOperator {
	return {
		name,
		numbers: bitsOfBoth,
		run({ a, b, left, right, result, rows }) {
			if (rows > 0 && right.bytes > 8) {
				throw new DbError("NOT_IMPLEMENTED", `${name} is not implemented for big integers as second argument`);
			}
			const value = convertIntegers(a, result.kind);
			if (left.bytes > 8) {
				const x = bigintReader(value);
				const bits = bigintReader(convertIntegers(b, "u32"));
				return runBigints((row) => wrapBigint(wide(x(row), bits(row)), result.kind), result.kind, rows);
			}
			if (result.bytes === 8)
				return runBigs(result.signed ? loops.signedBigs : loops.unsignedBigs, value, b, result.kind as VectorKind, rows);
			return runDoubles(result.signed ? loops.signed : loops.unsigned, value, b, result.kind as VectorKind, rows);
		},
		special: ({ type: left }, { type: right }) => {
			const isText = left.id === "string" || left.id === "fixed_string";
			const count = numberShape(right.id === "ipv4" ? types.uint32 : right);
			if (!isText || !count || count.float || count.bytes > 8) return undefined;
			return { type: left, execute: ([text, bits], rows) => shiftStrings(name === "bit_shift_left", text!.column, bits!.column, rows) };
		},
	};
}

/** Rotates by `sign * count`. Signed numbers bring in copies of their sign, as the shifts of C++ do. */
function rotation(name: string, isLeft: boolean): BinaryOperator {
	const loop = (width: number, signed: boolean): DoubleLoop => {
		const mask = signed ? 31 : width - 1;
		return (a, b, out, count) => {
			for (let i = 0; i < count; i++) {
				const value = a[i]! | 0;
				const forward = b[i]! & mask;
				const back = (width - b[i]!) & mask;
				const left = isLeft ? forward : back;
				const right = isLeft ? back : forward;
				out[i] = (value << left) | (signed ? value >> right : (a[i]! >>> 0) >>> right);
			}
		};
	};
	const bigs =
		(signed: boolean): BigLoop =>
		(a, b, out, count) => {
			for (let i = 0; i < count; i++) {
				const forward = b[i]! & 63n;
				const back = BigInt.asIntN(64, -b[i]!) & 63n;
				const left = BigInt.asIntN(64, a[i]! << (isLeft ? forward : back));
				const right = isLeft ? back : forward;
				out[i] = left | BigInt.asIntN(64, signed ? a[i]! >> right : BigInt.asUintN(64, a[i]!) >> right);
			}
		};
	const loops = new Map([1, 2, 4].flatMap((bytes) => [true, false].map((signed) => [`${bytes}${signed}`, loop(bytes * 8, signed)])));
	const [signedBigs, unsignedBigs] = [bigs(true), bigs(false)];
	return {
		name,
		numbers: bitsOfBoth,
		run({ a, b, result, rows }) {
			if (result.bytes > 8) {
				if (rows > 0) throw new DbError("NOT_IMPLEMENTED", "Bit rotate is not implemented for big integers");
				return new ColumnWide(result.kind as WideKind, new BigUint64Array(0));
			}
			const value = convertIntegers(a, result.kind);
			if (result.bytes === 8) return runBigs(result.signed ? signedBigs : unsignedBigs, value, b, result.kind as VectorKind, rows);
			return runDoubles(loops.get(`${result.bytes}${result.signed}`)!, value, b, result.kind as VectorKind, rows);
		},
	};
}

const testDoubles: DoubleLoop = (a, b, out, count) => {
	for (let i = 0; i < count; i++) out[i] = (a[i]! >> b[i]!) & 1;
};
const testBigs: BigLoop = (a, b, out, count) => {
	for (let i = 0; i < count; i++) out[i] = (a[i]! >> (b[i]! & 63n)) & 1n;
};

const bitTest: BinaryOperator = {
	name: "bit_test",
	numbers: (left, right) => (left.float || right.float ? undefined : types.uint8),
	run({ a, b, left, right, rows }) {
		if (left.bytes > 8 || right.bytes > 8) {
			if (rows > 0) throw new DbError("NOT_IMPLEMENTED", "bitTest is not implemented for big integers as second argument");
			return new ColumnVector("u8", new Uint8Array(0));
		}
		if (left.bytes === 8) return runBigs(testBigs, a, b, "u8", rows);
		return runDoubles(testDoubles, a, convertIntegers(b, "i32"), "u8", rows);
	},
};

function countBits(word: number): number {
	let bits = word - ((word >>> 1) & 0x55555555);
	bits = (bits & 0x33333333) + ((bits >>> 2) & 0x33333333);
	return Math.imul((bits + (bits >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

const differentBits: BigLoop = (a, b, out, count) => {
	const [left, right] = [a, b].map((bigs) => new Int32Array(bigs.buffer, bigs.byteOffset, 2 * count)) as [Int32Array, Int32Array];
	const words = new Int32Array(out.buffer, out.byteOffset, 2 * count);
	for (let i = 0; i < 2 * count; i += 2) words[i] = countBits(left[i]! ^ right[i]!) + countBits(left[i + 1]! ^ right[i + 1]!);
};

/** A column of numbers as integers of 64 bits. */
function asLong(column: Column, { float, bytes }: NumberShape): Column {
	if (float) return floatsToIntegers(column.full() as ColumnVector, "u64");
	return bytes > 8 ? convertIntegers(column, "i64") : column;
}

const hammingDistance: BinaryOperator = {
	name: "bit_hamming_distance",
	numbers: () => types.uint8,
	run: ({ a, b, left, right, rows }) => runBigs(differentBits, asLong(a, left), asLong(b, right), "u8", rows),
};

/** Combines masks of what a condition can be: bit 0 for true, bit 1 for false. */
function boolMask(name: string, camelName: string, loop: DoubleLoop): BinaryOperator {
	return {
		name,
		numbers: () => types.uint8,
		run({ a, b, left, right, rows }: Operation) {
			if (left.kind === "u8" && right.kind === "u8") return runDoubles(loop, a, b, "u8", rows);
			if (rows > 0) throw new DbError("BAD_ARGUMENTS", `It's a bug! Only uint8 type is supported by ${camelName}.`);
			return new ColumnVector("u8", new Uint8Array(0));
		},
	};
}

/** Whether all or any of the bits at the given places are set. */
function testMany(name: string, all: boolean): FunctionDefinition {
	return {
		name,
		cheap: true,
		dynamicResult: types.uint8,
		returnType(args) {
			if (args.length < 2) {
				throw new DbError(
					"TOO_FEW_ARGUMENTS_FOR_FUNCTION",
					`Number of arguments for function ${name} doesn't match: passed ${args.length}, should be at least 2.`,
				);
			}
			const shapes = args.map(({ type }) => numberShape(type));
			if (!shapes[0] || shapes[0].float) {
				throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${args[0]!.type.name} of first argument of function ${name}`);
			}
			const wrong = shapes.findIndex((shape, i) => i > 0 && (!shape || shape.signed));
			if (wrong > 0) {
				throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${args[wrong]!.type.name} of ${wrong} argument of function ${name}`);
			}
			return types.uint8;
		},
		execute(args, _resultType, rows) {
			for (const { type, column } of args) {
				if (numberShape(type)!.bytes <= 8) continue;
				const kind = columnName(type.createColumn(), type);
				throw new DbError("ILLEGAL_COLUMN", `Illegal column ${column.isConst ? `const(${kind})` : kind} of argument of function ${name}`);
			}
			const [value, ...places] = args as [(typeof args)[0], ...typeof args];
			const width = 8 * numberShape(value.type)!.bytes;
			const wanted = new ColumnVector("i64", new BigInt64Array(rows));
			for (const { column } of places) {
				const { words } = convertIntegers(column.full(), "u64") as ColumnVector;
				for (let row = 0; row < rows; row++) {
					const place = words[2 * row]!;
					if (words[2 * row + 1] === 0 && place >= 0 && place < width) wanted.words[2 * row + (place >> 5)]! |= 1 << (place & 31);
				}
			}
			const { words } = convertIntegers(value.column.full(), "i64") as ColumnVector;
			const mask = wanted.words;
			const result = allocateVector("u8", rows);
			for (let row = 0; row < rows; row++) {
				const low = words[2 * row]! & mask[2 * row]!;
				const high = words[2 * row + 1]! & mask[2 * row + 1]!;
				const isSet = all ? low === mask[2 * row] && high === mask[2 * row + 1] : (low | high) !== 0;
				result[row] = isSet ? 1 : 0;
			}
			return new ColumnVector("u8", result);
		},
	};
}

const operators: readonly BinaryOperator[] = [
	bitwise("bit_and", andDoubles, andBigs, (a, b) => a & b),
	bitwise("bit_or", orDoubles, orBigs, (a, b) => a | b),
	bitwise("bit_xor", xorDoubles, xorBigs, (a, b) => a ^ b),
	shift("bit_shift_left", shiftLeft, (value, bits) => (bits >= 256n ? 0n : value << bits)),
	shift("bit_shift_right", shiftRight, (value, bits) => value >> bits),
	rotation("bit_rotate_left", true),
	rotation("bit_rotate_right", false),
	bitTest,
	hammingDistance,
	boolMask("__bit_bool_mask_and", "__bitBoolMaskAnd", (a, b, out, count) => {
		for (let i = 0; i < count; i++) out[i] = (a[i]! & b[i]! & 1) | ((a[i]! | b[i]!) & 2);
	}),
	boolMask("__bit_bool_mask_or", "__bitBoolMaskOr", (a, b, out, count) => {
		for (let i = 0; i < count; i++) out[i] = ((a[i]! | b[i]!) & 1) | (a[i]! & b[i]! & 2);
	}),
];

register(...operators.map(binaryFunction), testMany("bit_test_all", true), testMany("bit_test_any", false));
