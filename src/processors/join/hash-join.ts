import { type Column, ColumnNullable } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { type DataType, removeLowCardinality, removeNullable } from "../../types/index.ts";
import type { Chunk } from "../chunk.ts";
import type { JoinDescription } from "../descriptions.ts";
import { isJoinNumber, type JoinMethod, joinMethod } from "../hash-table/choose.ts";
import { NO_GROUP } from "../hash-table/key-table.ts";
import { checkSize } from "../limits.ts";
import { AsofIndex } from "./asof.ts";
import { CountedSize, type Making, usualMaking } from "./counted-size.ts";
import { givesUnmatched, type JoinProbe, type JoinSide, positionOf } from "./join.ts";
import { Joiner, type Pairs } from "./joiner.ts";
import { anyOf, failedRows, joinKeys } from "./keys.ts";
import { KeyIndex, NumberList, RightRows, type StoredRows } from "./right-rows.ts";

const plainType = (type: DataType): DataType => removeNullable(removeLowCardinality(type));

const isCross = ({ kind }: JoinDescription): boolean => kind === "cross" || kind === "comma";

/** Which rows of the right side one row of the left side can give, and what is noted about them. */
function featuresOf({ kind, strictness }: JoinDescription) {
	const right = kind === "right";
	const all = strictness === "all" || (right && (strictness === "any" || strictness === "semi"));
	return {
		/** Gives all rows with the key, and not just one. */
		all,
		/** Only the first row of the left side with a key counts. */
		once: strictness === "any" ? right || kind === "inner" : strictness === "semi" && right,
		/** Rows of the left side without a match stay. */
		keepsLeft: (kind === "left" || kind === "full") && strictness !== "semi" && strictness !== "anti",
		/** Rows with a match are left out. */
		anti: strictness === "anti",
	};
}

/** The alternatives of `ON`. If the condition is a constant that never holds, it is one without keys. */
const clausesOf = ({ clauses }: JoinDescription): JoinDescription["clauses"] =>
	clauses.length > 0 ? clauses : [{ leftKeys: [], rightKeys: [] }];

/** Tells whether Proton keeps all rows of a key of the right side. It does so also for some joins that give just one. */
function keepsLists({ kind, strictness }: JoinDescription): boolean {
	if (strictness === "all") return true;
	if (strictness === "any") return kind === "right" || kind === "full";
	return kind === "right" && (strictness === "semi" || strictness === "anti");
}

export interface HashJoinOptions {
	/** {@link HashJoin.countedBytes} is needed, also if the join has no limit for bytes. */
	readonly counts?: boolean;
	/** Keys are kept next to the other columns also where the join does not need them, as for joins that may have to move the rows. */
	readonly keepsKeys?: boolean;
	/** Makes room for so many keys. */
	readonly expected?: number;
}

/** The right side of a join in hash tables, one for each alternative of `ON`. */
export class HashJoin implements JoinSide {
	readonly join: JoinDescription;
	readonly header: Header;
	readonly rows: RightRows;
	readonly indexes: readonly KeyIndex[];
	/** Rows that have a null in their key or fail the condition of the right side, for `RIGHT` and `FULL`. */
	readonly unkeyed = new NumberList();
	/** How many of them there were after each block that had some. */
	readonly unkeyedEnds: number[] = [];
	/** How many rows there were after each block; only for several alternatives. */
	readonly ends: number[] = [];
	readonly #keys: readonly (readonly number[])[];
	readonly #conditions: readonly number[];
	#asof: AsofIndex | undefined;
	/** The size as Proton has it, and the columns that count. */
	readonly #counted: { readonly size: CountedSize; readonly columns: readonly number[] } | undefined;
	totals: Chunk | undefined;

