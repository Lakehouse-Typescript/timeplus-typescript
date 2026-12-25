import type { Header } from "../common/block.ts";
import { type ActionsDag, CompiledActions } from "../interpreter/actions.ts";
import type { CheckpointStates } from "../processors/checkpoint.ts";
import type { Chunk } from "../processors/chunk.ts";
import { type Operator, Transform } from "../processors/operator.ts";
import { inOneStream } from "../processors/operators/shrink-resize.ts";
import type { PipelineModel } from "../processors/pipeline-model.ts";
import type { PlanOutput, PlanStep } from "../processors/plan.ts";
import { TransformStep } from "../processors/steps/step.ts";
import { type Clock, steadyClock } from "./clock.ts";
import { RecentKeys, rawKeys } from "./dedup-keys.ts";

/** What `dedup(stream, key, …, timeout, limit)` says. */
export interface DedupOptions {
	/** Computes the keys. */
	readonly actions: ActionsDag;
	readonly keys: readonly string[];
	/** Keys are forgotten after this many seconds. 0 means never. */
	readonly timeout: number;
	/** No more keys than this are kept. 0 means all. */
	readonly limit: number;
	/** Keys beyond the limit are not forgotten, for the setting `default_hash_table`. */
	readonly hybrid: boolean;
}

/** Leaves out rows with keys that have been seen before. */
export class DedupStep extends TransformStep {
	readonly name = "DedupTransformStep";
	readonly #header: Header;
	readonly options: DedupOptions;

	constructor(input: PlanStep, header: Header, options: DedupOptions) {
		super(input);
		this.#header = header;
		this.options = options;
	}

	get traits() {
		return { distinct: true, sorting: true, singleStream: false, streams: true, rows: false };
	}

	protected override computeOutput([input]: readonly PlanOutput[]): PlanOutput {
		return this.derive(input!, this.#header);
	}

	build([input]: readonly Operator[]): Operator {
		return new DedupTransform(inOneStream(input!), this.header, this.options);
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		return input!.resize(1).simple(this.options.hybrid ? "HybridDedupTransform" : "DedupTransform", this.header);
	}
}

export class DedupTransform extends Transform {
	readonly name: string;
	readonly #actions: CompiledActions;
	readonly #keys: readonly number[];
	/** For each column its position in the input, or among the computed columns, counted from the end of the input. */
	readonly #positions: readonly number[];
	readonly #recent: RecentKeys;

	constructor(input: Operator, header: Header, options: DedupOptions, clock: Clock = steadyClock) {
		super(header, input);
		const { actions, keys, timeout, limit, hybrid } = options;
		this.name = hybrid ? "HybridDedupTransform" : "DedupTransform";
		this.#actions = new CompiledActions(actions, input.header);
		const computed = this.#actions.header.map(({ name }) => name);
		const given = input.header.map(({ name }) => name);
		this.#keys = keys.map((name) => computed.indexOf(name));
		this.#positions = header.map(({ name }) => (given.includes(name) ? given.indexOf(name) : given.length + computed.indexOf(name)));
		this.#recent = new RecentKeys(timeout * 1000, hybrid ? 0 : limit, clock);
		this.heldBytes = () => this.#recent.byteSize;
	}

	/** The rows with new keys. */
	protected transform(chunk: Chunk): Chunk {
		const { rows, columns } = chunk;
		const computed = this.#actions.run(columns, rows).columns;
		const all = [...columns, ...computed];
		const picked = this.#positions.map((position) => all[position]!);
		if (rows === 0) {
			chunk.context?.checkpoint?.save(this.node, 1, (output) => this.#recent.save(output));
			return chunk.with(picked);
		}
		const types = this.#keys.map((position) => this.#actions.header[position]!.type);
		const keys = rawKeys(
			this.#keys.map((position) => computed[position]!),
			types,
			rows,
		);
		this.#recent.forget();
		const mask = new Uint8Array(rows);
		const count = this.#recent.add(keys, mask);
		if (count === rows) return chunk.with(picked);
		return chunk.with(
			picked.map((column) => column.filter(mask, count)),
			count,
		);
	}

	override get hasState(): boolean {
		return true;
	}

	override restore(states: CheckpointStates): void {
		states.load(this.node, (input) => this.#recent.load(input));
	}
}
