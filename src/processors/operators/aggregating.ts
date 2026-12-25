import type { Column } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import { repeating, whenReady } from "../../functions/not-ready.ts";
import type { AggregationParams } from "../aggregation-params.ts";
import { Aggregator, groupingSetColumn } from "../aggregator.ts";
import { Chunk } from "../chunk.ts";
import type { SortDescription } from "../descriptions.ts";
import { GeneratorOperator, type Operator } from "../operator.ts";
import { compareAcross } from "../sort/compare.ts";
import { SortKeys } from "../sort/merge-runs.ts";
import { sortPermutation } from "../sort/permutation.ts";
import type { GroupingSet } from "../steps/aggregating.ts";

/** The groups in the order in which Proton gives them: the last chunk comes first, and rows beyond the limit come at the end. */
function* resultOf(aggregator: Aggregator, final: boolean): Generator<Chunk> {
	const { params } = aggregator;
	if (aggregator.empty && (params.keys.length > 0 || params.emptyResultForEmptySet)) return;
	const blocks = [...aggregator.blocks(final)];
	while (blocks.length > 0) yield blocks.pop()!;
	const overflow = aggregator.overflowBlock(final);
	if (overflow) yield overflow;
}

/** `GROUP BY`. */
export class AggregatingTransform extends GeneratorOperator {
	readonly name: string;
	readonly #input: Operator;
	readonly #params: AggregationParams;
	readonly #final: boolean;
	readonly #inputOrder: SortDescription;
	readonly #groupOrder: SortDescription;

	/** Rows come sorted by `inputOrder`, if that is not empty; then groups are given sorted by `groupOrder` as soon as they are complete. */
	constructor(
		input: Operator,
		header: Header,
		params: AggregationParams,
		final: boolean,
		inputOrder: SortDescription,
		groupOrder: SortDescription,
	) {
		super(header, [input]);
		this.name = inputOrder.length > 0 ? "AggregatingInOrderTransform" : "AggregatingTransform";
		this.#input = input;
		this.#params = params;
		this.#final = final;
		this.#inputOrder = inputOrder;
		this.#groupOrder = groupOrder;
	}

	override totals(): undefined {
		return undefined;
	}

	override extremes(): undefined {
		return undefined;
	}

