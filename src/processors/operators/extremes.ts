import {
	type Column,
	ColumnAggregateState,
	type ColumnArray,
	type ColumnLowCardinality,
	ColumnMap,
	ColumnNullable,
	ColumnTuple,
	type ColumnVector,
} from "../../columns/index.ts";
import { Chunk } from "../chunk.ts";
import { type Operator, Transform } from "../operator.ts";

function pick(column: Column, low: number, high: number): Column {
	return column.gather(Int32Array.of(low, high));
}

/** The least and the greatest value of a column that has at least one row. Null and nan count only if there is nothing else. */
function extremesOf(column: Column): Column {
	switch (column.kind) {
		case "const":
			return column.gather(new Uint32Array(2));
		case "low_cardinality":
			return extremesOf((column as ColumnLowCardinality).decode());
		case "tuple":
			return new ColumnTuple((column as ColumnTuple).elements.map(extremesOf), 2);
		case "map":
			return new ColumnMap(extremesOf((column as ColumnMap).nested) as ColumnArray);
		case "variant":
		case "dynamic":
		case "nothing":
			return pick(column, -1, -1);
		case "aggregate_state": {
			const { create } = column as ColumnAggregateState;
			return new ColumnAggregateState([create(), create()], create);
		}
		case "nullable": {
			const { nested, nulls } = column as ColumnNullable;
			const mask = nulls.map((isNull) => 1 - isNull);
			let count = 0;
			for (const kept of mask) count += kept;
			return count === 0 ? pick(column, -1, -1) : new ColumnNullable(extremesOf(nested.filter(mask, count)), new Uint8Array(2));
		}
		case "f32":
		case "f64": {
			const data = (column as ColumnVector).data as Float64Array;
			let low = -1;
			let high = -1;
			for (let i = 0; i < data.length; i++) {
				const value = data[i]!;
				if (Number.isNaN(value)) continue;
				if (low < 0) {
					low = i;
					high = i;
				} else if (value < data[low]!) low = i;
				else if (value > data[high]!) high = i;
			}
			return pick(column, Math.max(low, 0), Math.max(high, 0));
		}
		default: {
			let low = 0;
			let high = 0;
			for (let i = 1; i < column.size; i++) {
				if (column.compare(i, column, low, 1) < 0) low = i;
				else if (column.compare(i, column, high, -1) > 0) high = i;
			}
			return pick(column, low, high);
		}
	}
}

/** Keeps the least and the greatest value of each column. */
export class Extremes {
	#columns: Column[] | undefined;

	add(columns: readonly Column[]): void {
		const found = columns.map(extremesOf);
		const known = this.#columns;
		if (!known) {
			this.#columns = found;
			return;
		}
		this.#columns = known.map((column, i) => {
			const next = found[i]!;
			if (column.isConst || column.kind === "aggregate_state") return column;
			const plain = next.full();
			const low = plain.compare(0, column, 0, 1) < 0 ? plain : column;
			const high = plain.compare(1, column, 1, 1) > 0 ? plain : column;
			if (low === high) return low;
			const builder = column.builder(2);
			builder.appendFrom(low, 0);
			builder.appendFrom(high, 1);
			return builder.finish();
		});
	}

	chunk(): Chunk | undefined {
		return this.#columns && new Chunk(this.#columns, 2);
	}
}

/** Finds the least and the greatest value of each column, for the setting `extremes`. */
export class ExtremesTransform extends Transform {
	readonly name = "ExtremesTransform";
	readonly #extremes = new Extremes();

	constructor(input: Operator) {
		super(input.header, input);
	}

	protected transform(chunk: Chunk): Chunk {
		if (chunk.rows > 0) this.#extremes.add(chunk.columns);
		return chunk;
	}

	override extremes(): Chunk | undefined {
		return this.#extremes.chunk();
	}
}
