import { type Column, ColumnLowCardinality, ColumnNullable, ColumnVector } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import { removeLowCardinality, types } from "../../types/index.ts";
import { Chunk } from "../chunk.ts";
import type { JoinDescription, SizeLimits, SortDescription } from "../descriptions.ts";
import { mergeRuns, mergeRunsUnordered, SortKeys } from "../sort/merge-runs.ts";
import { sortPermutation } from "../sort/permutation.ts";
import { type Compare, comparison } from "./compare.ts";
import { type JoinProbe, type JoinSide, joinedHeader, positionOf } from "./join.ts";
import { Joiner, type Pairs } from "./joiner.ts";
import { failedRows } from "./keys.ts";
import { NumberList, RightRows } from "./right-rows.ts";

/** Rows of one side, sorted by the keys of the join. */
interface SortedSide {
	/** Without dictionaries. */
	readonly keys: readonly Column[];
	/** The rows from the least key to the greatest. Rows with a null in some key come after those that have the same keys before it. */
	readonly order: Uint32Array;
}

interface MergeOptions {
	/** Each row comes with all rows that match, otherwise only with the first one. */
	readonly all: boolean;
	/** Only the first row of each side comes from rows with the same key. */
	readonly once?: boolean;
	/** All rows of the right side come, each with the first of the left side. */
	readonly eachRight?: boolean;
	/** Rows of the left side without a match come with this number of a right row. */
	readonly rightNone?: number | undefined;
	/** The same for rows of the right side. */
	readonly leftNone?: number | undefined;
	/** Rows after which a part of the result ends. */
	readonly limit: number;
	/** Called when a part of the result ends within the rows of one key, for {@link PartialMergeSide}. */
	readonly onCut?: () => void;
	/** For rows of the left side that come sorted: where their chunks end. Each chunk goes through the rows of a key on its own. */
	readonly leftEnds?: readonly number[];
	/** The keys in which a null is the same as another null. */
	readonly nullsMatch?: readonly boolean[];
	/** Marks rows of the right side that have a match. */
	readonly used?: Uint8Array | undefined;
}

/** Compares keys of two sides. A null is greater than everything else and the same as another null only where `nullsMatch` says so. */
function compareSides(left: readonly Column[], right: readonly Column[], nullsMatch: readonly boolean[]): Compare {
	const parts = left.map((leftKey, i) => {
		const rightKey = right[i]!;
		const [leftNulls, leftValues] = leftKey instanceof ColumnNullable ? [leftKey.nulls, leftKey.nested] : [undefined, leftKey];
		const [rightNulls, rightValues] = rightKey instanceof ColumnNullable ? [rightKey.nulls, rightKey.nested] : [undefined, rightKey];
		const compare = comparison(leftValues, rightValues);
		if (!leftNulls && !rightNulls) return compare;
		return (a: number, b: number): number => {
			if (leftNulls?.[a]) return nullsMatch[i] && rightNulls?.[b] ? 0 : 1;
			return rightNulls?.[b] ? -1 : compare(a, b);
		};
	});
	if (parts.length === 1) return parts[0]!;
	return (a, b) => {
		for (const part of parts) {
			const result = part(a, b);
			if (result !== 0) return result;
		}
		return 0;
	};
}

/** Tells whether two rows of one side have the same keys. */
function sameKeys(keys: readonly Column[]): (a: number, b: number) => boolean {
	const parts = keys.map((key) => {
		const [nulls, values] = key instanceof ColumnNullable ? [key.nulls, key.nested] : [undefined, key];
		const compare = comparison(values, values);
		if (!nulls) return (a: number, b: number): boolean => compare(a, b) === 0;
		return (a: number, b: number): boolean => (nulls[a] || nulls[b] ? nulls[a] === nulls[b] : compare(a, b) === 0);
	});
	return (a, b) => parts.every((part) => part(a, b));
}

/** Rows in each sorted block that Proton makes of the right side: `partial_merge_join_rows_in_right_blocks`. */
const RIGHT_BLOCK = 65536;

