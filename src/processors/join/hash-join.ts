import type { Column } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { type DataType, makeNullableSafe, removeLowCardinality, removeNullable } from "../../types/index.ts";
import { Chunk } from "../chunk.ts";
import type { JoinDescription } from "../descriptions.ts";
import { isJoinNumber, type JoinMethod, joinMethod } from "../hash-table/choose.ts";
import { NO_GROUP } from "../hash-table/key-table.ts";
import { checkSize } from "../limits.ts";
import { AsofIndex } from "./asof.ts";
import { givesUnmatched, type JoinProbe, type JoinSide, joinedHeader, positionOf } from "./join.ts";
import { adaptColumn, anyOf, failedRows, joinKeys } from "./keys.ts";
import { KeyIndex, NumberList, RightRows } from "./right-rows.ts";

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

/** Left and right rows that belong together. */
interface Pairs {
	/** Nothing if each row of the left side comes once. */
	readonly left: Uint32Array | undefined;
	readonly right: Uint32Array;
	readonly count: number;
}

/** The right side of a join in hash tables, one for each alternative of `ON`. */
export class HashJoin implements JoinSide {
	readonly join: JoinDescription;
	readonly header: Header;
	readonly rows: RightRows;
	readonly indexes: readonly KeyIndex[];
	/** Rows that have a null in their key or fail the condition of the right side, for `RIGHT` and `FULL`. */
	readonly unkeyed = new NumberList();
	readonly #keys: readonly (readonly number[])[];
	readonly #conditions: readonly number[];
	#asof: AsofIndex | undefined;
	totals: Chunk | undefined;

	constructor(join: JoinDescription, right: Header) {
		this.join = join;
		this.header = right;
		this.rows = new RightRows(right);
		const clauses = isCross(join) ? [] : join.clauses;
		this.#keys = clauses.map(({ rightKeys }) => rightKeys.map((name) => positionOf(right, name)));
		this.#conditions = clauses.map(({ rightCondition }) => (rightCondition ? positionOf(right, rightCondition) : -1));
		const equalKeys = this.#keys.map((keys) => (join.strictness === "asof" ? keys.slice(0, -1) : keys));
		const keyTypes = equalKeys.map((keys) => keys.map((position) => plainType(right[position]!.type)));
		const methods = equalKeys.map((keys, i): JoinMethod => {
			const types = keyTypes[i]!;
			if (types.length === 0) return "hashed";
			// Columns with dictionaries have no fixed size, but a single one can count as a number or a string.
			if (keys.some((position) => right[position]!.type.id === "low_cardinality")) {
				const [id] = keys.map((position) => removeLowCardinality(right[position]!.type).id);
				if (keys.length > 1 || (id !== "string" && !isJoinNumber(id!))) return "hashed";
			}
			const samples = types.map((type) => type.createColumn());
			return joinMethod(samples, types);
		});
		const method = methods.every((name) => name === methods[0]) ? methods[0] : "hashed";
		this.indexes = keyTypes.map((types) => new KeyIndex(method!, types, join.anyTakesLast));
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

	/** Takes rows in. Returns false if a limit is reached and no more should come. */
	add(columns: readonly Column[], rows: number): boolean {
		if (rows === 0) return true;
		const base = this.rows.rows;
		const single = this.indexes.length === 1;
		const { anyTakesLast } = this.join;
		const { all, once } = featuresOf(this.join);
		let used = this.indexes.length !== 1 || all || this.join.strictness === "asof";
		const unkeyed: number[] = [];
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
			used ||= added > 0 || nulls !== undefined || anyTakesLast === true || once;
			if (!single) continue;
			if (nulls) for (let row = 0; row < rows; row++) if (nulls[row] !== 0) unkeyed.push(base + row);
			if (condition) for (let row = 0; row < rows; row++) if (condition[row] !== 0 && !nulls?.[row]) unkeyed.push(base + row);
		}
		this.#asof = undefined;
		this.rows.add(columns, rows);
		if (used && unkeyed.length > 0) this.unkeyed.extend(unkeyed.length).set(unkeyed);
		return checkSize(this.join.limits, this.size, this.byteSize, "JOIN", "SET_SIZE_LIMIT_EXCEEDED");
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

/** Puts rows of both sides together in the columns of {@link joinedHeader}. */
class Joiner {
	readonly side: HashJoin;
	readonly join: JoinDescription;
	readonly left: Header;
	readonly header: Header;
	/** For each column of the result that comes from the right side, its position there; for keys that come from the left side, the key. */
	readonly #added: readonly { readonly right: number; readonly left: number }[];

	constructor(side: HashJoin, join: JoinDescription, left: Header) {
		this.side = side;
		this.join = join;
		this.left = left;
		this.header = joinedHeader(left, join);
		const sources = new Map(join.addedColumns.map(({ name, source }) => [name, source ?? name]));
		const keys = new Map(join.rightKeysFromLeft.map(({ name, leftName }) => [name, leftName]));
		this.#added = this.header.slice(left.length).map(({ name }) => {
			const leftName = keys.get(name);
			const right = side.header.findIndex((column) => column.name === (sources.get(name) ?? name));
			// With several alternatives the keys of a pair can differ.
			const fromLeft = leftName !== undefined && (join.clauses.length === 1 || right < 0);
			return { right, left: fromLeft ? positionOf(left, leftName) : -1 };
		});
	}

