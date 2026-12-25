import { Column, type ColumnBuilder, type Value } from "../columns/index.ts";
import { DbError } from "../common/errors.ts";
import type { PlanStep } from "./plan.ts";

/** Takes the rows of a subquery on the right side of `IN`, or of anything else that must be read before the query goes on. */
export interface SetTarget {
	/** Name of the set in `EXPLAIN actions = 1`. */
	readonly key: string;
	/** All rows are there. */
	readonly ready: boolean;
	/** Returns false if no more rows are wanted, for `set_overflow_mode = 'break'`. */
	insert(columns: readonly Column[], rows: number): boolean;
	/** Called after the last row. */
	finish(): void;
	/** Memory for the rows so far. */
	readonly heldBytes?: number;
}

/** A set that is made when it is needed. */
export interface FutureSet {
	readonly target: SetTarget;
	/** The subquery that fills the set, or nothing if the set is there already. */
	plan(): PlanStep | undefined;
}

/** The right side of `IN` as functions see it. */
export interface RowSet {
	readonly ready: boolean;
	/** Number of rows without duplicates. */
	readonly size: number;
	/** 1 for each row that the set has. */
	contains(columns: readonly Column[], rows: number): Uint8Array;
}

/** Stands in expressions for the right side of `IN`: the same set in all rows. */
export class ColumnSet extends Column {
	readonly kind = "set";
	readonly set: RowSet;
	readonly size: number;
	/** The set comes from a subquery and is filled while the query runs. */
	readonly future: boolean;

	constructor(set: RowSet, size = 1, future = false) {
		super();
		this.set = set;
		this.size = size;
		this.future = future;
	}

	get(): Value {
		throw new DbError("NOT_IMPLEMENTED", "Cannot get value from set");
	}

	#sized(size: number): ColumnSet {
		return new ColumnSet(this.set, size, this.future);
	}

	slice(start: number, end: number): ColumnSet {
		return this.#sized(end - start);
	}

	filter(_mask: Uint8Array, count: number): ColumnSet {
		return this.#sized(count);
	}

	gather(rows: { readonly length: number }): ColumnSet {
		return this.#sized(rows.length);
	}

	compare(): number {
		return 0;
	}

	builder(): ColumnBuilder {
		throw new DbError("NOT_IMPLEMENTED", "Cannot build a column of sets");
	}

	isDefaultAt(): boolean {
		return false;
	}

	byteSize(): number {
		return 0;
	}
}
