import { allocateVector, ColumnArray, ColumnString, ColumnVector } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { ArrayType, type DataType, types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import { type NumberShape, numberShape } from "../core/numbers.ts";
import { columnTypeName } from "../core/structure.ts";
import type { Argument, FunctionDefinition } from "../function.ts";
import { allocateWords, fixedRows, u64Column } from "./support.ts";

/** Functions that tell which bits of integers are set. */

function integerShape(type: DataType): NumberShape | undefined {
	const shape = numberShape(type);
	return shape && !shape.float ? shape : undefined;
}

/** The places of all bits that are set, from the lowest one. */
function positionsOf(name: string, { column, type }: Argument, maxBytes: number): { positions: Uint32Array; offsets: Uint32Array } {
	const { bytes } = integerShape(type)!;
	if (bytes > maxBytes) {
		throw new DbError("ILLEGAL_COLUMN", `Illegal column ${columnTypeName(type)} of first argument of function ${name}`);
	}
	const { data, width } = fixedRows(column.full())!;
	const rows = column.size;
	const offsets = new Uint32Array(rows + 1);
	for (let row = 0, total = 0; row < rows; row++) {
		for (let k = 0; k < width; k++) total += countBits(data[row * width + k]!);
		offsets[row + 1] = total;
	}
	const positions = new Uint32Array(offsets[rows]!);
	for (let i = 0, at = 0; i < rows * width; i++) {
		for (let word = data[i]!; word !== 0; word &= word - 1) positions[at++] = (i % width) * 32 + 31 - Math.clz32(word & -word);
	}
	return { positions, offsets };
}

function countBits(word: number): number {
	const pairs = word - ((word >>> 1) & 0x55555555);
	const nibbles = (pairs & 0x33333333) + ((pairs >>> 2) & 0x33333333);
	return Math.imul((nibbles + (nibbles >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

const bitPositions: FunctionDefinition = {
	name: "bit_positions_to_array",
	arity: 1,
	injective: true,
	dynamicResult: new ArrayType(types.uint64),
	returnType([number]) {
		if (integerShape(number!.type)) return new ArrayType(types.uint64);
		// the name and the type are swapped in Proton
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type bit_positions_to_array of argument of function ${number!.type.name}`);
	},
	execute([number]) {
		const { positions, offsets } = positionsOf("bit_positions_to_array", number!, 32);
		return new ColumnArray(offsets, u64Column(positions));
	},
};

const maskToArray: FunctionDefinition = {
	name: "bitmask_to_array",
	arity: 1,
	injective: true,
	returnType([number]) {
		if (integerShape(number!.type)) return new ArrayType(number!.type);
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${number!.type.name} of argument of function bitmask_to_array`);
	},
	execute([number]) {
		const { positions, offsets } = positionsOf("bitmask_to_array", number!, 8);
		const { kind, bytes } = integerShape(number!.type)!;
		if (bytes < 8) {
			const powers = allocateVector(kind as "i32", positions.length) as Int32Array;
			for (let i = 0; i < powers.length; i++) powers[i] = 1 << positions[i]!;
			return new ColumnArray(offsets, new ColumnVector(kind as "i32", powers));
		}
		const { column, words } = allocateWords(kind as "i64", positions.length);
		for (let i = 0; i < positions.length; i++) words[2 * i + (positions[i]! >> 5)] = 1 << (positions[i]! & 31);
		return new ColumnArray(offsets, column);
	},
};

const maskToList: FunctionDefinition = {
	name: "bitmask_to_list",
	arity: 1,
	injective: true,
	dynamicResult: types.string,
	returnType([number]) {
		if (integerShape(number!.type)) return types.string;
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Cannot format ${number!.type.name} as bitmask string`);
	},
	execute([number], _type, rows) {
		const { positions, offsets } = positionsOf("bitmask_to_list", number!, 8);
		const { bytes, signed } = integerShape(number!.type)!;
		const bits = bytes * 8;
		const powers = Array.from({ length: bits }, (_, i) => String(signed && i === bits - 1 ? -(1n << BigInt(i)) : 1n << BigInt(i)));
		return ColumnString.of(
			Array.from({ length: rows }, (_, row) =>
				Array.from(positions.subarray(offsets[row], offsets[row + 1]), (position) => powers[position]).join(","),
			),
		);
	},
};

register(bitPositions, maskToArray, maskToList);
