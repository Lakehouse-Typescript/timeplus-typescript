import type { Header } from "../../common/block.ts";
import { Chunk } from "../chunk.ts";
import type { JoinDescription } from "../descriptions.ts";
import type { Compare } from "./compare.ts";
import { joinedHeader, positionOf } from "./join.ts";
import { Joiner, type Pairs } from "./joiner.ts";
import { compareSides, SideKeys, sameKeys } from "./side-keys.ts";
import { NumberList, type RightRows } from "./right-rows.ts";

/** The rows of one side that come sorted by its keys, and where its chunks end. */
export interface SortedInput {
	readonly rows: RightRows;
	readonly ends: readonly number[];
}

/** The place in one side. Rows are looked at chunk by chunk: a key goes on in the next chunk as if it were a new one. */
class SideCursor {
	readonly #ends: readonly number[];
	readonly #isSame: (a: number, b: number) => boolean;
	#chunk = 0;
	/** The row that is next. */
	at = 0;
	/** Where the chunk with that row ends. */
	end = 0;

	constructor(ends: readonly number[], isSame: (a: number, b: number) => boolean) {
		this.#ends = ends;
		this.#isSame = isSame;
	}

	/** Whether the chunk has rows left. */
	get isValid(): boolean {
		return this.at < this.end;
	}

