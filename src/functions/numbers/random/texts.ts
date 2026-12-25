/** Random strings, and `fuzz_bits`, which spoils given ones. */
import { ColumnFixedString, ColumnString } from "../../../columns/index.ts";
import { DbError } from "../../../common/errors.ts";
import { FixedStringType, isDecimal, types } from "../../../types/index.ts";
import { register } from "../../core/define.ts";
import { columnTypeName } from "../../core/structure.ts";
import { convertIntegers, doubleSource, numberShape } from "../../core/numbers.ts";
import type { Argument, ArgumentInfo, FunctionDefinition } from "../../function.ts";
import { fillRandom, isRandom, randomWord } from "./source.ts";

const wrongType = (message: string) => new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);

function checkLengthType(name: string, { type }: ArgumentInfo): void {
	if (!numberShape(type) && !isDecimal(type)) throw wrongType(`First argument of function ${name} must have numeric type`);
}

const longest = 1 << 30;

/** The wanted lengths of all rows. */
function lengthsOf(name: string, { type, column }: Argument, rows: number): Float64Array {
	const lengths = new Float64Array(rows);
	if (rows === 0) return lengths;
	const shape = numberShape(type);
	if (!shape) throw new DbError("NOT_IMPLEMENTED", `Method getUInt is not supported for ${columnTypeName(type)}`);
	const read = doubleSource(shape.bytes > 8 ? convertIntegers(column, "u64") : column);
	for (let start = 0; start < rows; start += 4096) {
		const count = Math.min(4096, rows - start);
		lengths.set(read(start, count).subarray(0, count), start);
	}
	let total = 0;
	for (let row = 0; row < rows; row++) {
		const length = Math.trunc(lengths[row]!);
		total += length;
		if (!(length >= 0 && length <= longest && total <= 0xffffffff)) {
			throw new DbError("TOO_LARGE_STRING_SIZE", `Too large string size in function ${name}`);
		}
		lengths[row] = length;
	}
	return lengths;
}

function toOffsets(lengths: Float64Array): Uint32Array {
	const offsets = new Uint32Array(lengths.length + 1);
	for (let row = 0; row < lengths.length; row++) offsets[row + 1] = offsets[row]! + lengths[row]!;
	return offsets;
}

/** An array with random bytes. */
function randomBytes(size: number): Uint8Array {
	const words = new Int32Array(Math.ceil(size / 4));
	fillRandom(words);
	return new Uint8Array(words.buffer, 0, size);
}

/** Strings of a given length, with an argument that keeps two calls apart. */
function randomText(name: string, makeChars: (size: number) => Uint8Array): FunctionDefinition {
	return {
		name,
		...isRandom,
		dynamicResult: types.string,
		returnType(args) {
			const problem =
				args.length === 0
					? "at least one argument: the size of resulting string"
					: "at most two arguments: the size of resulting string and optional disambiguation tag";
			if (args.length === 0 || args.length > 2) {
				throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `Function ${name} requires ${problem}`);
			}
			checkLengthType(name, args[0]!);
			return types.string;
		},
		execute([length], _resultType, rows) {
			const offsets = toOffsets(lengthsOf(name, length!, rows));
			return new ColumnString(offsets, makeChars(offsets[rows]!));
		},
	};
}

/** Characters from the space to `~`. */
function printable(size: number): Uint8Array {
	const chars = new Uint8Array(size);
	for (let i = 0; i < size; i += 2) {
		const word = randomWord();
		chars[i] = 32 + (((word & 0xffff) * 95) >>> 16);
		if (i + 1 < size) chars[i + 1] = 32 + (((word >>> 16) * 95) >>> 16);
	}
	return chars;
}

/** A code point of the planes that are in use: 0 to 3, and 14 to 16. */
function randomCodePoint(): number {
	const word = randomWord();
	const point = (Math.imul(word >>> 16, 7) & ~0xffff) | (word & 0xffff);
	if (point >= 0x40000) return point + 0xa0000;
	return point > 0xd7ff && point < 0xe000 ? 0 : point;
}

