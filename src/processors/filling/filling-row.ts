import type { Column } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { type FillColumn, type FillValue, isLess } from "./fill-column.ts";

function lesser(a: FillValue, b: FillValue, direction: 1 | -1): FillValue {
	if (a === undefined) return b;
	if (b === undefined) return a;
	return isLess(a, b, direction) ? a : b;
}

const isSame = Object.is as (a: FillValue, b: FillValue) => boolean;

/** The values of the columns with `WITH FILL` in one row, and the ways to the next row. */
export class FillingRow {
	readonly values: FillValue[];
	/** The values that come from `FROM` or `TO`. */
	readonly #isGiven: boolean[];
	/** Where to stop, for each column. */
	readonly #bounds: FillValue[];
	readonly #columns: readonly FillColumn[];
	/** The row has moved on, and nobody has taken it yet. */
	isChanged = false;

	constructor(columns: readonly FillColumn[]) {
		this.#columns = columns;
		this.values = columns.map(() => undefined);
		this.#isGiven = columns.map(() => false);
		this.#bounds = columns.map(({ to }) => to);
	}

	get isNull(): boolean {
		return this.values.every((value) => value === undefined);
	}

	/** Compares rows by the first column in which both have different values. */
	isBefore({ values }: FillingRow): boolean {
		for (const [i, value] of this.values.entries()) {
			if (value === undefined || values[i] === undefined || isSame(value, values[i])) continue;
			return isLess(value, values[i], this.#columns[i]!.direction);
		}
		return false;
	}

	get hasBounds(): boolean {
		return this.#bounds.some((bound) => bound !== undefined);
	}

	get isWithinBounds(): boolean {
		const i = this.values.findIndex((value, column) => value !== undefined && this.#bounds[column] !== undefined);
		return i < 0 || this.#isWithin(i, this.values[i]);
	}

	/** True if a value comes before the bound of its column. */
	#isWithin(i: number, value: FillValue): boolean {
		return isLess(value, this.#bounds[i], this.#columns[i]!.direction);
	}

	/** Sets a value. It is `isGiven` if it was written in the query. */
	set(i: number, value: FillValue, isGiven = false): void {
		this.values[i] = value;
		this.#isGiven[i] = isGiven;
	}

	/** Sets the columns from `start` on to the values of `FROM`. */
	startAt(start: number): void {
		for (let i = start; i < this.values.length; i++) this.set(i, this.#columns[i]!.from, true);
	}

	#step(i: number): number | bigint {
		if (this.#isGiven[i] && this.#columns[i]!.needsOwnValues) {
			throw new DbError("BAD_GET", "Bad get: has int64, requested UInt64");
		}
		return this.#columns[i]!.step(this.values[i]!, 1);
	}

	/** Bounds the columns with `STALENESS` by the values of a row. */
	bindTo(columns: readonly Column[], row: number): void {
		for (const [i, column] of this.#columns.entries()) {
			if (!column.hasStaleness) continue;
			const value = column.read(columns[i]!, row);
			this.#bounds[i] = lesser(column.to, value === undefined ? undefined : column.staleAt(value), column.direction);
		}
	}

	/** Goes on to the next row before `goal`. False if there is none. */
	next({ values: goal }: FillingRow): boolean {
		const { values } = this;
		const bounds = this.#bounds;
		const columns = this.#columns;
		const count = values.length;
		let first = 0;
		for (; first < count; first++) {
			if (values[first] === undefined) continue;
			const border = lesser(bounds[first], goal[first], columns[first]!.direction);
			if (border !== undefined && !isSame(values[first], border)) break;
		}
		if (first === count) return false;
		const { direction } = columns[first]!;
		const value = values[first]!;
		if (isLess(goal[first], value, direction)) return false;
		if (bounds[first] !== undefined && !this.#isWithin(first, value)) return false;

		// The columns behind it go up to their own bounds before this one moves.
		for (let i = count - 1; i > first; i--) {
			if (values[i] === undefined || bounds[i] === undefined) continue;
			const next = this.#step(i);
			if (!this.#isWithin(i, next)) continue;
			values[i] = next;
			this.startAt(i + 1);
			this.isChanged = true;
			return true;
		}

		const next = this.#step(first);
		if (isLess(goal[first], next, direction)) return false;
		if (bounds[first] !== undefined && !this.#isWithin(first, next)) return false;
		values[first] = next;
		this.isChanged = true;
		if (isSame(next, goal[first])) return this.#startBehind(first, goal);
		this.startAt(first + 1);
		return true;
	}

	/** The columns up to `first` have reached `goal`: starts the others again. False if they are not before it. */
	#startBehind(first: number, goal: readonly FillValue[]): boolean {
		let isBefore = false;
		for (let i = first + 1; i < this.values.length; i++) {
			const { from, direction } = this.#columns[i]!;
			const value = from ?? goal[i];
			this.set(i, value, from !== undefined);
			isBefore ||=
				(goal[i] === undefined || isLess(value, goal[i], direction)) && (this.#bounds[i] === undefined || this.#isWithin(i, value));
		}
		return isBefore;
	}

	/** Jumps over the steps before `goal`, which are too far from the row before. True if there are rows to make at the end of the jump. */
	jump({ values: goal }: FillingRow): boolean {
		for (let i = 0; i < this.values.length; i++) {
			const value = this.values[i];
			if (value === undefined || goal[i] === undefined || isSame(value, goal[i])) continue;
			if (isLess(goal[i], value, this.#columns[i]!.direction)) return false;
			const landed = this.#lastStepTo(i, value, goal[i]!);
			this.values[i] = landed;
			if (isSame(landed, goal[i])) {
				this.isChanged = true;
				return this.#startBehind(i, goal);
			}
			for (let next = i + 1; next < this.values.length; next++) this.set(next, this.#columns[next]!.to, true);
			this.isChanged = false;
			return false;
		}
		return false;
	}

	/** The last value that is not behind `goal`, or what Proton takes for it. */
	#lastStepTo(i: number, start: number | bigint, goal: number | bigint): number | bigint {
		const { step, wraps } = this.#columns[i]!;
		this.#step(i);
		// Proton looks at the direction of the first column here.
		const { direction } = this.#columns[0]!;
		let value = start;
		let length = 1;
		for (let tries = 0; tries < 100 && length !== 0; tries++) {
			const next = step(value, length);
			const isWrapped = wraps && !this.#isGiven[i] && next < 0;
			// The very large value counts as one before `goal`, and with the lengths that follow Proton goes once around the 64 bits.
			if (isWrapped && direction < 0) return step(value, -length);
			if (isWrapped || isLess(goal, next, direction)) {
				length = Math.trunc(length / 2);
				if (length < 0) break;
			} else {
				value = next;
				// The length can get negative here, and then 0.
				length = (length * 2) | 0;
			}
		}
		return value;
	}
}
