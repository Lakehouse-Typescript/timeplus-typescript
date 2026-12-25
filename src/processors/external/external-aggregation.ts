import type { Header } from "../../common/block.ts";
import { formatReadableSize } from "../../common/readable.ts";
import { repeating, whenReady } from "../../functions/not-ready.ts";
import { ColumnCodec } from "../../serialization/column-codec.ts";
import type { TemporaryData, TemporaryFile } from "../../storage/temporary-data.ts";
import { type AggregationParams, aggregatedHeader } from "../aggregation-params.ts";
import { Aggregator } from "../aggregator.ts";
import type { Chunk } from "../chunk.ts";

/** What an operator lends to its aggregations. */
export interface Surroundings {
	/** Files, or nothing where there is no disk for them. */
	temporaryData(): TemporaryData | undefined;
	/** Bytes that all groups of the operator take. */
	memory(): number;
	/** To be called now and then, so that others get their turn. */
	breathe(): Promise<void>;
}

/**
 * Lets the groups of a `GROUP BY` go to disk when they take more than `max_bytes_before_external_group_by`. Each file has the groups of
 * 256 buckets one after the other, so that only one bucket of all files has to be in memory to put them together.
 */
export class ExternalAggregation {
	readonly aggregator: Aggregator;
	readonly #params: AggregationParams;
	/** Keys and states. */
	readonly #header: Header;
	readonly #codec: ColumnCodec;
	readonly #around: Surroundings;
	#data: TemporaryData | undefined;
	readonly #files: TemporaryFile[] = [];
	/** Has the groups of one bucket of all files. */
	#merged: Aggregator | undefined;

	constructor(input: Header, params: AggregationParams, around: Surroundings, countsBytes: boolean) {
		this.aggregator = new Aggregator(input, params, { countsBytes: countsBytes || params.externalFrom > 0 });
		this.#params = params;
		this.#header = aggregatedHeader(input, { ...params, onlyMerge: false }, false);
		this.#codec = new ColumnCodec(this.#header.slice(0, params.keys.length).map(({ type }) => type));
		this.#around = around;
	}

