import { Column, type ColumnBuilder, type RowIndexes, type Value } from "./column.ts";

/**
 * Rows of another column by their numbers, which are not looked up before somebody wants them. For values that are likely to be thrown away.
 * Only steps of a query that have asked for such columns get them; {@link full} gives the usual one.
 */
export class ColumnLate extends Column {
	readonly kind = "late";
	readonly source: Column;
	/** Numbers of rows of the source, none of them negative. */
	readonly rows: Uint32Array;

	constructor(source: Column, rows: Uint32Array) {
		super();
		this.source = source;
		this.rows = rows;
	}

	get size(): number {
		return this.rows.length;
	}

	override full(): Column {
		return this.source.gather(this.rows);
	}

	get(row: number): Value {
		return this.source.get(this.rows[row]!);
	}

	slice(start: number, end: number): ColumnLate {
		return new ColumnLate(this.source, this.rows.subarray(start, end));
	}

	filter(mask: Uint8Array, count: number): ColumnLate {
		const rows = new Uint32Array(count);
		let kept = 0;
		for (let row = 0; row < this.rows.length; row++) if (mask[row] !== 0) rows[kept++] = this.rows[row]!;
		return new ColumnLate(this.source, rows);
	}

	/** The rows themselves. */
	gather(rows: RowIndexes): Column {
		return this.source.gather(Int32Array.from(rows, (row) => (row < 0 ? -1 : this.rows[row]!)));
	}

	compare(row: number, other: Column, otherRow: number, nullsLast: number): number {
		if (other instanceof ColumnLate) return this.source.compare(this.rows[row]!, other.source, other.rows[otherRow]!, nullsLast);
		return this.source.compare(this.rows[row]!, other, otherRow, nullsLast);
	}

	isDefaultAt(row: number): boolean {
		return this.source.isDefaultAt(this.rows[row]!);
	}

	/** As if all rows of the source were of the same size. */
	byteSize(): number {
		return this.source.size === 0 ? 0 : Math.round((this.source.byteSize() / this.source.size) * this.rows.length);
	}

	builder(capacity?: number): ColumnBuilder {
		return this.source.builder(capacity);
	}
}
