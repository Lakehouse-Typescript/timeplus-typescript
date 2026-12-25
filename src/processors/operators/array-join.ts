import { type Column, type ColumnArray, ColumnArray as Arrays, type ColumnMap } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { Chunk } from "../chunk.ts";
import { type Operator, Transform } from "../operator.ts";

function arrayOf(column: Column, name: string): ColumnArray {
	const full = column.full();
	if (full.kind === "map") return (full as ColumnMap).nested;
	if (full.kind !== "array") throw new DbError("TYPE_MISMATCH", `ARRAY JOIN of not array or map: ${name}`);
	return full as ColumnArray;
}

function sameOffsets(a: Uint32Array, b: Uint32Array): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	const shift = b[0]! - a[0]!;
	for (let i = 1; i < a.length; i++) if (b[i]! - a[i]! !== shift) return false;
	return true;
}

/** Arrays that are cut or filled up with default values to the lengths that `offsets` gives. */
function resized(array: ColumnArray, offsets: Uint32Array): ColumnArray {
	if (sameOffsets(array.offsets, offsets)) return array;
	const rows = new Int32Array(offsets[offsets.length - 1]!).fill(-1);
	for (let i = 0; i < array.size; i++) {
		const start = array.offsets[i]!;
		const length = Math.min(array.offsets[i + 1]! - start, offsets[i + 1]! - offsets[i]!);
		for (let k = 0; k < length; k++) rows[offsets[i]! + k] = start + k;
	}
	return new Arrays(offsets, array.data.gather(rows));
}

/** Makes a row for each element of the arrays. */
export class ArrayJoinTransform extends Transform {
	readonly name = "ArrayJoinTransform";
	/** Positions of the arrays, in the order of their names. */
	readonly #positions: readonly number[];
	readonly #left: boolean;
	readonly #unaligned: boolean;

	constructor(input: Operator, header: Header, columns: readonly string[], left: boolean, unaligned: boolean) {
		super(header, input);
		this.#positions = columns.map((name) => input.header.findIndex((column) => column.name === name));
		this.#left = left;
		this.#unaligned = unaligned;
	}

	#arrays(columns: readonly Column[], rows: number): ColumnArray[] {
		const arrays = this.#positions.map((position) => arrayOf(columns[position]!, this.header[position]!.name));
		const shortest = this.#left ? 1 : 0;
		if (!this.#unaligned) {
			const { offsets } = arrays[0]!;
			if (arrays.some((array) => !sameOffsets(offsets, array.offsets))) {
				throw new DbError("SIZES_OF_ARRAYS_DOESNT_MATCH", "Sizes of ARRAY-JOIN-ed arrays do not match");
			}
			if (!this.#left) return arrays;
		}
		const offsets = new Uint32Array(rows + 1);
		for (let i = 0; i < rows; i++) {
			let length = shortest;
			for (const array of arrays) length = Math.max(length, array.offsets[i + 1]! - array.offsets[i]!);
			offsets[i + 1] = offsets[i]! + length;
		}
		return arrays.map((array) => resized(array, offsets));
	}

	protected transform(chunk: Chunk): Chunk {
		const arrays = this.#arrays(chunk.columns, chunk.rows);
		const { offsets } = arrays[0]!;
		const total = offsets[chunk.rows]! - offsets[0]!;
		const columns = chunk.columns.map((column, i) => {
			const array = arrays[this.#positions.indexOf(i)];
			if (array) return array.data.slice(array.offsets[0]!, array.offsets[chunk.rows]!);
			return column.isConst ? column.gather(new Uint32Array(total)) : column.replicate(offsets);
		});
		return chunk.with(columns, total);
	}

	override totals(): Chunk | undefined {
		const totals = this.input.totals();
		return totals && this.transform(totals);
	}

	override extremes(): Chunk | undefined {
		const extremes = this.input.extremes();
		return extremes && this.transform(extremes);
	}
}
