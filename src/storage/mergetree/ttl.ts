import { createGroups, type GroupedStates } from "../../aggregates/index.ts";
import type { Column } from "../../columns/index.ts";
import { Block, type Header } from "../../common/block.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { rowFilter } from "../../processors/filter.ts";
import { DefaultsFiller } from "../defaults.ts";
import type { TableMetadata, TtlDescription } from "../table.ts";
import { concatBlocks, filterRows, gatherRows, runActions } from "./blocks.ts";
import { secondsOf } from "./insert.ts";
import type { DataPart } from "./part.ts";
import { PartTtl, type TtlGroup, TtlTimes } from "./ttl-info.ts";

/** Whether the table says of all its rows when they expire, and the part knows it. */
export function knowsAllTtl({ ttl, columnTtl }: TableMetadata, part: DataPart): boolean {
	if (!ttl && !columnTtl?.size) return false;
	const times = part.content.ttl;
	if (ttl?.rows) {
		if (part.rows === 0) return true;
		if (times.table.min === 0) return false;
	}
	for (const name of columnTtl?.keys() ?? []) if (!times.columns.has(name) && part.column(name)) return false;
	const has = (group: TtlGroup, list: readonly TtlDescription[] = []): boolean => list.every(({ column }) => times[group].has(column));
	return has("moves", ttl?.moves) && has("group_by", ttl?.groupBy) && has("rows_where", ttl?.rowsWhere);
}

export const hasTtl = ({ ttl, columnTtl }: TableMetadata): boolean =>
	Boolean(
		columnTtl?.size || (ttl && (ttl.rows || ttl.groupBy.length + ttl.rowsWhere.length + ttl.moves.length + ttl.recompression.length > 0)),
	);

export interface TtlOptions {
	readonly metadata: TableMetadata;
	readonly header: Header;
	readonly context: QueryContext;
	/** What was known about the parts that the rows come from. */
	readonly known: PartTtl;
	/** Seconds since 1970. */
	readonly now: number;
	/** Looks at all rows, even if no row can have expired. */
	readonly force: boolean;
	/** Columns cannot be left out of compact parts. */
	readonly compact: boolean;
}

/** One `TTL`: changes blocks and finds out when the rows that are left expire. */
interface TtlRule {
	/** Takes nothing at the end. */
	run(block: Block | undefined): Block | undefined;
	finish(result: PartTtl): void;
}

const isExpired = (time: number, now: number): boolean => time !== 0 && time <= now;

/** When rows expire, and for which of them that counts. */
class Expiry {
	readonly #description: TtlDescription;
	readonly #timeZone: string;

	constructor(description: TtlDescription, timeZone: string) {
		this.#description = description;
		this.#timeZone = timeZone;
	}

	times(block: Block): ArrayLike<number> & Iterable<number> {
		const { actions, column } = this.#description;
		return secondsOf((block.find(column) ?? runActions(actions, block).find(column))!.column, this.#timeZone);
	}

	/** Undefined if it counts for all rows. */
	mask(block: Block): Uint8Array | undefined {
		const { where } = this.#description;
		if (!where) return undefined;
		return rowFilter((block.find(where.column) ?? runActions(where.actions, block).find(where.column))!.column).mask;
	}
}

/** Removes rows that have expired. */
class DeleteRule implements TtlRule {
	readonly #expiry: Expiry;
	readonly #group: "table" | string;
	readonly #isDue: boolean;
	readonly #now: number;
	readonly #times = new TtlTimes();

