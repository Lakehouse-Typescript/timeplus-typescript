import type { Column } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import { repeating, whenReady } from "../../functions/not-ready.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { TemporaryData } from "../../storage/temporary-data.ts";
import type { DataType } from "../../types/index.ts";
import type { AggregationParams } from "../aggregation-params.ts";
import { Aggregator, groupingSetColumn } from "../aggregator.ts";
import { hasClearOrder } from "../any-order.ts";
import { Chunk } from "../chunk.ts";
import type { SortDescription } from "../descriptions.ts";
import { ExternalAggregation, type Surroundings } from "../external/external-aggregation.ts";
import { GeneratorOperator, type Operator } from "../operator.ts";
import { compareAcross } from "../sort/compare.ts";
import { SortKeys } from "../sort/merge-runs.ts";
import { sortPermutation } from "../sort/permutation.ts";
import type { GroupingSet } from "../steps/aggregating.ts";
import { takeTurns } from "./grouping-turns.ts";

/** The groups in the order in which Proton gives them: the last chunk comes first, and rows beyond the limit come at the end. */
function* resultOf(aggregator: Aggregator, final: boolean, inAnyOrder = false, late?: ReadonlySet<string>): Generator<Chunk> {
	const { params } = aggregator;
	if (aggregator.empty && (params.keys.length > 0 || params.emptyResultForEmptySet)) return;
	const blocks = [...(inAnyOrder ? aggregator.blocksAsMade(final) : aggregator.blocks(final, late))];
	while (blocks.length > 0) yield blocks.pop()!;
	const overflow = aggregator.overflowBlock(final);
	if (overflow) yield overflow;
}

/** An operator whose groups can go to disk. */
abstract class SpillingOperator extends GeneratorOperator {
	#data: TemporaryData | undefined;

	/** What {@link ExternalAggregation} needs. */
	protected surroundings(): Surroundings {
		return {
			temporaryData: () => {
				this.#data ??= this.pace?.temporaryData?.("Aggregation");
				return this.#data;
			},
			memory: () => this.heldBytes(),
			breathe: () => this.breathe(),
		};
	}

	override close(): void {
		// The query can outlive its inputs. Release the closure that holds all groups on cancellation.
		this.heldBytes = () => 0;
		this.#data?.close();
		super.close();
	}
}

/** `GROUP BY`. */
export class AggregatingTransform extends SpillingOperator {
	readonly name: string;
	/** Set if other threads may help. */
	context: QueryContext | undefined;
	readonly #input: Operator;
	readonly #params: AggregationParams;
	readonly #final: boolean;
	readonly #inputOrder: SortDescription;
	readonly #groupOrder: SortDescription;
	#inAnyOrder = false;
	#late: ReadonlySet<string> | undefined;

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

	override readonly dropsTotals: boolean = true;

	override allowAnyOrder(columns: ReadonlySet<string>): void {
		const typeOf = (key: string): DataType => this.#input.header.find(({ name }) => name === key)!.type;
		const { keys } = this.#params;
		this.#inAnyOrder = keys.length > 0 && keys.every((key) => columns.has(key) && hasClearOrder(typeOf(key)));
	}

	override allowLate(columns: ReadonlySet<string>): void {
		this.#late = columns;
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
		const external = new ExternalAggregation(this.#input.header, this.#params, this.surroundings(), !!this.pace?.limitsMemory);
		const { aggregator } = external;
		this.heldBytes = () => external.heldBytes;
		const { onlyMerge } = this.#params;
		const context = this.context;
		const shared = context?.engine.merges.aggregate?.({
			context,
			input: this.#input,
			params: this.#params,
			aggregator,
			breathe: () => this.breathe(),
			hasTime: () => this.pace?.hasTime?.() ?? true,
			adopt: (operator) => this.pace?.adopt?.(operator),
		});
		if (shared) await shared;
		else
			for await (const { columns, rows } of this.chunks(this.#input)) {
				if (rows === 0 && (onlyMerge || !aggregator.addsEmpty(columns))) continue;
				const goesOn = onlyMerge ? aggregator.merge(columns, rows) : aggregator.add(columns, rows);
				await external.settle(goesOn);
				if (!goesOn) break;
			}
		if (external.isSplit) yield* external.results(this.#final);
		else yield* await whenReady(() => repeating(() => [...resultOf(aggregator, this.#final, this.#inAnyOrder, this.#late)]));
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

/** `GROUP BY GROUPING SETS`: groups all rows once for each set of keys. */
export class GroupingSetsTransform extends SpillingOperator {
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

	override readonly dropsTotals: boolean = true;

	override totals(): undefined {
		return undefined;
	}

	override extremes(): undefined {
		return undefined;
	}

	protected async *run(): AsyncGenerator<Chunk, void> {
		const params = this.#params;
		const around = this.surroundings();
		const aggregations = this.#sets.map(
			({ usedKeys }) => new ExternalAggregation(this.#input.header, { ...params, keys: usedKeys }, around, !!this.pace?.limitsMemory),
		);
		this.heldBytes = () => aggregations.reduce((sum, { heldBytes }) => sum + heldBytes, 0);
		const open = new Set(aggregations);
		let blocks = 0;
		for await (const { columns, rows } of this.chunks(this.#input)) {
			if (rows > 0) blocks++;
			for (const aggregation of open) {
				const { aggregator } = aggregation;
				if (rows === 0 && !aggregator.addsEmpty(columns)) continue;
				const goesOn = aggregator.add(columns, rows);
				await aggregation.settle(goesOn);
				if (!goesOn) open.delete(aggregation);
				await this.breathe();
			}
			if (open.size === 0) break;
		}
		const turns = this.#sets.map(({ usedKeys }, i) => {
			const { isSplit, isOnDisk } = aggregations[i]!;
			return { source: this.#results(aggregations[i]!, i), hasKeys: usedKeys.length > 0, isSplit, isOnDisk };
		});
		yield* takeTurns(turns, blocks > 1);
	}

	async *#results(aggregation: ExternalAggregation, set: number): AsyncGenerator<Chunk, void> {
		const { keys, aggregates } = this.#params;
		const { usedKeys } = this.#sets[set]!;
		// A set without columns has no rows either.
		if (usedKeys.length === 0 && aggregates.length === 0) return;
		const chunks = aggregation.isSplit ? aggregation.results(this.#final) : resultOf(aggregation.aggregator, this.#final);
		for await (const chunk of chunks) {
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
