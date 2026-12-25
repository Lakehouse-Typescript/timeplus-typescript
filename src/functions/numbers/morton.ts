/** `morton_encode` and `morton_decode`: the bits of several numbers in turn, so that near points often get near codes. */
import { type Column, ColumnTuple, ColumnVector } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { type DataType, isTuple, TupleType, types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import { convertIntegers, numberShape } from "../core/numbers.ts";
import { columnTypeName } from "../core/structure.ts";
import type { FunctionDefinition } from "../function.ts";

function isPlainUnsigned(type: DataType): boolean {
	const shape = numberShape(type);
	return shape !== undefined && !shape.signed && !shape.float && shape.bytes <= 8;
}

/** How many bits of each number go into a code of `count` numbers. */
const bitsOfEach = (count: number) => Math.floor(64 / count);

/** Where bit `bit` of number `index` goes in a code of `count` numbers. */
const placeInCode = (bit: number, index: number, count: number) => bit * count + index;

/** Where bit `bit` of a code goes in number `index` of `count`, or -1 if it belongs to another number. */
const placeInNumber = (bit: number, index: number, count: number) => (bit % count === index ? (bit - index) / count : -1);

/** The two halves of each 64-bit number. */
const wordsOf = ({ data }: ColumnVector) => new Uint32Array(data.buffer, data.byteOffset, 2 * data.length);

/** Adds the bits of all numbers to `out`, each in the place that `place` gives. */
function moveBits(source: Uint32Array, out: Uint32Array, place: (bit: number) => number): void {
	const low = new Uint32Array(256);
	const high = new Uint32Array(256);
	for (let byte = 0; byte < 8; byte++) {
		const places = Array.from({ length: 8 }, (_, bit) => place(8 * byte + bit));
		if (places.every((to) => to < 0)) continue;
		for (let value = 1; value < 256; value++) {
			const top = 31 - Math.clz32(value);
			const to = places[top]!;
			const rest = value ^ (1 << top);
			low[value] = low[rest]! | (to >= 0 && to < 32 ? 1 << to : 0);
			high[value] = high[rest]! | (to >= 32 ? 1 << to : 0);
		}
		const shift = 8 * (byte & 3);
		for (let i = 0, from = byte >> 2; i < out.length; i += 2, from += 2) {
			const value = (source[from]! >>> shift) & 0xff;
			out[i]! |= low[value]!;
			out[i + 1]! |= high[value]!;
		}
	}
}

const unsignedWords = (column: Column) => wordsOf(convertIntegers(column.full(), "u64") as ColumnVector);

/** How many times each number is stretched, if the first argument is a tuple of that. */
function ratiosOf(column: Column): number[] {
	return (column.full() as ColumnTuple).elements.map((element) => Number(element.get(0)));
}

const isRatio = (ratio: number) => ratio >= 1 && ratio <= 8;

const mortonEncode: FunctionDefinition = {
	name: "morton_encode",
	cheap: true,
	returnType(args) {
		const [first] = args;
		if (!first) {
			throw new DbError("TOO_FEW_ARGUMENTS_FOR_FUNCTION", "At least one uint argument is required for function morton_encode");
		}
		if (isTuple(first.type)) {
			if (first.type.elements.length !== args.length - 1) {
				throw new DbError(
					"ARGUMENT_OUT_OF_BOUND",
					`Illegal argument ${first.type.name} for function morton_encode, tuple size should be equal to number of uint arguments`,
				);
			}
			checkRatioTypes(first.type, "morton_encode");
		}
		for (const { type } of isTuple(first.type) ? args.slice(1) : args) {
			if (!isPlainUnsigned(type)) {
				throw new DbError(
					"ILLEGAL_TYPE_OF_ARGUMENT",
					`Illegal type ${type.name} of argument of function morton_encode, should be a native uint`,
				);
			}
		}
		return types.uint64;
	},
	execute(args, _resultType, rows) {
		const [first] = args;
		const ratios = isTuple(first!.type) ? ratiosOf(first!.column) : undefined;
		const numbers = ratios ? args.slice(1) : args;
		// Proton first tries a query on no rows, and only constant ratios can be right then.
		if (ratios && !(first!.column.isConst && ratios.every(isRatio))) {
			const name = columnTypeName(first!.type);
			throw new DbError("ARGUMENT_OUT_OF_BOUND", `Illegal argument ${name} of function morton_encode, should be a number in range 1-8`);
		}
		const count = numbers.length;
		if (count > 8) {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Illegal number of UInt arguments of function morton_encode, max: 8");
		}
		const result = new ColumnVector("u64", new BigUint64Array(rows));
		numbers.forEach(({ column }, index) => {
			const ratio = ratios?.[index] ?? 1;
			moveBits(unsignedWords(column), wordsOf(result), (bit) => {
				if (bit >= bitsOfEach(ratios ? ratio : count)) return -1;
				const place = placeInCode(placeInCode(bit, ratio - 1, ratio), index, count);
				return place < 64 ? place : -1;
			});
		});
		return result;
	},
};

function checkRatioTypes(type: TupleType, name: string): void {
	const wrong = type.elements.find((element) => !isPlainUnsigned(element));
	if (!wrong) return;
	throw new DbError(
		"ILLEGAL_TYPE_OF_ARGUMENT",
		`Illegal type ${wrong.name} of argument in tuple for function ${name}, should be a native uint`,
	);
}

const mortonDecode: FunctionDefinition = {
	name: "morton_decode",
	arity: 2,
	cheap: true,
	// Proton gives a plain column even for constants.
	ownConstants: true,
	foldable: false,
	constantArguments: [0],
	returnType([shape, code]) {
		const fail = (type: DataType, wanted: string) =>
			new DbError("ILLEGAL_COLUMN", `Illegal column type ${type.name} of function morton_decode, should be ${wanted}`);
		if (!shape!.constant) throw fail(shape!.type, "a constant (uint or tuple)");
		if (!isPlainUnsigned(code!.type)) throw fail(code!.type, "a native uint");
		const isMask = isTuple(shape!.type);
		if (!isMask && !isPlainUnsigned(shape!.type)) throw fail(shape!.type, "uint or tuple");
		const count = isMask ? (shape!.type as TupleType).elements.length : Number(shape!.constant.get(0));
		if (!isRatio(count)) {
			throw new DbError(
				"ARGUMENT_OUT_OF_BOUND",
				"Illegal first argument for function morton_decode, should be a number in range 1-8 or a tuple of such size",
			);
		}
		if (isMask) {
			checkRatioTypes(shape!.type as TupleType, "morton_decode");
			const wrong = ratiosOf(shape!.constant).find((ratio) => !isRatio(ratio));
			if (wrong !== undefined) {
				const message = `Illegal argument ${wrong} in tuple for function morton_decode, should be a number in range 1-8`;
				throw new DbError("ARGUMENT_OUT_OF_BOUND", message);
			}
		}
		return new TupleType(Array.from({ length: count }, () => types.uint64));
	},
	execute([shape, code], resultType, rows) {
		const ratios = isTuple(shape!.type) ? ratiosOf(shape!.column) : undefined;
		const codes = unsignedWords(code!.column);
		const count = (resultType as TupleType).elements.length;
		const numbers = Array.from({ length: count }, (_, index) => {
			const ratio = ratios?.[index] ?? 1;
			const numbers = new ColumnVector("u64", new BigUint64Array(rows));
			moveBits(codes, wordsOf(numbers), (bit) => {
				const place = placeInNumber(bit, index, count);
				return place < 0 ? -1 : placeInNumber(place, ratio - 1, ratio);
			});
			return numbers;
		});
		return new ColumnTuple(numbers, rows);
	},
};

register(mortonEncode, mortonDecode);