/** Walks through both sides at the same time and gives the pairs of rows with equal keys. */
function* mergePairs(left: SortedSide, right: SortedSide, options: MergeOptions): Generator<Pairs, void> {
	const { all, once, eachRight, rightNone, leftNone, limit, used, onCut, leftEnds, nullsMatch = [] } = options;
	const compare = compareSides(left.keys, right.keys, nullsMatch);
	const [sameLeft, sameRight] = [sameKeys(left.keys), sameKeys(right.keys)];
	const [leftOrder, rightOrder] = [left.order, right.order];
	let [leftRows, rightRows] = [new NumberList(), new NumberList()];
	const add = (leftRow: number, rightRow: number): void => {
		leftRows.push(leftRow);
		rightRows.push(rightRow);
	};
	const take = (): Pairs => {
		const pairs = { left: leftRows.items, right: rightRows.items, count: leftRows.length };
		[leftRows, rightRows] = [new NumberList(), new NumberList()];
		return pairs;
	};
	/** Puts each of the left rows `[from, to)` together with each of the right rows `[start, end)`. */
	const addAll = (from: number, to: number, start: number, end: number): void => {
		const rows = leftOrder.subarray(from, to);
		if (rows.length < 16) for (let at = start; at < end; at++) for (const row of rows) add(row, rightOrder[at]!);
		else
			for (let at = start; at < end; at++) {
				leftRows.extend(rows.length).set(rows);
				rightRows.extend(rows.length).fill(rightOrder[at]!);
			}
	};
	let i = 0;
	let j = 0;
	let chunk = 0;
	/** The rows of the right side from `j` to here have the same keys. */
	let sameUntil = 0;
	while (i < leftOrder.length && j < rightOrder.length) {
		if (!onCut && leftRows.length > limit) yield take();
		const [leftRow, rightRow] = [leftOrder[i]!, rightOrder[j]!];
		const order = compare(leftRow, rightRow);
		if (order < 0) {
			if (rightNone !== undefined) add(leftRow, rightNone);
			i++;
			continue;
		}
		if (order > 0) {
			if (leftNone !== undefined) add(leftNone, rightRow);
			j++;
			continue;
		}
		let leftEnd = i + 1;
		while (leftEnd < leftOrder.length && sameLeft(leftRow, leftOrder[leftEnd]!)) leftEnd++;
		const most = onCut && all ? Math.min((Math.floor(j / RIGHT_BLOCK) + 1) * RIGHT_BLOCK, rightOrder.length) : rightOrder.length;
		let rightEnd = Math.max(j + 1, sameUntil);
		while (rightEnd < most && sameRight(rightRow, rightOrder[rightEnd]!)) rightEnd++;
		sameUntil = rightEnd;
		if (onCut && all) {
			const [size, left] = [leftEnd - i, Math.max(limit - leftRows.length, 0)];
			const isCut = size * (rightEnd - j) > left;
			if (isCut) rightEnd = j + Math.max(Math.floor(left / size), 1);
			addAll(i, leftEnd, j, rightEnd);
			if (used) for (let at = j; at < rightEnd; at++) used[rightOrder[at]!] = 1;
			j = rightEnd;
			if (j === rightOrder.length || !sameRight(rightRow, rightOrder[j]!)) i = leftEnd;
			if (isCut) {
				yield take();
				onCut();
			}
			continue;
		}
		if (once) add(leftRow, rightRow);
		else if (eachRight) for (let at = j; at < rightEnd; at++) add(leftRow, rightOrder[at]!);
		else if (!all) addAll(i, leftEnd, j, j + 1);
		else {
			for (let from = i; from < leftEnd; ) {
				while (leftEnds && leftEnds[chunk]! <= from) chunk++;
				const to = Math.min(leftEnds?.[chunk] ?? leftEnd, leftEnd);
				for (let at = j; at < rightEnd; at++) {
					addAll(from, to, at, at + 1);
					if (leftRows.length > limit) yield take();
				}
				from = to;
			}
		}
		if (used) for (let at = j; at < rightEnd; at++) used[rightOrder[at]!] = 1;
		i = leftEnd;
		j = rightEnd;
	}
	if (rightNone !== undefined) for (; i < leftOrder.length; i++) add(leftOrder[i]!, rightNone);
	if (leftNone !== undefined) for (; j < rightOrder.length; j++) add(leftNone, rightOrder[j]!);
	if (leftRows.length > 0) yield take();
}

