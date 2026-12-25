import type { Column } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import type { AggregationParams } from "../aggregation-params.ts";
import { Aggregator, finalizeStates, functionsOf, groupingSetColumn } from "../aggregator.ts";
import type { Chunk } from "../chunk.ts";
import { GeneratorOperator, type Operator } from "../operator.ts";

/** Takes the states of all groups and puts them together again with fewer keys. The keys left out have default values. */
abstract class SupergroupTransform extends GeneratorOperator {
	readonly #input: Operator;
	readonly #params: AggregationParams;
	readonly #final: boolean;
	/** Whether the states of the input are still needed when its results have been given. */
	protected readonly keepsStates: boolean = false;
	#set = 0;

	constructor(input: Operator, header: Header, params: AggregationParams, final: boolean) {
		super(header, [input]);
		this.#input = input;
		this.#params = params;
		this.#final = final;
	}

	/** Gives the chunks for all sets of keys but the first, which is that of the input. */
	protected abstract supergroups(first: Chunk, keys: number): Generator<Chunk>;

	/** The totals of the input, as rows of the first set. */
	override totals(): Chunk | undefined {
		const totals = this.#input.totals();
		return totals?.with([groupingSetColumn(0, totals.rows), ...totals.columns]);
	}

	protected async *run(): AsyncGenerator<Chunk, void> {
		const chunks: Chunk[] = [];
		for await (const chunk of this.chunks(this.#input)) if (chunk.rows > 0) chunks.push(chunk);
		if (chunks.length === 0) return;
		const first = chunks.length === 1 ? chunks[0]! : this.#merge(chunks);
		// The states of a chunk go into the next one before they give their results, which may change them.
		const supergroups = this.supergroups(first, this.#params.keys.length);
		for (let chunk: Chunk | undefined = first; chunk; ) {
			const next = supergroups.next().value as Chunk | undefined;
			yield this.#give(chunk, chunk === first && this.keepsStates);
			await this.breathe();
			chunk = next;
		}
	}

	/** Groups again after the keys at some positions were replaced by defaults. */
	protected regroup(chunk: Chunk, left: (key: number) => boolean): Chunk {
		const { keys } = this.#params;
		const { header } = this.#input;
		const columns: Column[] = [...chunk.columns];
		for (const [i, name] of keys.entries()) {
			if (left(i)) continue;
			const position = header.findIndex((column) => column.name === name);
			columns[position] = header[position]!.type.fillers(chunk.rows);
		}
		return this.#merge([chunk.with(columns)]);
	}

	#merge(chunks: readonly Chunk[]): Chunk {
		const aggregator = new Aggregator(this.#input.header, this.#params, { regrouping: true });
		for (const { columns, rows } of chunks) aggregator.merge(columns, rows);
		const { keys, aggregates } = this.#params;
		const names = [...keys, ...aggregates.map(({ name }) => name)];
		const block = aggregator.block(false);
		return block.with(this.#input.header.map(({ name }) => block.columns[names.indexOf(name)]!));
	}

	#give(chunk: Chunk, copies: boolean): Chunk {
		const set = groupingSetColumn(this.#set++, chunk.rows);
		const functions = functionsOf(this.#input.header, this.#params.aggregates);
		return chunk.with([set, ...(this.#final ? finalizeStates(chunk.columns, functions, copies) : chunk.columns)]);
	}
}

/** `ROLLUP(a, b)`: also groups by `a` alone, and by nothing. */
export class RollupTransform extends SupergroupTransform {
	readonly name = "RollupTransform";

	protected *supergroups(first: Chunk, keys: number): Generator<Chunk> {
		let last = first;
		for (let left = keys - 1; left >= 0; left--) {
			last = this.regroup(last, (key) => key < left);
			yield last;
		}
	}
}

/** `CUBE(a, b)`: groups by all subsets of the keys. */
export class CubeTransform extends SupergroupTransform {
	readonly name = "CubeTransform";
	protected override readonly keepsStates = true;

	protected *supergroups(first: Chunk, keys: number): Generator<Chunk> {
		for (let mask = 2 ** keys - 2; mask >= 0; mask--) {
			yield this.regroup(first, (key) => Math.floor(mask / 2 ** (keys - key - 1)) % 2 === 1);
		}
	}
}