	constructor(description: TtlDescription, known: TtlTimes, { now, force, context }: TtlOptions) {
		this.#expiry = new Expiry(description, context.engine.timeZone);
		this.#group = description.where ? description.column : "";
		this.#now = now;
		this.#isDue = force || isExpired(known.min, now);
		if (!this.#isDue) this.#times = known;
		if (isExpired(known.max, now)) this.#times.finished = true;
	}

	run(block: Block | undefined): Block | undefined {
		if (!block || !this.#isDue) return block;
		const times = this.#expiry.times(block);
		const where = this.#expiry.mask(block);
		const mask = new Uint8Array(block.rows);
		let count = 0;
		for (let row = 0; row < block.rows; row++) {
			const time = times[row]!;
			if (isExpired(time, this.#now) && (!where || where[row])) continue;
			this.#times.addTime(time);
			mask[row] = 1;
			count++;
		}
		return count === block.rows ? block : filterRows(block, mask, count);
	}

	finish(result: PartTtl): void {
		if (this.#group) result.rows_where.set(this.#group, this.#times);
		else Object.assign(result.table, this.#times);
		result.addPartTimes(this.#times);
	}
}

/** Puts rows that have expired and have the same key together into one. */
class GroupRule implements TtlRule {
	readonly #expiry: Expiry;
	readonly #description: TtlDescription;
	readonly #header: Header;
	readonly #now: number;
	readonly #times = new TtlTimes();
	readonly #states: readonly GroupedStates[];
	/** The key of the rows that were taken in, and whether there are any. */
	#key: Block | undefined;
	#open = false;

	constructor(description: TtlDescription, known: TtlTimes, { now, header, context }: TtlOptions) {
		this.#expiry = new Expiry(description, context.engine.timeZone);
		this.#description = description;
		this.#header = header;
		this.#now = now;
		this.#states = description.groupBy!.aggregates.map((aggregate) => createGroups(aggregate.function));
		if (isExpired(known.max, now)) this.#times.finished = true;
	}

	run(block: Block | undefined): Block | undefined {
		const { keys, aggregates } = this.#description.groupBy!;
		if (!block) {
			if (!this.#open) return undefined;
			const result = this.#grouped([0], [this.#key!]);
			this.#open = false;
			this.#countTimes(result);
			return result;
		}
		const times = this.#expiry.times(block);
		const where = this.#expiry.mask(block);
		const keyColumns = keys.map((name) => block.find(name)!.column.full());
		const inputs = aggregates.map((aggregate) => aggregate.arguments.map((name) => argument(block, name)));
		const isSameKey = (row: number): boolean => {
			if (row > 0) return keyColumns.every((column) => column.compare(row, column, row - 1, 1) === 0);
			const last = this.#key;
			return last !== undefined && keyColumns.every((column, i) => column.compare(0, last.columns[i]!.column, 0, 1) === 0);
		};
		const keyAt = (row: number): Block =>
			new Block(
				keys.map((name, i) => ({ ...block.find(name)!, column: keyColumns[i]!.slice(row, row + 1) })),
				1,
			);
		// Group 0 is the one that is still open. Rows of the result with a negative number are groups that were closed.
		const order: number[] = [];
		const closed: number[] = [];
		const closedKeys: Block[] = [];
		let group = 0;
		let found = false;
		const close = (): void => {
			if (!this.#open) return;
			order.push(-1 - closed.length);
			closed.push(group);
			closedKeys.push(this.#key!);
			this.#open = false;
			group++;
		};
		for (let row = 0; row < block.rows; row++) {
			if (!isSameKey(row)) {
				close();
				this.#key = keyAt(row);
			}
			if (isExpired(times[row]!, this.#now) && (!where || where[row])) {
				for (const [i, states] of this.#states.entries()) {
					states.ensure(group + 1);
					states.addToOne(group, inputs[i]!, row, row + 1);
				}
				this.#open = true;
				found = true;
			} else order.push(row);
		}
		let result = pick(block, this.#header);
		if (order.length < block.rows || closed.length > 0) {
			const plain = result;
			if (closed.length > 0) result = concatBlocks([plain, this.#grouped(closed, closedKeys)]);
			result = gatherRows(
				result,
				Int32Array.from(order, (place) => (place < 0 ? plain.rows - 1 - place : place)),
			);
		}
		// What is still open goes on as the first group of the next block.
		for (const [i, states] of this.#states.entries()) {
			if (group === 0) continue;
			const rest = this.#open ? states.get(group) : undefined;
			const fresh = aggregates[i]!.function.create();
			if (rest !== undefined) aggregates[i]!.function.merge(fresh, rest);
			for (let one = 0; one <= group; one++) {
				states.ensure(one + 1);
				states.reset(one);
			}
			states.merge(0, fresh);
		}
		if (found) this.#countTimes(result);
		return result;
	}

	/** One row for each group, with the columns of the table. */
	#grouped(groups: readonly number[], keys: readonly Block[]): Block {
		const { aggregates, assignments } = this.#description.groupBy!;
		const key = concatBlocks(keys);
		const numbers = Uint32Array.from(groups);
		const results = aggregates.map(({ name, function: call }, i) => ({
			name,
			type: call.resultType,
			column: this.#states[i]!.results(numbers),
		}));
		const block = new Block([...key.columns, ...results], groups.length);
		const assigned = new Map(
			assignments.map(({ column, result, actions }) => [column, runActions(actions, block).find(result)!.column.full()]),
		);
		return new Block(
			this.#header.map(({ name, type }) => ({
				name,
				type,
				column: key.find(name)?.column ?? assigned.get(name) ?? type.defaults(groups.length),
			})),
			groups.length,
		);
	}

	#countTimes(block: Block): void {
		const times = this.#expiry.times(block);
		const where = this.#expiry.mask(block);
		for (let row = 0; row < block.rows; row++) if (!where || where[row]) this.#times.addTime(times[row]!);
	}

	finish(result: PartTtl): void {
		result.group_by.set(this.#description.column, this.#times);
		result.addPartTimes(this.#times);
	}
}

const argument = (block: Block, name: string): Column => block.find(name)!.column.full();
const pick = (block: Block, header: Header): Block =>
	new Block(
		header.map(({ name }) => block.find(name)!),
		block.rows,
	);

/** Puts default values in the place of those that have expired. */
class ColumnRule implements TtlRule {
	readonly name: string;
	readonly #expiry: Expiry;
	readonly #options: TtlOptions;
	readonly #isDue: boolean;
	/** The whole column goes away. */
	readonly #drops: boolean;
	readonly #times = new TtlTimes();
	#filler: DefaultsFiller | undefined;
	isEmpty = true;

	constructor(name: string, description: TtlDescription, known: TtlTimes, options: TtlOptions) {
		const { now, force, context, compact } = options;
		this.name = name;
		this.#expiry = new Expiry(description, context.engine.timeZone);
		this.#options = options;
		this.#isDue = force || isExpired(known.min, now);
		const isOver = isExpired(known.max, now);
		this.#drops = isOver && !compact;
		if (!this.#isDue) {
			this.#times = known;
			this.isEmpty = false;
		}
		if (isOver) this.#times.finished = true;
	}

	run(block: Block | undefined): Block | undefined {
		const column = block?.find(this.name);
		if (!block || !column || !this.#isDue || this.#drops) return block;
		const times = this.#expiry.times(block);
		const rows = new Int32Array(block.rows);
		let changed = 0;
		for (let row = 0; row < block.rows; row++) {
			const time = times[row]!;
			if (isExpired(time, this.#options.now)) {
				rows[row] = block.rows + row;
				changed++;
			} else {
				this.#times.addTime(time);
				this.isEmpty = false;
				rows[row] = row;
			}
		}
		if (changed === 0) return block;
		const own: Block = new Block([column], block.rows);
		const mixed = gatherRows(concatBlocks([own, new Block([{ ...column, column: this.#defaults(block) }], block.rows)]), rows);
		return new Block(
			block.columns.map((one) => (one === column ? mixed.columns[0]! : one)),
			block.rows,
		);
	}

	#defaults(block: Block): Column {
		const { metadata, context } = this.#options;
		const { type } = block.find(this.name)!;
		if (!metadata.columns.get(this.name)?.defaultExpression) return type.defaults(block.rows);
		const others = block.columns.filter(({ name }) => name !== this.name);
		const given = others.map(({ name, type }) => ({ name, type }));
		this.#filler ??= new DefaultsFiller(given, [{ name: this.name, type }], metadata.columns, context);
		return this.#filler.fill(new Block(others, block.rows)).columns[0]!.column.full();
	}

	finish(result: PartTtl): void {
		result.columns.set(this.name, this.#times);
		result.addPartTimes(this.#times);
	}
}

/** Only finds out when rows expire. */
class CountRule implements TtlRule {
	readonly #expiry: Expiry;
	readonly #save: (result: PartTtl, times: TtlTimes) => void;
	readonly #times = new TtlTimes();

	constructor(description: TtlDescription, context: QueryContext, save: (result: PartTtl, times: TtlTimes) => void) {
		this.#expiry = new Expiry(description, context.engine.timeZone);
		this.#save = save;
	}

	run(block: Block | undefined): Block | undefined {
		if (block) for (const time of this.#expiry.times(block)) this.#times.addTime(time);
		return block;
	}

	finish(result: PartTtl): void {
		this.#save(result, this.#times);
	}
}

/** Applies all `TTL` of a table to rows that are merged or changed. */
export class TtlTransform {
	readonly #rules: TtlRule[] = [];
	readonly #columns: ColumnRule[] = [];
	/** All rows have expired, so there is no need to read any. */
	readonly dropsAll: boolean;

	/** With `countOnly` nothing is removed, and only the times are worked out anew. */
	constructor(options: TtlOptions, countOnly = false) {
		const { metadata, known, context, now } = options;
		const { ttl, columnTtl = new Map<string, TtlDescription>() } = metadata;
		const timesOf = (group: TtlGroup, name: string): TtlTimes => known[group].get(name) ?? new TtlTimes();
		const count = (description: TtlDescription, group?: TtlGroup, name = description.column): TtlRule =>
			new CountRule(description, context, (result, times) => {
				if (group) result[group].set(name, times);
				else Object.assign(result.table, times);
				if (group !== "moves" && group !== "recompression") result.addPartTimes(times);
			});
		const rules = this.#rules;
		if (ttl?.rows) rules.push(countOnly ? count(ttl.rows) : new DeleteRule(ttl.rows, known.table, options));
		for (const one of ttl?.rowsWhere ?? []) {
			rules.push(countOnly ? count(one, "rows_where") : new DeleteRule(one, timesOf("rows_where", one.column), options));
		}
		for (const one of ttl?.groupBy ?? []) {
			rules.push(countOnly ? count(one, "group_by") : new GroupRule(one, timesOf("group_by", one.column), options));
		}
		for (const [name, one] of columnTtl) {
			if (countOnly) {
				rules.push(count(one, "columns", name));
				continue;
			}
			const rule = new ColumnRule(name, one, timesOf("columns", name), options);
			rules.push(rule);
			this.#columns.push(rule);
		}
		for (const one of ttl?.moves ?? []) rules.push(count(one, "moves"));
		for (const one of ttl?.recompression ?? []) rules.push(count(one, "recompression"));
		this.dropsAll = !countOnly && ttl?.rows !== undefined && isExpired(known.table.max, now);
	}

	/** Takes nothing at the end, and may still give rows then. */
	run(block?: Block): Block | undefined {
		if (this.dropsAll) return undefined;
		let result = block;
		for (const rule of this.#rules) result = rule.run(result);
		return result;
	}

	/** When the rows that are left expire. */
	finish(): PartTtl {
		const result = new PartTtl();
		for (const rule of this.#rules) rule.finish(result);
		return result;
	}

	/** Columns that have no values left. */
	get expired(): string[] {
		return this.#columns.filter(({ isEmpty }) => isEmpty).map(({ name }) => name);
	}
}
