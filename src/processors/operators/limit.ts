import type { Column } from "../../columns/index.ts";
import type { ByteReader, ByteWriter } from "../../common/bytes.ts";
import { loadColumn, saveColumn } from "../../streaming/state-columns.ts";
import type { Chunk } from "../chunk.ts";
import type { SortDescription } from "../descriptions.ts";
import type { Operator } from "../operator.ts";
import { StatefulTransform } from "../stateful-transform.ts";

export interface LimitBehavior {
	readonly alwaysReadTillEnd: boolean;
	readonly withTies: boolean;
	readonly order: SortDescription;
}

/** `LIMIT` with an optional `OFFSET`. */
export class LimitTransform extends StatefulTransform {
	readonly name: string;
	readonly #limit: number;
	readonly #offset: number;
	readonly #readAll: boolean;
	/** Positions of the columns that ties are found by. */
	readonly #ties: readonly number[] | undefined;
	/** The last row within the limit, while more rows like it may come. */
	#last: readonly Column[] | undefined;
	#rows = 0;

	constructor(input: Operator, limit: number, offset: number, { alwaysReadTillEnd, withTies, order }: LimitBehavior, name = "Limit") {
		super(input.header, input);
		this.name = name;
		this.#limit = limit;
		this.#offset = offset;
		this.#readAll = alwaysReadTillEnd;
		if (withTies) this.#ties = order.map(({ name }) => input.header.findIndex((column) => column.name === name));
		if (limit === 0 && !alwaysReadTillEnd) this.stopAtStart();
	}

	/** Rows that came in, for `rows_before_limit_at_least`. */
	get rowsRead(): number {
		return this.#rows;
	}

	/** Whether there is nothing more to come. */
	get isFull(): boolean {
		return this.#rows >= this.#offset + this.#limit && !this.#last;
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

	protected compute(chunk: Chunk): Chunk | undefined {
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
		if (this.isFull && !this.#readAll) this.stop();
		return end > start || chunk.context ? chunk.slice(start, end) : undefined;
	}

	protected save(output: ByteWriter): void {
		output.varUInt(this.#rows);
		output.u8(this.#last ? 1 : 0);
		for (const [i, column] of (this.#last ?? []).entries()) saveColumn(output, this.header[this.#ties![i]!]!.type, column);
	}

	protected load(input: ByteReader): void {
		this.#rows = input.varUInt();
		if (input.u8() === 1) this.#last = this.#ties!.map((position) => loadColumn(input, this.header[position]!.type, 1));
	}
}

/** `OFFSET` without `LIMIT`. */
export class OffsetTransform extends StatefulTransform {
	readonly name: string;
	#skip: number;

	constructor(input: Operator, offset: number, name = "Offset") {
		super(input.header, input);
		this.name = name;
		this.#skip = offset;
	}

	protected compute(chunk: Chunk): Chunk | undefined {
		if (this.#skip === 0) return chunk;
		const start = Math.min(this.#skip, chunk.rows);
		this.#skip -= start;
		return start < chunk.rows || chunk.context ? chunk.slice(start, chunk.rows) : undefined;
	}

	protected save(output: ByteWriter): void {
		output.varUInt(this.#skip);
	}

	protected load(input: ByteReader): void {
		this.#skip = input.varUInt();
	}
}
