import type { Block, Header } from "../../common/block.ts";
import { Chunk } from "../../processors/chunk.ts";
import { constantCondition, rowFilter } from "../../processors/filter.ts";
import { GeneratorOperator, type Next, Operator } from "../../processors/operator.ts";
import { addComputed, concatBlocks, filterRows, pickColumns, reversedRows, runActions } from "./blocks.ts";
import { mergeSorted, WrongSign } from "./merge-rows.ts";
import type { MergingRules } from "./merging-rules.ts";
import { PartStream, type ReadFilter, type ReadPlan } from "./part-stream.ts";
import type { SelectedPart } from "./select.ts";

export interface ReadOptions {
	/** Name of Proton's source, which errors mention. */
	readonly name: string;
	readonly header: Header;
	readonly plan: Omit<ReadPlan, "onRead">;
	/** Rows that belong to the sample. Applied at the very end. */
	readonly sample?: ReadFilter | undefined;
	/** Adds rows and bytes to the progress of the query. */
	readonly count: (rows: number, bytes: number) => void;
}

const emptyChunk = (header: Header): Chunk =>
	new Chunk(
		header.map(({ type }) => type.createColumn()),
		0,
	);

/** Opens parts, and closes those that are open when the query ends. */
class OpenParts {
	readonly #plan: ReadPlan;
	readonly #waiting: Set<SelectedPart>;
	readonly #open = new Set<PartStream>();

	constructor(parts: readonly SelectedPart[], { plan, count }: ReadOptions) {
		this.#plan = { ...plan, onRead: count };
		this.#waiting = new Set(parts);
		// The files have to stay until they are read.
		for (const { part } of parts) part.readers++;
	}

	open(selected: SelectedPart): PartStream {
		const stream = new PartStream(selected, this.#plan);
		this.#waiting.delete(selected);
		this.#open.add(stream);
		return stream;
	}

	close(stream: PartStream): void {
		if (!this.#open.delete(stream)) return;
		stream.close();
		stream.part.readers--;
	}

	closeAll(): void {
		for (const { part } of this.#waiting) part.readers--;
		this.#waiting.clear();
		for (const stream of this.#open) this.close(stream);
	}
}

/** Takes the rows of the sample and the columns of the result. */
function finish(block: Block, { header, sample }: ReadOptions): Chunk {
	if (sample) {
		const { column } = runActions(sample.actions, block).find(sample.column)!;
		if (constantCondition(column) !== true) {
			const { mask, count } = rowFilter(column);
			if (count < block.rows) block = filterRows(block, mask, count);
		}
	}
	return new Chunk(
		header.map(({ name }) => block.find(name)!.column),
		block.rows,
	);
}

/** Reads parts one after the other. */
export class ReadPartsOperator extends Operator {
	readonly name: string;
	override readonly countsItself = true;
	/** What it was made with, for those who read the parts in other ways. */
	readonly options: ReadOptions;
	readonly parts: readonly SelectedPart[];
	readonly #left: SelectedPart[];
	readonly #files: OpenParts;
	#stream: PartStream | undefined;

	constructor(parts: readonly SelectedPart[], options: ReadOptions) {
		super(options.header);
		this.name = options.name;
		this.options = options;
		this.parts = parts;
		this.#left = parts.toReversed();
		this.#files = new OpenParts(parts, options);
	}

	next(): Next {
		for (;;) {
			if (!this.#stream) {
				const part = this.#left.pop();
				if (!part) return undefined;
				this.#stream = this.#files.open(part);
			}
			const block = this.#stream.next();
			if (block instanceof Promise) return block.then((late) => (late ? this.#chunk(late) : this.next()));
			if (block) return this.#chunk(block);
			this.#files.close(this.#stream);
			this.#stream = undefined;
		}
	}

	#chunk(block: Block): Chunk {
		return block.rows > 0 ? finish(block, this.options) : emptyChunk(this.header);
	}

	override close(): void {
		this.#files.closeAll();
	}

	override totals(): undefined {
		return undefined;
	}

	override extremes(): undefined {
		return undefined;
	}
}

export interface MergeGroup {
	readonly parts: readonly SelectedPart[];
	/** False if the rows are given as they are, part by part. */
	readonly merges: boolean;
}

export interface MergeReadOptions extends ReadOptions {
	/** Parts whose rows are merged with each other. The groups come one after the other. */
	readonly groups: readonly MergeGroup[];
	/** What the merge works on: the columns of the result and those that only the merge or the sample needs. */
	readonly merged: Header;
	/** Columns of the sorting key, and what computes them. */
	readonly keys: readonly string[];
	readonly keyActions: ReadFilter["actions"];
	/** What becomes of rows with the same key. */
	readonly rules: MergingRules;
	/** Which of the keys is the version of a row, or -1. */
	readonly versionKey: number;
	/** Gives the rows of the result the other way round. */
	readonly turnsAround: boolean;
}

/** Reads parts at the same time and gives their rows in the order of the sorting key. */
export class MergePartsOperator extends GeneratorOperator {
	name: string;
	override readonly countsItself = true;
	readonly #options: MergeReadOptions;
	readonly #files: OpenParts;

	constructor(options: MergeReadOptions) {
		super(options.header);
		this.name = options.name;
		this.#options = options;
		this.#files = new OpenParts(
			options.groups.flatMap(({ parts }) => parts),
			options,
		);
	}

	/** Blocks of one part that have rows. */
	async *#blocks(part: SelectedPart): AsyncGenerator<Block, void> {
		const { merged, keyActions } = this.#options;
		const names = merged.map(({ name }) => name);
		const stream = this.#files.open(part);
		for (;;) {
			const next = stream.next();
			const block = next instanceof Promise ? await next : next;
			if (!block) break;
			if (block.rows > 0) yield pickColumns(addComputed(keyActions, block), names);
			await this.breathe();
		}
		this.#files.close(stream);
	}

	async *#rows({ parts, merges }: MergeGroup): AsyncGenerator<Block, void> {
		const { plan, merged, keys, rules, versionKey } = this.#options;
		const inputs = parts.map((part) => this.#blocks(part));
		if (!merges) {
			for (const input of inputs) yield* input;
			return;
		}
		const next = async (input: AsyncGenerator<Block, void>): Promise<Block | undefined> => (await input.next()).value ?? undefined;
		const sources = inputs.map((input) => ({ next: () => next(input) }));
		yield* mergeSorted(sources, {
			header: merged,
			keys,
			directions: keys.map(() => (plan.reversed ? -1 : 1)),
			rules,
			versionKey,
			maxRows: plan.maxRows,
			maxBytes: 0,
			onlyPositive: true,
		});
	}

	protected async *run(): AsyncGenerator<Chunk, void> {
		const { groups, turnsAround } = this.#options;
		const blocks: Block[] = [];
		try {
			for (const group of groups) {
				for await (const block of this.#rows(group)) {
					await this.breathe();
					if (turnsAround) blocks.push(block);
					else yield finish(block, this.#options);
				}
			}
		} catch (error) {
			// Proton merges in a step of its own.
			if (error instanceof WrongSign) this.name = "CollapsingSortedTransform";
			throw error;
		}
		if (blocks.length > 0) yield finish(reversedRows(concatBlocks(blocks)), this.#options);
	}

	override close(): void {
		this.#files.closeAll();
	}

	override totals(): undefined {
		return undefined;
	}

	override extremes(): undefined {
		return undefined;
	}
}