	protected async *run(): AsyncGenerator<Chunk, void> {
		if (this.#inputOrder.length > 0) {
			yield* this.#inOrder();
			return;
		}
		const aggregator = this.#aggregator();
		const { onlyMerge } = this.#params;
		for await (const { columns, rows } of this.chunks(this.#input)) {
			if (rows === 0 && (onlyMerge || !aggregator.addsEmpty(columns))) continue;
			if (!(onlyMerge ? aggregator.merge(columns, rows) : aggregator.add(columns, rows))) break;
		}
		yield* await whenReady(() => repeating(() => [...resultOf(aggregator, this.#final)]));
	}

	#aggregator(): Aggregator {
		const aggregator = new Aggregator(this.#input.header, this.#params, { countsBytes: this.pace?.limitsMemory });
		this.heldBytes = () => aggregator.heldBytes;
		return aggregator;
	}

	async *#inOrder(): AsyncGenerator<Chunk, void> {
		const aggregator = this.#aggregator();
		const { onlyMerge, maxBlockSize } = this.#params;
		const keys = new SortKeys(this.#inputOrder, this.#input.header);
		let last: readonly Column[] | undefined;
		let prefixes = 0;
		for await (const chunk of this.chunks(this.#input)) {
			const { columns, rows } = chunk;
			if (rows === 0) continue;
			const order = keys.of(columns.map((column) => column.full()));
			const values = order.map(({ column }) => column);
			let start = 0;
			const take = (end: number): void => {
				const part = chunk.slice(start, end);
				if (onlyMerge) aggregator.merge(part.columns, part.rows);
				else aggregator.add(part.columns, part.rows);
				start = end;
			};
			for (let row = 0; row < rows; row++) {
				const isNew =
					row === 0 ? !last || compareAcross(last, 0, values, 0, order) !== 0 : compareAcross(values, row - 1, values, row, order) !== 0;
				if (!isNew) continue;
				if (prefixes === maxBlockSize) {
					if (row > start) take(row);
					yield this.#sorted(aggregator);
					aggregator.reset();
					prefixes = 0;
				}
				prefixes++;
			}
			take(rows);
			last = values.map((column) => column.slice(rows - 1, rows));
		}
		if (prefixes > 0) yield this.#sorted(aggregator);
	}

	/** Groups come in the order of the input if that has all keys; else they have to be sorted. */
	#sorted(aggregator: Aggregator): Chunk {
		let order = Uint32Array.from({ length: aggregator.size }, (_, i) => i);
		if (this.#groupOrder.length > this.#inputOrder.length) {
			const keys = new SortKeys(this.#groupOrder, this.header);
			order = sortPermutation(keys.of(aggregator.columns(order, true)), order.length)?.slice() ?? order;
		}
		return new Chunk(aggregator.columns(order, this.#final), order.length);
	}
}

/**
 * Chunks of several sources in the order in which a single thread of Proton takes them. If each source has one chunk at most, they come one
 * after the other. Otherwise the last source begins, if that is not a set without keys, and then they take turns; the first of them that
 * has more to give comes twice in a row.
 */
function* takeTurns(sources: readonly Iterator<Chunk, void>[], hasKeys: readonly boolean[]): Generator<Chunk, void> {
	const all = sources.map((source, i) => ({
		source,
		chunks: [source.next(), source.next()].flatMap(({ value }) => value ?? []),
		hasKeys: hasKeys[i]!,
	}));
	const queue = [...all.filter((turn) => turn.hasKeys), ...all.filter((turn) => !turn.hasKeys)].filter(({ chunks }) => chunks.length > 0);
	const last = all.at(-1)!;
	if (last.hasKeys && last.chunks.length > 0 && queue.some(({ chunks }) => chunks.length > 1)) {
		queue.unshift(...queue.splice(queue.indexOf(last), 1));
	}
	let isFirst = true;
	for (let turn = queue.shift(); turn; turn = queue.shift()) {
		const { source, chunks } = turn;
		yield chunks.shift()!;
		if (chunks.length === 0) continue;
		const { value } = source.next();
		if (value) chunks.push(value);
		if (isFirst) queue.unshift(turn);
		else queue.push(turn);
		isFirst = false;
	}
}

/** `GROUP BY GROUPING SETS`: groups all rows once for each set of keys. */
export class GroupingSetsTransform extends GeneratorOperator {
	readonly name = "AggregatingTransform";
	readonly #input: Operator;
	readonly #params: AggregationParams;
	readonly #final: boolean;
	readonly #sets: readonly GroupingSet[];

	constructor(input: Operator, header: Header, params: AggregationParams, final: boolean, sets: readonly GroupingSet[]) {
		super(header, [input]);
		this.#input = input;
		this.#params = params;
		this.#final = final;
		this.#sets = sets;
	}

	override totals(): undefined {
		return undefined;
	}

	override extremes(): undefined {
		return undefined;
	}

	protected async *run(): AsyncGenerator<Chunk, void> {
		const params = this.#params;
		const options = { countsBytes: this.pace?.limitsMemory };
		const aggregators = this.#sets.map(({ usedKeys }) => new Aggregator(this.#input.header, { ...params, keys: usedKeys }, options));
		this.heldBytes = () => aggregators.reduce((sum, { heldBytes }) => sum + heldBytes, 0);
		const open = new Set(aggregators);
		for await (const { columns, rows } of this.chunks(this.#input)) {
			for (const aggregator of open) {
				if (rows === 0 && !aggregator.addsEmpty(columns)) continue;
				if (!aggregator.add(columns, rows)) open.delete(aggregator);
				await this.breathe();
			}
			if (open.size === 0) break;
		}
		yield* takeTurns(
			aggregators.map((aggregator, i) => this.#results(aggregator, i)),
			this.#sets.map(({ usedKeys }) => usedKeys.length > 0),
		);
	}

	*#results(aggregator: Aggregator, set: number): Generator<Chunk, void> {
		const { keys, aggregates } = this.#params;
		const { usedKeys } = this.#sets[set]!;
		// A set without columns has no rows either.
		if (usedKeys.length === 0 && aggregates.length === 0) return;
		for (const chunk of resultOf(aggregator, this.#final)) {
			const { columns, rows } = chunk;
			const all: Column[] = [groupingSetColumn(set, rows)];
			for (const [position, name] of keys.entries()) {
				const used = usedKeys.indexOf(name);
				all.push(used >= 0 ? columns[used]! : this.header[position + 1]!.type.fillers(rows));
			}
			all.push(...columns.slice(usedKeys.length));
			yield chunk.with(all, rows);
		}
	}
}

/** Puts states of the same group together. */
export class MergingAggregatedTransform extends GeneratorOperator {
	readonly name = "MergingAggregatedTransform";
	readonly #input: Operator;
	readonly #params: AggregationParams;
	readonly #final: boolean;

	constructor(input: Operator, header: Header, params: AggregationParams, final: boolean) {
		super(header, [input]);
		this.#input = input;
		this.#params = params;
		this.#final = final;
	}

	protected async *run(): AsyncGenerator<Chunk, void> {
		const { keys, aggregates } = this.#params;
		const aggregator = new Aggregator(this.#input.header, this.#params);
		this.heldBytes = () => aggregator.heldBytes;
		for await (const { columns, rows, context } of this.chunks(this.#input)) {
			if (rows === 0) continue;
			if (context?.overflow) aggregator.mergeOverflow(columns, rows);
			else if (!aggregator.merge(columns, rows)) break;
		}
		const names = [...keys, ...aggregates.map(({ name }) => name)];
		const places = this.header.map(({ name }) => names.indexOf(name));
		const arrange = (chunk: Chunk): Chunk => chunk.with(places.map((place) => chunk.columns[place]!));
		const overflow = aggregator.overflowBlock(this.#final);
		if (overflow) yield arrange(overflow);
		if (!aggregator.empty) for (const chunk of aggregator.blocks(this.#final)) yield arrange(chunk);
	}
}