	combine(chunk: Chunk, { left, right, count }: Pairs): Chunk {
		const { header, side } = this;
		const stored = side.rows.columns;
		const none = side.rows.rows;
		const missing = this.join.strictness !== "anti" && right.includes(none);
		const columns = this.left.map((source, i) => {
			const column = left ? chunk.columns[i]!.gather(left) : chunk.columns[i]!;
			return adaptColumn(column, source.type, header[i]!.type);
		});
		for (const [i, { right: position, left: key }] of this.#added.entries()) {
			const { type } = header[this.left.length + i]!;
			if (key < 0) {
				columns.push(adaptColumn(stored[position]!.gather(right), side.header[position]!.type, type));
				continue;
			}
			const source = this.left[key]!.type;
			const nullable = missing ? makeNullableSafe(source) : source;
			let column = left ? chunk.columns[key]!.gather(left) : chunk.columns[key]!;
			if (missing) {
				const rows = Int32Array.from(right, (row, i) => (row === none ? -1 : i));
				column = adaptColumn(column, source, nullable).gather(rows);
			}
			columns.push(adaptColumn(column, nullable, type));
		}
		return chunk.with(columns, count);
	}

	/** Rows of the right side alone. */
	alone(rows: Uint32Array): Chunk {
		const { header, side, join } = this;
		const stored = side.rows.columns;
		const take = (position: number, to: number): Column =>
			adaptColumn(stored[position]!.gather(rows), side.header[position]!.type, header[to]!.type);
		const keys = new Map(join.leftKeysFromRight?.map(({ leftName, name }) => [leftName, name]));
		const columns = this.left.map(({ name }, i) => {
			const key = keys.get(name);
			return key === undefined ? header[i]!.type.defaults(rows.length) : take(positionOf(side.header, key), i);
		});
		for (const [i, { right }] of this.#added.entries()) columns.push(take(right, this.left.length + i));
		return new Chunk(columns, rows.length);
	}
}

class HashProbe implements JoinProbe {
	readonly #joiner: Joiner;
	readonly #side: HashJoin;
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
		this.#joiner = new Joiner(side, join, left);
		this.#keys = join.clauses.map(({ leftKeys }) => leftKeys.map((name) => positionOf(left, name)));
		this.#conditions = join.clauses.map(({ leftCondition }) => (leftCondition ? positionOf(left, leftCondition) : -1));
		const needsUsed = featuresOf(join).once || join.kind === "right" || join.kind === "full";
		if (needsUsed) this.#used = new Uint8Array(this.#several ? side.rows.rows : side.indexes[0]!.size);
	}

