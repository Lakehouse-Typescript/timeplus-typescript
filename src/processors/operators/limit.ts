import type { Column } from "../../columns/index.ts";
import type { Chunk } from "../chunk.ts";
import type { SortDescription } from "../descriptions.ts";
import { type Operator, Transform } from "../operator.ts";

export interface LimitBehavior {
	readonly alwaysReadTillEnd: boolean;
	readonly withTies: boolean;
	readonly order: SortDescription;
}

/** `LIMIT` with an optional `OFFSET`. */
export class LimitTransform extends Transform {
	readonly name = "Limit";
	readonly #limit: number;
	readonly #offset: number;
	readonly #readAll: boolean;
	/** Positions of the columns that ties are found by. */
	readonly #ties: readonly number[] | undefined;
	/** The last row within the limit, while more rows like it may come. */
	#last: readonly Column[] | undefined;
	#rows = 0;

	constructor(input: Operator, limit: number, offset: number, { alwaysReadTillEnd, withTies, order }: LimitBehavior) {
		super(input.header, input);
		this.#limit = limit;
		this.#offset = offset;
		this.#readAll = alwaysReadTillEnd;
		if (withTies) this.#ties = order.map(({ name }) => input.header.findIndex((column) => column.name === name));
		if (limit === 0 && !alwaysReadTillEnd) this.stop();
	}

	/** Rows that came in, for `rows_before_limit_at_least`. */
	get rowsRead(): number {
		return this.#rows;
	}

	#equalToLast(chunk: Chunk, row: number): boolean {
		return this.#ties!.every((position, i) => chunk.columns[position]!.compare(row, this.#last![i]!, 0, 1) === 0);
	}

	/** Moves `end` behind the rows that are equal to the last one. */
	#withTies(chunk: Chunk, end: number): number {
		let row = end;
		while (row < chunk.rows && this.#equalToLast(chunk, row)) row++;
		if (row < chunk.rows) this.#last = undefined;
		return row;
	}

	protected transform(chunk: Chunk): Chunk | undefined {
		const before = this.#rows;
		this.#rows += chunk.rows;
		const { rows } = chunk;
		let start = 0;
		let end = 0;
		const last = this.#offset + this.#limit;
		if (this.#last) end = this.#withTies(chunk, 0);
		else if (before < last) {
			start = Math.min(Math.max(this.#offset - before, 0), rows);
			end = Math.max(Math.min(last - before, rows), start);
			if (this.#ties && end > start && before + end >= last) {
				this.#last = this.#ties.map((position) => chunk.columns[position]!.slice(end - 1, end));
				end = this.#withTies(chunk, end);
			}
		}
		if (this.#rows >= last && !this.#last && !this.#readAll) this.stop();
		return end > start || chunk.context ? chunk.slice(start, end) : undefined;
	}
}

/** `OFFSET` without `LIMIT`. */
export class OffsetTransform extends Transform {
	readonly name = "Offset";
	#skip: number;

	constructor(input: Operator, offset: number) {
		super(input.header, input);
		this.#skip = offset;
	}

	protected transform(chunk: Chunk): Chunk | undefined {
		if (this.#skip === 0) return chunk;
		const start = Math.min(this.#skip, chunk.rows);
		this.#skip -= start;
		return start < chunk.rows || chunk.context ? chunk.slice(start, chunk.rows) : undefined;
	}
}