	get heldBytes(): number {
		return this.aggregator.heldBytes + (this.#merged?.heldBytes ?? 0);
	}

	/** Tells whether groups come in buckets, and not all at once. */
	get isSplit(): boolean {
		return this.aggregator.isSplit;
	}

	/** Whether some groups are on the disk. */
	get isOnDisk(): boolean {
		return this.#files.length > 0;
	}

	/** To be called after each chunk; `goesOn` is false if that was the last one because there are too many groups. */
	async settle(goesOn: boolean): Promise<void> {
		const { externalFrom, manyGroups, manyBytes } = this.#params;
		if (externalFrom === 0) return;
		const { aggregator } = this;
		const isLarge = (manyGroups > 0 && aggregator.size >= manyGroups) || (manyBytes > 0 && aggregator.heldBytes >= manyBytes);
		if (!isLarge) return;
		aggregator.split();
		if (!goesOn || !aggregator.isSplit) return;
		const memory = this.#around.memory();
		if (memory > externalFrom) await this.#write(memory);
	}

	/** Writes all groups to a new file. */
	async #write(memory: number): Promise<void> {
		this.#data ??= this.#around.temporaryData();
		const data = this.#data;
		if (!data) return;
		const start = performance.now();
		const { aggregator } = this;
		const file = data.create(memory);
		data.log("debug", "Aggregator", `Writing part of aggregation data into temporary file ${file.path}`);
		const { size } = aggregator;
		const { groups, ends } = aggregator.buckets();
		let largest = { rows: 0, size: 0 };
		const write = (rows: number, fill: Parameters<TemporaryFile["write"]>[1]): void => {
			const before = file.size;
			file.write(rows, fill);
			if (file.size - before > largest.size) largest = { rows, size: file.size - before };
		};
		for (let bucket = 0; bucket + 1 < ends.length; bucket++) {
			const some = groups.subarray(ends[bucket]!, ends[bucket + 1]!);
			write(some.length, (output) => {
				if (some.length === 0) return;
				this.#codec.write(output, aggregator.keys(some), 0, some.length);
				aggregator.save(some, output);
			});
			await this.#around.breathe();
		}
		if (this.#params.overflowRow) write(1, (output) => aggregator.saveOverflow(output));
		data.log("debug", "Aggregator", `Max size of temporary block: ${largest.rows} rows, ${formatReadableSize(largest.size)}.`);
		aggregator.release();
		data.countWritten(file);
		this.#files.push(file);
		data.log("information", "Aggregator", written(file, size, (performance.now() - start) / 1000));
	}

	/** Gives all groups, one bucket after the other. Only for an aggregation that {@link isSplit}. */
	async *results(final: boolean): AsyncGenerator<Chunk, void> {
		if (this.#files.length > 0) {
			await this.#write(this.#around.memory());
			yield* this.#merge(final);
			return;
		}
		const { aggregator } = this;
		const overflow = await ready(() => aggregator.overflowBlock(final));
		if (overflow) yield overflow;
		const { groups, ends } = aggregator.buckets();
		for (let bucket = 0; bucket + 1 < ends.length; bucket++) {
			const some = groups.subarray(ends[bucket]!, ends[bucket + 1]!);
			if (some.length > 0) yield await ready(() => aggregator.chunk(some, final));
		}
	}

	async *#merge(final: boolean): AsyncGenerator<Chunk, void> {
		const data = this.#data!;
		const files = this.#files;
		data.countMerge();
		const sum = (of: "packed" | "size"): string => formatReadableSize(files.reduce((total, file) => total + file[of], 0));
		data.log(
			"debug",
			"AggregatingTransform",
			`Will merge ${files.length} temporary files of size ${sum("packed")} compressed, ${sum("size")} uncompressed.`,
		);
		const params: AggregationParams = { ...this.#params, onlyMerge: true, maxRowsToGroupBy: 0 };
		const buckets = files[0]!.blocks.length - (params.overflowRow ? 1 : 0);
		for (let bucket = 0; bucket < buckets; bucket++) {
			const merged = new Aggregator(this.#header, { ...params, overflowRow: false }, { regrouping: true, countsBytes: true });
			this.#merged = merged;
			for (const file of inTurns(files, bucket)) {
				const block = file.read();
				// The query was stopped meanwhile.
				if (!block) return;
				const { rows, input } = block;
				if (rows > 0) merged.mergeSaved(this.#codec.read(input, rows), rows, input);
				await this.#around.breathe();
			}
			if (merged.size > 0) yield await ready(() => merged.block(final));
		}
		if (!params.overflowRow) return;
		const rest = new Aggregator(this.#header, params);
		for (const file of files) {
			const block = file.read();
			if (block) rest.mergeSavedOverflow(block.input);
		}
		yield (await ready(() => rest.overflowBlock(final)))!;
	}
}

/** The order in which a single thread of Proton gets to the files: the first buckets come while it still starts to read. */
function inTurns(files: readonly TemporaryFile[], bucket: number): readonly TemporaryFile[] {
	if (bucket < 2) return files.toReversed();
	return bucket === 2 ? [...files.slice(1), files[0]!] : files;
}

/** Makes results, once more if a function of users has to wait for something. */
const ready = <T>(make: () => T): T | Promise<Awaited<T>> => whenReady(() => repeating(make));

function written({ packed, size }: TemporaryFile, rows: number, seconds: number): string {
	const perSecond = (amount: number): string => `${formatReadableSize(amount / seconds)}/sec.`;
	return (
		`Written part in ${seconds.toFixed(3)} sec., ${rows} rows, ${formatReadableSize(size)} uncompressed, ${formatReadableSize(packed)} compressed, ` +
		`${(size / rows).toFixed(3)} uncompressed bytes per row, ${(packed / rows).toFixed(3)} compressed bytes per row, ` +
		`compression rate: ${(size / packed).toFixed(3)} (${(rows / seconds).toFixed(3)} rows/sec., ${perSecond(size)} uncompressed, ${perSecond(packed)} compressed)`
	);
}