	get #several(): boolean {
		return this.#side.indexes.length > 1;
	}

	*join(chunk: Chunk): Iterable<Chunk> {
		if (chunk.rows === 0) {
			if (chunk.context) yield this.#joiner.combine(chunk, { left: undefined, right: new Uint32Array(0), count: 0 });
			return;
		}
		const groups = this.#side.indexes.map((index, i) => this.#find(index, i, chunk));
		if (this.#join.strictness === "asof") {
			const keys = joinKeys([chunk.columns[this.#keys[0]!.at(-1)!]!]);
			const rows = this.#side.asof.find(groups[0]!, keys.columns[0]!, NO_GROUP, this.#side.rows.rows);
			yield* this.#finish(chunk, this.#one(rows, undefined));
		} else if (this.#several) yield* this.#joinSeveral(chunk, groups);
		else if (featuresOf(this.#join).all) yield* this.#joinAll(chunk, groups[0]!);
		else
			yield* this.#finish(
				chunk,
				this.#one(this.#singleRows(groups[0]!), this.#join.strictness === "anti" ? this.#nulls(0, chunk) : undefined),
			);
	}

	*#finish(chunk: Chunk, pairs: Pairs): Iterable<Chunk> {
		if (pairs.count > 0 || chunk.context) yield this.#joiner.combine(chunk, pairs);
	}

	/** The group of each row of the left side in one of the tables. */
	#find(index: KeyIndex, i: number, { columns, rows }: Chunk): Uint32Array {
		const positions = this.#keys[i]!;
		if (positions.length === 0) return new Uint32Array(rows).fill(NO_GROUP);
		const { columns: keys, nulls } = joinKeys(positions.map((position) => columns[position]!));
		const condition = this.#conditions[i]! < 0 ? undefined : failedRows(columns[this.#conditions[i]!], rows);
		return index.find(this.#join.strictness === "asof" ? keys.slice(0, -1) : keys, rows, anyOf(nulls, condition));
	}

	/** The one row of the right side for each group. */
	#singleRows(groups: Uint32Array): Uint32Array {
		const none = this.#side.rows.rows;
		const { single } = this.#side.indexes[0]!;
		const used = this.#used;
		const { once } = featuresOf(this.#join);
		const rows = new Uint32Array(groups.length);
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
		const none = this.#side.rows.rows;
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
		const none = this.#side.rows.rows;
		const { starts, rows: listed } = this.#side.indexes[0]!.lists;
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
			yield* this.#finish(chunk, { left: simple ? undefined : left, right, count: total });
			begin = end;
		}
	}

	/** Several alternatives: a pair of rows that fits more than one of them comes once. */
	*#joinSeveral(chunk: Chunk, groups: readonly Uint32Array[]): Iterable<Chunk> {
		const { indexes, rows: stored } = this.#side;
		const none = stored.rows;
		const { all, once, keepsLeft, anti } = featuresOf(this.#join);
		const used = this.#used;
		const lists = all ? indexes.map((index) => index.lists) : [];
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
				for (let i = 0; i < indexes.length; i++) {
					const group = groups[i]![row]!;
					if (group === NO_GROUP) continue;
					found = true;
					const first = indexes[i]!.single[group]!;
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
					const { starts, rows: listed } = lists[i]!;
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
			yield* this.#finish(chunk, { left: left.items, right: right.items, count: left.length });
		}
	}

	*unmatched(): Iterable<Chunk> {
		if (!givesUnmatched(this.#join)) return;
		const size = this.#join.maxBlockSize || 65409;
		const rows = this.#several ? this.#unusedRows() : this.#unusedOfGroups();
		for (let at = 0; at < rows.length; at += size) yield this.#joiner.alone(rows.subarray(at, at + size));
	}

	#unusedRows(): Uint32Array {
		const rows = new NumberList();
		for (let row = 0; row < this.#used.length; row++) if (this.#used[row] === 0) rows.push(row);
		return rows.items;
	}

	/** Rows of groups in the order of the hash table, and then those without a key. */
	#unusedOfGroups(): Uint32Array {
		const [index] = this.#side.indexes;
		const rows = new NumberList();
		const { all, anti } = featuresOf(this.#join);
		const lists = all || anti ? index!.lists : undefined;
		const { single } = index!;
		for (const group of index!.order()) {
			if (this.#used[group] !== 0) continue;
			if (!lists) rows.push(single[group]!);
			else
				rows.extend(lists.starts[group + 1]! - lists.starts[group]!).set(lists.rows.subarray(lists.starts[group], lists.starts[group + 1]));
		}
		const { items } = this.#side.unkeyed;
		rows.extend(items.length).set(items);
		return rows.items;
	}
}

/** Gives all pairs of rows. */
class CrossProbe implements JoinProbe {
	readonly #joiner: Joiner;
	readonly #limit: number;

	constructor(side: HashJoin, join: JoinDescription, left: Header) {
		this.#joiner = new Joiner(side, join, left);
		this.#limit = join.maxBlockSize;
	}

	*join(chunk: Chunk): Iterable<Chunk> {
		const { rows } = this.#joiner.side.rows;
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
		if (pairs === 0 && chunk.context) {
			yield this.#joiner.combine(chunk, { left: new Uint32Array(0), right: new Uint32Array(0), count: 0 });
		}
	}

	*unmatched(): Iterable<Chunk> {}
}