/** Finds the keys of a side in its columns. A condition of `ON` counts as a first key that is null where it does not hold. */
class SideKeys {
	readonly #positions: readonly number[];
	readonly #condition: number;
	readonly sorting: SortKeys;

	constructor(header: Header, keys: readonly string[], condition: string | undefined, hasCondition: boolean) {
		this.#positions = keys.map((name) => positionOf(header, name));
		this.#condition = condition ? positionOf(header, condition) : hasCondition ? header.length : -1;
		const own = keys.map((_, i) => ({ name: String(i), type: removeLowCardinality(header[this.#positions[i]!]!.type) }));
		const all = this.#condition < 0 ? own : [{ name: "", type: types.uint8 }, ...own];
		const order: SortDescription = all.map(({ name }) => ({ name, direction: 1, nullsDirection: 1 }));
		this.sorting = new SortKeys(order, all);
	}

	of(columns: readonly Column[], rows: number): Column[] {
		const keys = this.#positions.map((position) => {
			const full = columns[position]!.full();
			return full instanceof ColumnLowCardinality ? full.decode() : full;
		});
		if (this.#condition < 0) return keys;
		const failed = failedRows(columns[this.#condition], rows) ?? new Uint8Array(rows);
		return [new ColumnNullable(new ColumnVector("u8", new Uint8Array(rows).fill(1)), failed), ...keys];
	}

	sort(keys: readonly Column[], rows: number): Uint32Array {
		return sortPermutation(this.sorting.of(keys), rows) ?? Uint32Array.from({ length: rows }, (_, row) => row);
	}
}

/** `join_algorithm = 'partial_merge'`: the right side is sorted as a whole, the left one chunk by chunk. */
export class PartialMergeSide implements JoinSide {
	readonly rows: RightRows;
	readonly #keys: SideKeys;
	readonly #ends: number[] = [];
	readonly #limits: SizeLimits;
	#sorted: SortedSide | undefined;
	totals: Chunk | undefined;

	/** `limits` tell from which size on Proton would put rows on disk. */
	constructor(join: JoinDescription, right: Header, limits = join.limits) {
		this.rows = new RightRows(right);
		this.#limits = limits;
		const [clause] = join.clauses;
		const hasCondition = !!(clause!.leftCondition || clause!.rightCondition);
		this.#keys = new SideKeys(right, clause!.rightKeys, clause!.rightCondition, hasCondition);
	}

	get totalsHeader(): Header {
		return this.rows.header;
	}

	get empty(): boolean {
		return this.rows.rows === 0;
	}

	/** Bytes of the rows, which are there twice while they are merged. Proton puts them on disk if the join has limits. */
	get byteSize(): number {
		const { rows, byteSize } = this.rows;
		const { maxRows, maxBytes } = this.#limits;
		const most = Math.min(
			maxBytes || Number.POSITIVE_INFINITY,
			maxRows && rows > 0 ? (byteSize / rows) * maxRows : Number.POSITIVE_INFINITY,
		);
		return byteSize > most ? most : 2 * byteSize;
	}

	add(columns: readonly Column[], rows: number): boolean {
		if (rows === 0) return true;
		const full = columns.map((column) => column.full());
		const order = this.#keys.sort(this.#keys.of(full, rows), rows);
		this.rows.add(
			full.map((column) => column.gather(order)),
			rows,
		);
		this.#ends.push(this.rows.rows);
		return true;
	}

	get sorted(): SortedSide {
		if (!this.#sorted) {
			const { rows } = this.rows;
			const keys = this.#keys.of(
				this.rows.columns.map((column) => column.slice(0, rows)),
				rows,
			);
			const { sorting } = this.#keys;
			const merging = (sorting.unordered ? mergeRunsUnordered : mergeRuns)(sorting.of(keys), this.#ends, 0);
			let step = merging.next();
			while (!step.done) step = merging.next();
			this.#sorted = { keys, order: step.value };
		}
		return this.#sorted;
	}

	probe(join: JoinDescription, left: Header): JoinProbe {
		return new PartialMergeProbe(this, join, left);
	}
}

class PartialMergeProbe implements JoinProbe {
	readonly #side: PartialMergeSide;
	readonly #joiner: Joiner;
	readonly #join: JoinDescription;
	readonly #keys: SideKeys;
	readonly #used: Uint8Array | undefined;

	constructor(side: PartialMergeSide, join: JoinDescription, left: Header) {
		this.#side = side;
		this.#join = join;
		this.#joiner = new Joiner(side.rows, join, left, true);
		const [clause] = join.clauses;
		const hasCondition = !!(clause!.leftCondition || clause!.rightCondition);
		this.#keys = new SideKeys(left, clause!.leftKeys, clause!.leftCondition, hasCondition);
		if (join.kind === "right" || join.kind === "full") this.#used = new Uint8Array(side.rows.rows);
	}

	*join(chunk: Chunk): Iterable<Chunk> {
		const { kind, strictness, maxBlockSize } = this.#join;
		const keys = this.#keys.of(chunk.columns, chunk.rows);
		const left = { keys, order: this.#keys.sort(keys, chunk.rows) };
		/** Proton sorts the rest of a chunk again before it goes on, and rows with the same key may change places then. */
		const onCut = (): void => {
			const again = this.#keys.sort(
				keys.map((key) => key.gather(left.order)),
				chunk.rows,
			);
			left.order.set(again.map((at) => left.order[at]!));
		};
		const keepsLeft = kind === "full" || (kind === "left" && strictness !== "semi");
		const pairs = mergePairs(left, this.#side.sorted, {
			all: strictness === "all",
			rightNone: keepsLeft ? this.#side.rows.rows : undefined,
			limit: maxBlockSize || Number.POSITIVE_INFINITY,
			used: this.#used,
			onCut,
		});
		let given = false;
		for (const part of pairs) {
			given = true;
			yield this.#joiner.combine(chunk, part);
		}
		if (!given && chunk.context) yield this.#joiner.combine(chunk, { left: new Uint32Array(0), right: new Uint32Array(0), count: 0 });
	}

	*unmatched(): Iterable<Chunk> {
		const used = this.#used;
		if (!used) return;
		const rows = this.#side.sorted.order.filter((row) => used[row] === 0);
		const size = this.#join.maxBlockSize || rows.length;
		for (let at = 0; at < rows.length; at += size) yield this.#joiner.alone(rows.subarray(at, at + size));
	}
}

/** `join_algorithm = 'full_sorting_merge'`: both sides come sorted by the keys, and the result is sorted by them too. */
export function* mergeSorted(
	join: JoinDescription,
	left: RightRows,
	right: RightRows,
	leftEnds: readonly number[],
): Generator<Chunk, void> {
	const { kind, strictness, clauses, maxBlockSize } = join;
	const [clause] = clauses;
	const side = ({ header, columns, rows }: RightRows, names: readonly string[]): SortedSide => {
		const cut = columns.map((column) => column.slice(0, rows));
		return {
			keys: new SideKeys(header, names, undefined, false).of(cut, rows),
			order: Uint32Array.from({ length: rows }, (_, row) => row),
		};
	};
	const pairs = mergePairs(side(left, clause!.leftKeys), side(right, clause!.rightKeys), {
		all: strictness === "all",
		once: strictness === "any" && kind === "inner",
		eachRight: strictness === "any" && kind === "right",
		rightNone: kind === "left" || kind === "full" ? right.rows : undefined,
		leftNone: kind === "right" || kind === "full" ? left.rows : undefined,
		leftEnds,
		// Proton compares columns with dictionaries as they are
		nullsMatch: clause!.leftKeys.map((name) => left.header[positionOf(left.header, name)]!.type.id === "low_cardinality"),
		limit: maxBlockSize || Number.POSITIVE_INFINITY,
	});
	const joiner = new Joiner(right, join, left.header, true);
	const chunk = new Chunk(left.columns, left.rows + 1);
	for (const part of pairs) yield joiner.combine(chunk, part, left.rows);
}

/** The columns of the left side with the types that they have in the result. */
export function joinedLeftHeader(left: Header, join: JoinDescription): Header {
	return joinedHeader(left, join).slice(0, left.length);
}