	/** Takes the next chunk if nothing is left of the last one. Returns false at the end. */
	fill(): boolean {
		while (!this.isValid && this.#chunk < this.#ends.length) this.end = this.#ends[this.#chunk++]!;
		return this.isValid;
	}

	/** Goes behind the rows of the chunk that have the same keys as the next one, and returns the place of that. */
	skipKey(): number {
		const start = this.at++;
		while (this.at < this.end && this.#isSame(start, this.at)) this.at++;
		return start;
	}

	hasKeyOf(row: number): boolean {
		return this.isValid && this.#isSame(row, this.at);
	}
}

/** Rows with the same keys in one chunk. */
interface Range {
	readonly start: number;
	readonly end: number;
}

/** Pairs of rows that become one chunk of the result. */
class PairList {
	#left = new NumberList();
	#right = new NumberList();

	get length(): number {
		return this.#left.length;
	}

	/** Each of the left rows with one right row. */
	addLeft(start: number, end: number, right: number): void {
		if (end - start === 1) {
			this.#left.push(start);
			this.#right.push(right);
			return;
		}
		const place = this.#left.extend(end - start);
		for (let i = 0; i < place.length; i++) place[i] = start + i;
		this.#right.extend(end - start).fill(right);
	}

	/** Each of the right rows with one left row. */
	addRight(left: number, start: number, end: number): void {
		if (end - start === 1) {
			this.addLeft(left, left + 1, start);
			return;
		}
		this.#left.extend(end - start).fill(left);
		const place = this.#right.extend(end - start);
		for (let i = 0; i < place.length; i++) place[i] = start + i;
	}

	take(): Pairs {
		const pairs = { left: this.#left.items, right: this.#right.items, count: this.length };
		[this.#left, this.#right] = [new NumberList(), new NumberList()];
		return pairs;
	}
}

interface WalkOptions {
	readonly keepsLeft: boolean;
	readonly keepsRight: boolean;
	/** The numbers that stand for no row. */
	readonly leftNone: number;
	readonly rightNone: number;
	/** Compares a row of the left side with one of the right side. */
	readonly compare: Compare;
	/** A chunk with this many rows is complete. */
	readonly limit: number;
}

/** What both kinds of joins do: chunks that lie before all that is left of the other side go as a whole. */
abstract class Walk {
	readonly left: SideCursor;
	readonly right: SideCursor;
	readonly options: WalkOptions;
	readonly pairs = new PairList();

	constructor(left: SideCursor, right: SideCursor, options: WalkOptions) {
		this.left = left;
		this.right = right;
		this.options = options;
	}

	/** Keys of the left side are not filled with those of the right side in the last pairs without a left row. */
	withoutKeys = false;

	/** Gives the rows of a key that was not complete at the end of a chunk. Returns true if there was one. */
	protected goOn?(): Generator<Pairs, boolean>;

	/** Joins the chunks up to the end of one of them. */
	protected abstract joinChunks(): void;

	#leaveLeft(): void {
		const { left, options } = this;
		if (options.keepsLeft) this.pairs.addLeft(left.at, left.end, options.rightNone);
		left.at = left.end;
	}

	#leaveRight(): void {
		const { right, options } = this;
		if (options.keepsRight) this.pairs.addRight(options.leftNone, right.at, right.end);
		right.at = right.end;
	}

	*run(): Generator<Pairs, void> {
		const { left, right, pairs, options } = this;
		const { keepsLeft, keepsRight, compare } = options;
		for (;;) {
			const [hasLeft, hasRight] = [left.fill(), right.fill()];
			this.withoutKeys = false;
			if (this.goOn && (yield* this.goOn())) continue;
			if (!hasLeft || !hasRight) {
				if (hasLeft && keepsLeft) this.#leaveLeft();
				else if (hasRight && keepsRight) this.#leaveRight();
				else return;
				yield pairs.take();
			} else if (compare(left.end - 1, right.at) < 0) {
				this.#leaveLeft();
				if (pairs.length > 0) yield pairs.take();
			} else if (compare(left.at, right.end - 1) > 0) {
				this.#leaveRight();
				if (pairs.length > 0) yield pairs.take();
			} else {
				this.joinChunks();
				if (pairs.length > 0) yield pairs.take();
			}
		}
	}
}

/** Each row with all rows that match. The rows of a key that reaches the end of a chunk are collected first, and come in chunks of their own. */
class AllWalk extends Walk {
	#open: { readonly left: Range[]; readonly right: Range[] } | undefined;

	protected override *goOn(): Generator<Pairs, boolean> {
		const { left, right, pairs, options } = this;
		const open = this.#open;
		if (!open) return false;
		if (left.hasKeyOf(open.left[0]!.start)) open.left.push({ start: left.skipKey(), end: left.at });
		if (right.hasKeyOf(open.right[0]!.start)) open.right.push({ start: right.skipKey(), end: right.at });
		if ((!left.isValid && left.fill()) || (!right.isValid && right.fill())) return true;
		this.#open = undefined;
		for (const { start, end } of open.left) {
			for (const range of open.right) {
				for (let row = range.start; row < range.end; row++) {
					pairs.addLeft(start, end, row);
					if (pairs.length >= options.limit) yield pairs.take();
				}
			}
		}
		if (pairs.length > 0) yield pairs.take();
		return true;
	}

	protected joinChunks(): void {
		const { left, right, pairs, options } = this;
		const { keepsLeft, keepsRight, leftNone, rightNone, compare, limit } = options;
		while (left.isValid && right.isValid) {
			const order = compare(left.at, right.at);
			if (order < 0) {
				const start = left.skipKey();
				if (keepsLeft) pairs.addLeft(start, left.at, rightNone);
			} else if (order > 0) {
				const start = right.skipKey();
				if (keepsRight) pairs.addRight(leftNone, start, right.at);
			} else {
				const [from, start] = [left.skipKey(), right.skipKey()];
				const fits = pairs.length + (left.at - from) * (right.at - start) <= limit;
				if (!fits || !left.isValid || !right.isValid) {
					this.#open = { left: [{ start: from, end: left.at }], right: [{ start, end: right.at }] };
					return;
				}
				for (let row = start; row < right.at; row++) pairs.addLeft(from, left.at, row);
			}
		}
	}
}

/** Each row of the side that is kept with the first one that matches, or the first rows of both sides for `INNER`. */
class AnyWalk extends Walk {
	/** Rows with the keys that the last chunks have ended with, and the row that such a key goes with. */
	#lastLeft: number | undefined;
	#lastRight: number | undefined;
	#partner: number | undefined;

	/** Rows with the last keys of the chunks before. */
	#finishKeys(): void {
		const { left, right, pairs, options } = this;
		const { keepsLeft, keepsRight, leftNone, rightNone } = options;
		if (this.#lastLeft !== undefined && left.hasKeyOf(this.#lastLeft)) {
			const start = left.skipKey();
			if (keepsLeft) pairs.addLeft(start, left.at, this.#partner ?? rightNone);
			if (left.isValid) this.#lastLeft = undefined;
		} else this.#lastLeft = undefined;
		if (this.#lastRight !== undefined && right.hasKeyOf(this.#lastRight)) {
			const start = right.skipKey();
			if (keepsRight) pairs.addRight(this.#partner ?? leftNone, start, right.at);
			if (right.isValid) this.#lastRight = undefined;
		} else this.#lastRight = undefined;
	}

	protected joinChunks(): void {
		const { left, right, pairs, options } = this;
		const { keepsLeft, keepsRight, leftNone, rightNone, compare } = options;
		this.#finishKeys();
		if (pairs.length > 0 || !left.isValid || !right.isValid) return;
		this.withoutKeys = true;
		let [leftRow, rightRow, order] = [0, 0, 0];
		while (left.isValid && right.isValid) {
			[leftRow, rightRow] = [left.at, right.at];
			order = compare(leftRow, rightRow);
			if (order < 0) {
				left.skipKey();
				if (keepsLeft) pairs.addLeft(leftRow, left.at, rightNone);
			} else if (order > 0) {
				right.skipKey();
				if (keepsRight) pairs.addRight(leftNone, rightRow, right.at);
			} else if (keepsLeft) {
				left.skipKey();
				pairs.addLeft(leftRow, left.at, rightRow);
			} else {
				right.skipKey();
				if (keepsRight) pairs.addRight(leftRow, rightRow, right.at);
				else {
					left.skipKey();
					pairs.addLeft(leftRow, leftRow + 1, rightRow);
				}
			}
		}
		this.#lastLeft = left.isValid ? undefined : left.at - 1;
		this.#lastRight = right.isValid ? undefined : right.at - 1;
		if (order !== 0) this.#partner = undefined;
		else if (!left.isValid && keepsLeft) this.#partner = rightRow;
		else this.#partner = !right.isValid && keepsRight ? leftRow : undefined;
	}
}

/**
 * `join_algorithm = 'full_sorting_merge'`: both sides come sorted by the keys, and the result is sorted by them too. Its chunks end where
 * those of Proton do, since the order of equal rows in a sorting behind the join depends on that. `limit` is `max_block_size`.
 */
export function* mergeSorted(join: JoinDescription, left: SortedInput, right: SortedInput, limit: number): Generator<Chunk, void> {
	const { kind, strictness, clauses } = join;
	const [clause] = clauses;
	const keysOf = ({ header, columns, rows }: RightRows, names: readonly string[]) =>
		new SideKeys(header, names, undefined, false).take(
			columns.map((column) => column.slice(0, rows)),
			rows,
		);
	const { header } = left.rows;
	const leftKeys = keysOf(left.rows, clause!.leftKeys);
	const rightKeys = keysOf(right.rows, clause!.rightKeys);
	// Proton compares columns with dictionaries as they are
	const nullsMatch = clause!.leftKeys.map((name) => header[positionOf(header, name)]!.type.id === "low_cardinality");
	const options: WalkOptions = {
		keepsLeft: kind === "left" || kind === "full",
		keepsRight: kind === "right" || kind === "full",
		leftNone: left.rows.rows,
		rightNone: right.rows.rows,
		compare: compareSides(leftKeys, rightKeys, nullsMatch),
		limit,
	};
	const cursors = [new SideCursor(left.ends, sameKeys(leftKeys)), new SideCursor(right.ends, sameKeys(rightKeys))] as const;
	const walk = new (strictness === "all" ? AllWalk : AnyWalk)(...cursors, options);
	const [joiner, plain] = [join, { ...join, leftKeysFromRight: [] }].map((one) => new Joiner(right.rows, one, header, true));
	const chunk = new Chunk(left.rows.columns, options.leftNone + 1);
	for (const part of walk.run()) yield (walk.withoutKeys ? plain! : joiner!).combine(chunk, part, options.leftNone);
}

/** The columns of the left side with the types that they have in the result. */
export function joinedLeftHeader(left: Header, join: JoinDescription): Header {
	return joinedHeader(left, join).slice(0, left.length);
}