/** Writes a code point and gives the place after it. */
function writeCodePoint(point: number, chars: Uint8Array, start: number): number {
	let at = start;
	if (point < 0x80) {
		chars[at++] = point;
		return at;
	}
	if (point < 0x800) chars[at++] = 0xc0 | (point >> 6);
	else {
		if (point < 0x10000) chars[at++] = 0xe0 | (point >> 12);
		else {
			chars[at++] = 0xf0 | (point >> 18);
			chars[at++] = 0x80 | ((point >> 12) & 63);
		}
		chars[at++] = 0x80 | ((point >> 6) & 63);
	}
	chars[at++] = 0x80 | (point & 63);
	return at;
}

const randomStringUtf8: FunctionDefinition = {
	name: "random_string_utf8",
	...isRandom,
	arity: 1,
	dynamicResult: types.string,
	returnType([length]) {
		checkLengthType("random_string_utf8", length!);
		return types.string;
	},
	execute([length], _resultType, rows) {
		const lengths = lengthsOf("random_string_utf8", length!, rows);
		const total = lengths.reduce((sum, length) => sum + length, 0);
		if (total > 1 << 29) throw new DbError("TOO_LARGE_STRING_SIZE", "Too large string size in function random_string_utf8");
		const chars = new Uint8Array(4 * total);
		const offsets = new Uint32Array(rows + 1);
		let end = 0;
		for (let row = 0; row < rows; row++) {
			for (let i = lengths[row]!; i > 0; i--) end = writeCodePoint(randomCodePoint(), chars, end);
			offsets[row + 1] = end;
		}
		return new ColumnString(offsets, chars.subarray(0, end));
	},
};

const randomFixedString: FunctionDefinition = {
	name: "random_fixed_string",
	...isRandom,
	arity: 1,
	returnType([length]) {
		const shape = numberShape(length!.type);
		if (!shape || shape.float || shape.signed) {
			throw wrongType("First argument for function random_fixed_string must be unsigned integer");
		}
		if (!length!.constant) throw new DbError("ILLEGAL_COLUMN", "First argument for function random_fixed_string must be constant");
		if (shape.bytes > 8) throw new DbError("BAD_GET", `Bad get: has ${length!.type.name}, requested UInt64`);
		return new FixedStringType(Number(length!.constant.get(0)));
	},
	execute(_args, resultType, rows) {
		const { width } = resultType as FixedStringType;
		return new ColumnFixedString(width, randomBytes(rows * width));
	},
};

/** Turns over each bit with a probability. */
const fuzzBits: FunctionDefinition = {
	name: "fuzz_bits",
	...isRandom,
	cheap: false,
	arity: 2,
	returnType([text, probability]) {
		if (text!.type.id !== "string" && text!.type.id !== "fixed_string") {
			throw wrongType("First argument of function fuzz_bits must be string or fixed_string");
		}
		if (!probability!.constant || !numberShape(probability!.type)?.float) {
			throw wrongType("Second argument of function fuzz_bits must be constant float");
		}
		return text!.type;
	},
	execute([text, probability]) {
		const chance = probability!.column.get(0) as number;
		if (chance < 0 || chance > 1) {
			throw new DbError("ARGUMENT_OUT_OF_BOUND", "Second argument of function fuzz_bits must be from `0.0` to `1.0`");
		}
		const source = text!.column.full() as ColumnString | ColumnFixedString;
		const from = source instanceof ColumnString ? source.offsets[0]! : 0;
		const chars = source.chars.slice(from, source instanceof ColumnString ? source.offsets.at(-1)! : undefined);
		// Each bit turns if a random byte is below this.
		const limit = chance * 256;
		for (let i = 0; i < chars.length; i++) {
			let mask = 0;
			for (const word of [randomWord(), randomWord()]) {
				for (let shift = 0; shift < 32; shift += 8) mask = (mask << 1) | (((word >>> shift) & 255) < limit ? 1 : 0);
			}
			chars[i]! ^= mask;
		}
		if (source instanceof ColumnFixedString) return new ColumnFixedString(source.width, chars);
		return new ColumnString(from === 0 ? source.offsets : source.offsets.map((offset) => offset - from), chars);
	},
};

register(
	randomText("random_string", randomBytes),
	randomText("random_printable_ascii", printable),
	randomStringUtf8,
	randomFixedString,
	fuzzBits,
);
