/** Geohashes: texts that name a cell of a grid over the earth. The bits of longitude and latitude take turns, five to a letter. */
import {
	type Column,
	ColumnArray,
	ColumnFixedString,
	type ColumnString,
	ColumnTuple,
	ColumnVector,
	StringBuilder,
} from "../../../columns/index.ts";
import { DbError } from "../../../common/errors.ts";
import { ArrayType, TupleType, types } from "../../../types/index.ts";
import { register } from "../../core/define.ts";
import { bigintReader, numberShape } from "../../core/numbers.ts";
import type { FunctionDefinition } from "../../function.ts";
import { doublesOf, isFloat, requireArgument } from "./arguments.ts";

const alphabet = "0123456789bcdefghjkmnpqrstuvwxyz";
const letterCodes = Uint8Array.from(alphabet, (letter) => letter.charCodeAt(0));
/** The value of each byte. Bytes that are no letters of geohashes count as `z`. */
const letterValues = Uint8Array.from({ length: 256 }, (_, code) => {
	const value = alphabet.indexOf(String.fromCharCode(code));
	return value < 0 ? 31 : value;
});

const longestHash = 12;
const longitudes = { min: -180, span: 360 };
const latitudes = { min: -90, span: 180 };
type Axis = typeof longitudes;

const longitudeBits = (precision: number) => (5 * precision + 1) >> 1;
const latitudeBits = (precision: number) => (5 * precision) >> 1;

/** The cell that a coordinate is in, of `2 ** bits` ones. What is outside counts to the first or last, and nan to the first. */
function cellOf(value: number, { min, span }: Axis, bits: number): number {
	const count = 2 ** bits;
	const step = span / count;
	let cell = Math.floor((value - min) / step);
	if (!(cell > 0)) return 0;
	if (cell >= count) cell = count - 1;
	// The borders of cells are exact, the quotient may be rounded.
	if (value < min + cell * step) return cell - 1;
	return cell + 1 < count && value >= min + (cell + 1) * step ? cell + 1 : cell;
}

/** Three bits of one axis go to places 4, 2 and 0 of a letter, two bits of the other one to places 3 and 1. */
const threeBits = Uint8Array.of(0, 1, 4, 5, 16, 17, 20, 21);
const twoBits = Uint8Array.of(0, 2, 8, 10);

function writeHash(longitude: number, latitude: number, precision: number, out: Uint8Array, start: number): number {
	let x = longitude;
	let y = latitude;
	for (let i = precision - 1; i >= 0; i--) {
		if (i & 1) {
			out[start + i] = letterCodes[threeBits[y & 7]! | twoBits[x & 3]!]!;
			y >>= 3;
			x >>= 2;
		} else {
			out[start + i] = letterCodes[threeBits[x & 7]! | twoBits[y & 3]!]!;
			x >>= 3;
			y >>= 2;
		}
	}
	return start + precision;
}

const readThree = (letter: number) => ((letter >> 2) & 4) | ((letter >> 1) & 2) | (letter & 1);
const readTwo = (letter: number) => ((letter >> 2) & 2) | ((letter >> 1) & 1);

const readPrecision = (value: number) => (value === 0 || value > longestHash ? longestHash : value);

const geohashEncode: FunctionDefinition = {
	name: "geohash_encode",
	constantArguments: [2],
	dynamicResult: types.string,
	returnType(args) {
		requireArgument("geohash_encode", args, 0, isFloat, "float");
		requireArgument("geohash_encode", args, 1, isFloat, "float");
		if (args.length === 3) requireArgument("geohash_encode", args, 2, (type) => numberShape(type)?.float === false, "integer");
		if (args.length > 3) {
			throw new DbError("TOO_MANY_ARGUMENTS_FOR_FUNCTION", "Too many arguments for function geohash_encode expected at most 3");
		}
		return types.string;
	},
	execute([longitude, latitude, wanted], _resultType, rows) {
		const precision = wanted ? precisionOf(wanted.column) : longestHash;
		const [xs, ys] = [longitude!, latitude!].map(({ column }) => doublesOf(column));
		const result = new StringBuilder(rows, rows * precision);
		for (let row = 0; row < rows; row++) {
			const x = cellOf(xs![row]!, longitudes, longitudeBits(precision));
			const y = cellOf(ys![row]!, latitudes, latitudeBits(precision));
			const start = result.reserve(precision);
			result.commit(writeHash(x, y, precision, result.chars, start));
		}
		return result.finish();
	},
};

function precisionOf(column: Column): number {
	const value = bigintReader(column.slice(0, 1).full())(0);
	return value < 0n || value > 12n ? longestHash : readPrecision(Number(value));
}