	constructor(join: JoinDescription, right: Header, { counts, keepsKeys, expected = 0 }: HashJoinOptions = {}) {
		this.join = join;
		this.header = right;
		this.rows = new RightRows(right);
		const clauses = isCross(join) ? [] : clausesOf(join);
		this.#keys = clauses.map(({ rightKeys }) => rightKeys.map((name) => positionOf(right, name)));
		this.#conditions = clauses.map(({ rightCondition }) => (rightCondition ? positionOf(right, rightCondition) : -1));
		const equalKeys = this.#keys.map((keys) => (join.strictness === "asof" ? keys.slice(0, -1) : keys));
		const keyTypes = equalKeys.map((keys) => keys.map((position) => plainType(right[position]!.type)));
		const methods = equalKeys.map((keys, i): JoinMethod => {
			const types = keyTypes[i]!;
			if (types.length === 0) return "hashed";
			// Columns with dictionaries have no fixed size, but a single one can count as a number or a string.
			if (keys.some((position) => right[position]!.type.id === "low_cardinality")) {
				// A string cannot if it can be null.
				const isText = removeLowCardinality(right[keys[0]!]!.type).id === "string";
				if (keys.length > 1 || (!isText && !isJoinNumber(types[0]!.id))) return "hashed";
			}
			const samples = types.map((type) => type.createColumn());
			return joinMethod(samples, types);
		});
		const method = methods.every((name) => name === methods[0]) ? methods[0] : "hashed";
		this.indexes = keyTypes.map((types) => new KeyIndex(method!, types, join.anyTakesLast, expected));
		if (!counts && join.limits.maxBytes === 0) return;
		const size = new CountedSize({ methods: this.indexes.map((index) => index.method), lists: keepsLists(join), expected });
		const keys = new Set(this.#keys.flat());
		const others = right.map((_, position) => position).filter((position) => !keys.has(position));
		const keptKeys =
			keepsKeys || clauses.length > 1 || join.kind === "right" || join.kind === "full"
				? [...keys]
				: join.strictness === "asof"
					? [this.#keys[0]!.at(-1)!]
					: [];
		this.#counted = { size, columns: [...keptKeys, ...others] };
	}

	get totalsHeader(): Header {
		return this.header;
	}

	get empty(): boolean {
		return this.rows.rows === 0;
	}

	/** Number of keys, or of rows if there are no keys. */
	get size(): number {
		return isCross(this.join) ? this.rows.rows : this.indexes.reduce((sum, index) => sum + index.size, 0);
	}

	get byteSize(): number {
		return this.indexes.reduce((sum, index) => sum + index.byteSize, this.rows.byteSize);
	}

	/** The bytes that Proton takes for this, as far as they are counted, and else {@link byteSize}. */
	get countedBytes(): number {
		return this.#counted?.size.bytes ?? this.byteSize;
	}

	/** Takes rows in. Returns false if a limit is reached and no more should come. `making` tells how the columns were made. */
	add(columns: readonly Column[], rows: number, making: Making = usualMaking): boolean {
		if (rows === 0) return true;
		const base = this.rows.rows;
		const single = this.indexes.length === 1;
		const { anyTakesLast } = this.join;
		let used = this.indexes.length !== 1 || keepsLists(this.join) || this.join.strictness === "asof";
		const unkeyed: number[] = [];
		const unkeyedEnds: number[] = [];
		const keepsUnkeyed = single && (this.join.kind === "right" || this.join.kind === "full");
		const size = this.#counted?.size;
		const marks: Making[] = [];
		for (const [i, index] of this.indexes.entries()) {
			const keys = this.#keys[i]!.map((position) => columns[position]!);
			if (keys.length === 0) {
				index.insertNone(rows);
				used = true;
				for (let row = 0; row < rows; row++) unkeyed.push(base + row);
				continue;
			}
			const { columns: plain, nulls } = joinKeys(keys);
			const condition = this.#conditions[i]! < 0 ? undefined : failedRows(columns[this.#conditions[i]!], rows);
			const equal = this.join.strictness === "asof" ? plain.slice(0, -1) : plain;
			const added = index.insert(equal, rows, anyOf(nulls, condition));
			used ||= added > 0 || nulls !== undefined || anyTakesLast === true;
			size?.addKeys(i, index.groups.subarray(base, base + rows), NO_GROUP, index.method === "string" ? plain[0] : undefined);
			if (!keepsUnkeyed) continue;
			if (nulls) {
				for (let row = 0; row < rows; row++) if (nulls[row] !== 0) unkeyed.push(base + row);
				unkeyedEnds.push(unkeyed.length);
				marks.push(keys.filter((key) => key instanceof ColumnNullable).length > 1 ? { by: "size" } : making);
			}
			if (condition) {
				for (let row = 0; row < rows; row++) if (condition[row] !== 0 && !nulls?.[row]) unkeyed.push(base + row);
				unkeyedEnds.push(unkeyed.length);
			}
			// Proton has these marks also if there is no condition.
			marks.push({ by: "size" });
		}
		if (used) {
			this.#asof = undefined;
			this.rows.add(columns, rows);
			if (this.#counted) this.#count(columns, rows, making, marks);
			for (const end of unkeyedEnds) this.unkeyedEnds.push(this.unkeyed.length + end);
			if (unkeyed.length > 0) this.unkeyed.extend(unkeyed.length).set(unkeyed);
			if (!single) this.ends.push(this.rows.rows);
		} else this.indexes[0]!.forget(rows); // No row can ever be asked for.
		return checkSize(this.join.limits, this.size, this.countedBytes, "JOIN", "SET_SIZE_LIMIT_EXCEEDED");
	}

	#count(columns: readonly Column[], rows: number, making: Making, marks: readonly Making[]): void {
		const { size, columns: positions } = this.#counted!;
		for (const mark of marks) size.addMarks(rows, mark);
		size.addBlock(positions.map((position) => ({ column: columns[position]!.full(), type: this.header[position]!.type, making })));
	}

	/** The nearest rows, for `ASOF`. */
	get asof(): AsofIndex {
		if (!this.#asof) {
			const position = this.#keys[0]!.at(-1)!;
			const { columns } = joinKeys([this.rows.columns[position]!]);
			const index = this.indexes[0]!;
			const type = plainType(this.header[position]!.type);
			this.#asof = new AsofIndex(index.groups, index.size, columns[0]!, type, this.join.asofInequality, NO_GROUP);
		}
		return this.#asof;
	}

	probe(join: JoinDescription, left: Header): JoinProbe {
		return isCross(join) ? new CrossProbe(this, join, left) : new HashProbe(this, join, left);
	}

	/** The row with each of these keys, or the number of all rows where there is none. For tables that are looked up by key. */
	find(keys: readonly Column[], rows: number): Uint32Array {
		const { columns, nulls } = joinKeys(keys);
		const [index] = this.indexes;
		const { single } = index!;
		const none = this.rows.rows;
		return index!.find(columns, rows, nulls).map((group) => (group === NO_GROUP ? none : single[group]!));
	}
}

/** Looks rows up in what the right side has when the join starts. Rows that come later are not found. */
class HashProbe implements JoinProbe {
	readonly #joiner: Joiner;
	readonly #side: HashJoin;
	readonly #rows: StoredRows;
	readonly #tables: readonly {
		readonly index: KeyIndex;
		readonly size: number;
		/** The one row of the right side for each group. */
		readonly single: Uint32Array;
		readonly unique: boolean;
		readonly lists: KeyIndex["lists"] | undefined;
	}[];
	readonly #unkeyed: Uint32Array;
	readonly #join: JoinDescription;
	readonly #keys: readonly (readonly number[])[];
	readonly #conditions: readonly number[];
	/** Notes that groups have been matched, or rows if there are several alternatives. */
	#used = new Uint8Array(0);

	constructor(side: HashJoin, join: JoinDescription, left: Header) {
		if (join.strictness === "any" && join.kind === "full") {
			throw new DbError("NOT_IMPLEMENTED", "ANY FULL JOINs are not implemented");
		}
		this.#side = side;
		this.#join = join;
		this.#rows = side.rows.snapshot();
		const { all, anti, once } = featuresOf(join);
		this.#tables = side.indexes.map((index) => ({
			index,
			size: index.size,
			single: index.snapshot(),
			unique: index.unique,
			lists: all || (anti && givesUnmatched(join)) ? index.lists : undefined,
		}));
		this.#unkeyed = side.unkeyed.items;
		this.#joiner = new Joiner(this.#rows, join, left);
		const clauses = clausesOf(join);
		this.#keys = clauses.map(({ leftKeys }) => leftKeys.map((name) => positionOf(left, name)));
		this.#conditions = clauses.map(({ leftCondition }) => (leftCondition ? positionOf(left, leftCondition) : -1));
		const needsUsed = once || join.kind === "right" || join.kind === "full";
		if (needsUsed) this.#used = new Uint8Array(this.#several ? this.#rows.rows : this.#tables[0]!.size);
	}

	get #several(): boolean {
		return this.#tables.length > 1;
	}

	/** Gives a chunk also if nothing is left of the rows: its constants can still make a group. */
	*join(chunk: Chunk): Iterable<Chunk> {
		if (chunk.rows === 0) {
			yield this.#joiner.combine(chunk, { left: undefined, right: new Uint32Array(0), count: 0 });
			return;
		}
		const groups = this.#tables.map((_, i) => this.#find(i, chunk));
		// Constants stay constants, but not where rows of the right side without a partner can follow.
		if (this.#join.kind === "right" || this.#join.kind === "full")
			chunk = chunk.with(
				chunk.columns.map((column) => column.full()),
				chunk.rows,
			);
		if (this.#join.strictness === "asof") {
			const keys = joinKeys([chunk.columns[this.#keys[0]!.at(-1)!]!]);
			const rows = this.#side.asof.find(groups[0]!, keys.columns[0]!, NO_GROUP, this.#rows.rows);
			yield this.#joiner.combine(chunk, this.#one(rows, undefined));
		} else if (this.#several) yield* this.#joinSeveral(chunk, groups);
		else if (!featuresOf(this.#join).all)
			yield this.#joiner.combine(
				chunk,
				this.#one(this.#singleRows(groups[0]!), this.#join.strictness === "anti" ? this.#nulls(0, chunk) : undefined),
			);
		else if (this.#tables[0]!.unique) yield* this.#joinSingle(chunk, groups[0]!);
		else yield* this.#joinAll(chunk, groups[0]!);
	}

	/** Like {@link #joinAll} if no key comes twice on the right side. */
	*#joinSingle(chunk: Chunk, groups: Uint32Array): Iterable<Chunk> {
		// The number of a group is the number of its row.
		const hasAll = this.#used.length === 0 && !groups.includes(NO_GROUP);
		const pairs = hasAll ? { left: undefined, right: groups, count: groups.length } : this.#one(this.#singleRows(groups), undefined);
		const { left, right, count } = pairs;
		const size = (this.#join.maxBlockSize || Number.POSITIVE_INFINITY) + 1;
		for (let start = 0; start < Math.max(count, 1); start += size) {
			const end = Math.min(count, start + size);
			const part = { left: left?.subarray(start, end), right: right.subarray(start, end), count: end - start };
			yield this.#joiner.combine(left ? chunk : chunk.slice(start, end), part);
		}
	}

	/** The group of each row of the left side in one of the tables. */
	#find(i: number, { columns, rows }: Chunk): Uint32Array {
		const positions = this.#keys[i]!;
		if (positions.length === 0) return new Uint32Array(rows).fill(NO_GROUP);
		const { columns: keys, nulls } = joinKeys(positions.map((position) => columns[position]!));
		const condition = this.#conditions[i]! < 0 ? undefined : failedRows(columns[this.#conditions[i]!], rows);
		const { index, size } = this.#tables[i]!;
		const groups = index.find(this.#join.strictness === "asof" ? keys.slice(0, -1) : keys, rows, anyOf(nulls, condition));
		if (index.size !== size) for (let row = 0; row < rows; row++) if (groups[row]! >= size) groups[row] = NO_GROUP;
		return groups;
	}

	#singleRows(groups: Uint32Array): Uint32Array {
		const none = this.#rows.rows;
		const { single, unique } = this.#tables[0]!;
		const used = this.#used;
		const { once } = featuresOf(this.#join);
		const rows = new Uint32Array(groups.length);
		if (unique && used.length === 0) {
			// the number of a group is the number of its row
			for (let row = 0; row < groups.length; row++) rows[row] = groups[row] === NO_GROUP ? none : groups[row]!;
			return rows;
		}
		for (let row = 0; row < groups.length; row++) {
			const group = groups[row]!;
			if (group === NO_GROUP) {
				rows[row] = none;
				continue;
			}
			rows[row] = once && used[group] !== 0 ? none : single[group]!;
			if (used.length > 0) used[group] = 1;
		}
		return rows;
	}

	#nulls(i: number, { columns }: Chunk): Uint8Array | undefined {
		return joinKeys(this.#keys[i]!.map((position) => columns[position]!)).nulls;
	}

	/** Leaves out the rows that the kind of join does not want. `ANTI` leaves rows out that have a null in the key. */
	#one(right: Uint32Array, nulls: Uint8Array | undefined): Pairs {
		const none = this.#rows.rows;
		const { keepsLeft, anti } = featuresOf(this.#join);
		const rows = right.length;
		if (keepsLeft) return { left: undefined, right, count: rows };
		const left = new Uint32Array(rows);
		let count = 0;
		if (anti) {
			for (let row = 0; row < rows && this.#join.kind === "left"; row++) if (right[row] === none && !nulls?.[row]) left[count++] = row;
			return { left: left.subarray(0, count), right: new Uint32Array(count).fill(none), count };
		}
		for (let row = 0; row < rows; row++) {
			if (right[row] === none) continue;
			right[count] = right[row]!;
			left[count++] = row;
		}
		return { left: count === rows ? undefined : left.subarray(0, count), right: right.subarray(0, count), count };
	}

	/** Gives each row of the left side with all rows that match. A part ends with the row that makes it larger than the limit. */
	*#joinAll(chunk: Chunk, groups: Uint32Array): Iterable<Chunk> {
		const none = this.#rows.rows;
		const { starts, rows: listed } = this.#tables[0]!.lists!;
		const { once, keepsLeft } = featuresOf(this.#join);
		const used = this.#used;
		const limit = this.#join.maxBlockSize || Number.POSITIVE_INFINITY;
		const counts = new Uint32Array(chunk.rows);
		let begin = 0;
		while (begin < chunk.rows) {
			let end = begin;
			let total = 0;
			for (; end < chunk.rows && total <= limit; end++) {
				const group = groups[end]!;
				let count = keepsLeft ? 1 : 0;
				if (group !== NO_GROUP) {
					count = once && used[group] !== 0 ? 0 : starts[group + 1]! - starts[group]!;
					if (used.length > 0) used[group] = 1;
				}
				counts[end] = count;
				total += count;
			}
			const left = new Uint32Array(total);
			const right = new Uint32Array(total);
			let at = 0;
			let simple = total === chunk.rows;
			for (let row = begin; row < end; row++) {
				const count = counts[row]!;
				if (count === 0) continue;
				if (count !== 1) simple = false;
				const group = groups[row]!;
				let from = group === NO_GROUP ? -1 : starts[group]!;
				for (let i = 0; i < count; i++) {
					left[at] = row;
					right[at++] = from < 0 ? none : listed[from++]!;
				}
			}
			yield this.#joiner.combine(chunk, { left: simple ? undefined : left, right, count: total });
			begin = end;
		}
	}

	/** Several alternatives: a pair of rows that fits more than one of them comes once. */
	*#joinSeveral(chunk: Chunk, groups: readonly Uint32Array[]): Iterable<Chunk> {
		const tables = this.#tables;
		const none = this.#rows.rows;
		const { all, once, keepsLeft, anti } = featuresOf(this.#join);
		const used = this.#used;
		const limit = all ? this.#join.maxBlockSize || Number.POSITIVE_INFINITY : Number.POSITIVE_INFINITY;
		const isLeftAnti = anti && this.#join.kind === "left";
		const nulls = isLeftAnti ? groups.map((_, i) => this.#nulls(i, chunk)) : [];
		/** The number of the last row of the left side that each row of the right side was given to, plus one. */
		const given = all ? new Uint32Array(none) : undefined;
		let row = 0;
		while (row < chunk.rows) {
			const left = new NumberList();
			const right = new NumberList();
			for (; row < chunk.rows && left.length <= limit; row++) {
				let found = false;
				for (let i = 0; i < tables.length; i++) {
					const group = groups[i]![row]!;
					if (group === NO_GROUP) continue;
					found = true;
					const first = tables[i]!.single[group]!;
					const wasUsed = used.length > 0 && used[first] !== 0;
					if (used.length > 0) used[first] = 1;
					if (anti) continue;
					if (!given) {
						if (!(once && wasUsed)) {
							left.push(row);
							right.push(first);
						}
						break;
					}
					if (once && wasUsed) continue;
					const { starts, rows: listed } = tables[i]!.lists!;
					for (let at = starts[group]!; at < starts[group + 1]!; at++) {
						const other = listed[at]!;
						if (given[other] === row + 1) continue;
						given[other] = row + 1;
						left.push(row);
						right.push(other);
						if (used.length > 0) used[other] = 1;
					}
				}
				if (!found && (keepsLeft || (isLeftAnti && !nulls.some((mask) => mask?.[row])))) {
					left.push(row);
					right.push(none);
				}
			}
			yield this.#joiner.combine(chunk, { left: left.items, right: right.items, count: left.length });
		}
	}

	/** A chunk ends with the key, or the block of rows without a key, that makes it as large as the limit. */
	*unmatched(): Iterable<Chunk> {
		if (!givesUnmatched(this.#join)) return;
		const size = this.#join.unmatchedBlockSize;
		let rows = new NumberList();
		for (const part of this.#several ? this.#unusedRows() : this.#unusedOfGroups()) {
			rows.extend(part.length).set(part);
			if (rows.length < size) continue;
			yield this.#joiner.alone(rows.items);
			rows = new NumberList();
		}
		if (rows.length > 0) yield this.#joiner.alone(rows.items);
	}

	/** Rows of each block. */
	*#unusedRows(): Iterable<Uint32Array> {
		let row = 0;
		for (const end of this.#side.ends) {
			const rows = new NumberList();
			for (; row < end && row < this.#used.length; row++) if (this.#used[row] === 0) rows.push(row);
			yield rows.items;
		}
	}

	/** Rows of each key in the order of the hash table, and then those without a key. */
	*#unusedOfGroups(): Iterable<Uint32Array> {
		const { index, size, single, lists } = this.#tables[0]!;
		for (const group of index.order()) {
			if (group >= size || this.#used[group] !== 0) continue;
			yield lists ? lists.rows.subarray(lists.starts[group], lists.starts[group + 1]) : single.subarray(group, group + 1);
		}
		const unkeyed = this.#unkeyed;
		if (this.#keys[0]!.length === 0) {
			const step = this.#join.unmatchedBlockSize;
			for (let at = 0; at < unkeyed.length; at += step) yield unkeyed.subarray(at, at + step);
			return;
		}
		let start = 0;
		for (const end of this.#side.unkeyedEnds) {
			if (end > unkeyed.length) return;
			yield unkeyed.subarray(start, end);
			start = end;
		}
	}
}

/** Gives all pairs of rows. */
class CrossProbe implements JoinProbe {
	readonly #joiner: Joiner;
	readonly #limit: number;

	constructor(side: HashJoin, join: JoinDescription, left: Header) {
		this.#joiner = new Joiner(side.rows, join, left);
		this.#limit = join.maxBlockSize;
	}

	*join(chunk: Chunk): Iterable<Chunk> {
		const { rows } = this.#joiner.right;
		const pairs = rows === 0 ? 0 : chunk.rows;
		const step = rows === 0 ? 1 : Math.floor(this.#limit / rows) + 1;
		for (let begin = 0; begin < pairs; begin += step) {
			const end = Math.min(begin + step, chunk.rows);
			const count = (end - begin) * rows;
			const left = new Uint32Array(count);
			const right = new Uint32Array(count);
			for (let row = begin, at = 0; row < end; row++) {
				left.fill(row, at, at + rows);
				for (let other = 0; other < rows; other++) right[at++] = other;
			}
			yield this.#joiner.combine(chunk, { left, right, count });
		}
		if (pairs === 0) yield this.#joiner.combine(chunk, { left: new Uint32Array(0), right: new Uint32Array(0), count: 0 });
	}

	*unmatched(): Iterable<Chunk> {}
}