const geohashDecode: FunctionDefinition = {
	name: "geohash_decode",
	arity: 1,
	returnType(args) {
		const isText = ({ id }: { id: string }) => id === "string" || id === "fixed_string";
		requireArgument("geohash_decode", args, 0, isText, "string or fixed string");
		return new TupleType([types.float64, types.float64], ["longitude", "latitude"]);
	},
	execute([hash], _resultType, rows) {
		const [xs, ys] = [new Float64Array(rows), new Float64Array(rows)];
		const column = hash!.column.full() as ColumnString | ColumnFixedString;
		const { chars } = column;
		for (let row = 0; row < rows; row++) {
			const isFixed = column instanceof ColumnFixedString;
			const start = isFixed ? row * column.width : column.offsets[row]!;
			const length = isFixed ? column.width : column.offsets[row + 1]! - start;
			const precision = Math.min(length, longestHash);
			if (precision === 0) continue;
			let x = 0;
			let y = 0;
			for (let i = 0; i < precision; i++) {
				const letter = letterValues[chars[start + i]!]!;
				if (i & 1) {
					y = (y << 3) | readThree(letter);
					x = (x << 2) | readTwo(letter);
				} else {
					x = (x << 3) | readThree(letter);
					y = (y << 2) | readTwo(letter);
				}
			}
			xs[row] = -180 + (x + 0.5) * (360 / 2 ** longitudeBits(precision));
			ys[row] = -90 + (y + 0.5) * (180 / 2 ** latitudeBits(precision));
		}
		return new ColumnTuple([new ColumnVector("f64", xs), new ColumnVector("f64", ys)], rows);
	},
};

/** The cells between two coordinates: where the first one starts, and how many there are. */
function cellsBetween(from: number, to: number, { min, span }: Axis, bits: number) {
	const step = span / 2 ** bits;
	const inside = (value: number) => Math.min(Math.max(value, min), min + span);
	const first = Math.floor(inside(from) / step) * step;
	const last = Math.ceil(inside(to) / step) * step;
	return { start: cellOf(first, { min, span }, bits), count: Math.floor((last - first) / step) };
}

const mostHashes = 10_000_000n;

const geohashesInBox: FunctionDefinition = {
	name: "geohashes_in_box",
	arity: 5,
	returnType(args) {
		for (let i = 0; i < 4; i++) requireArgument("geohashes_in_box", args, i, isFloat, "float");
		requireArgument("geohashes_in_box", args, 4, ({ id }) => id === "uint8" || id === "bool", "integer");
		const corners = args.slice(0, 4).map(({ type }) => type);
		if (corners.some((type) => !corners[0]!.equals(type))) {
			throw new DbError(
				"ILLEGAL_TYPE_OF_ARGUMENT",
				`Illegal type of argument of geohashes_in_box all coordinate arguments must have the same type, instead they are:${corners.map(({ name }) => name).join(", ")}.`,
			);
		}
		return new ArrayType(types.string);
	},
	execute(args, _resultType, rows) {
		const [west, south, east, north] = args.slice(0, 4).map(({ column }) => doublesOf(column));
		const precisions = (args[4]!.column.full() as ColumnVector).data as Uint8Array;
		const offsets = new Uint32Array(rows + 1);
		const hashes = new StringBuilder(rows);
		for (let row = 0; row < rows; row++) {
			offsets[row + 1] = offsets[row]!;
			if (!(east![row]! >= west![row]! && north![row]! >= south![row]!)) continue;
			const precision = readPrecision(precisions[row]!);
			const x = cellsBetween(west![row]!, east![row]!, longitudes, longitudeBits(precision));
			const y = cellsBetween(south![row]!, north![row]!, latitudes, latitudeBits(precision));
			const total = BigInt(x.count) * BigInt(y.count);
			if (total > mostHashes) {
				throw new DbError(
					"TOO_LARGE_ARRAY_SIZE",
					`geohashes_in_box would produce ${total} array elements, which is bigger than the allowed maximum of ${mostHashes}`,
				);
			}
			const [columns, lines] = total === 0n ? [1, 1] : [x.count, y.count];
			for (let i = 0; i < columns; i++) {
				for (let j = 0; j < lines; j++) {
					const start = hashes.reserve(precision);
					hashes.commit(writeHash(x.start + i, y.start + j, precision, hashes.chars, start));
				}
			}
			offsets[row + 1]! += columns * lines;
		}
		return new ColumnArray(offsets, hashes.finish());
	},
};

register(geohashEncode, geohashDecode, geohashesInBox);
