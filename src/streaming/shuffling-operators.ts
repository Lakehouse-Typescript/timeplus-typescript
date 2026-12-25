import { type Column, ColumnLowCardinality } from "../columns/index.ts";
import { bytesToString } from "../common/bstr.ts";
import { intHash64Words, SipHash, updateSipHash, updateWeakHash } from "../common/hash/index.ts";
import { positionsOf } from "../processors/aggregator.ts";
import type { Chunk } from "../processors/chunk.ts";
import { distinctTable } from "../processors/hash-table/choose.ts";
import type { Operator } from "../processors/operator.ts";
import { QueueOperator } from "./queue-operator.ts";

/** Puts rows into `count` lists. `target` says in which list each row goes. */
function listRows(target: ArrayLike<number>, rows: number, count: number): Uint32Array[] {
	const ends = new Uint32Array(count);
	for (let row = 0; row < rows; row++) ends[target[row]!]!++;
	const all = new Uint32Array(rows);
	const lists: Uint32Array[] = [];
	let start = 0;
	for (let i = 0; i < count; i++) {
		lists.push(all.subarray(start, start + ends[i]!));
		start += ends[i]!;
	}
	ends.fill(0);
	for (let row = 0; row < rows; row++) {
		const list = target[row]!;
		lists[list]![ends[list]!++] = row;
	}
	return lists;
}

const pick = (chunk: Chunk, rows: Uint32Array): Chunk =>
	rows.length === chunk.rows
		? chunk
		: chunk.with(
				chunk.columns.map((column) => column.gather(rows)),
				rows.length,
			);

const withoutDictionary = (column: Column): Column => {
	const full = column.full();
	return full instanceof ColumnLowCardinality ? full.decode() : full;
};

/** Numbers of parallel streams are powers of two. */
export function shuffledStreams(most: number): number {
	const wanted = Math.min(most, 256);
	return wanted <= 1 ? 1 : 2 ** Math.ceil(Math.log2(wanted));
}

/** `SHUFFLE BY`: gives rows with the same keys the same number of an input, so that each is a stream of its own from here on. */
export class LightShufflingOperator extends QueueOperator {
	readonly name = "LightShufflingTransform";
	readonly #keys: readonly number[];
	readonly #streams: number;

	/** `streams` is a power of two. */
	constructor(input: Operator, keys: readonly string[], streams: number) {
		super(input.header, input);
		this.#keys = positionsOf(input.header, keys);
		this.#streams = streams;
	}

	override get streams(): number {
		return this.#streams;
	}

	protected take(chunk: Chunk): void {
		const { rows, columns, context } = chunk;
		if (rows === 0) {
			if (!context || context.checkpoint) this.push(chunk);
			else for (let input = 0; input < this.#streams; input++) this.push(chunk.withContext({ input }));
			return;
		}
		const hash = new Uint32Array(rows).fill(0xffffffff);
		for (const key of this.#keys) updateWeakHash(withoutDictionary(columns[key]!), hash, this.header[key]!.type);
		const target = hash.map((value) => intHash64Words(value, 0) & (this.#streams - 1));
		for (const [input, list] of listRows(target, rows, this.#streams).entries()) {
			if (list.length > 0) this.push(pick(chunk, list).withContext({ input }));
		}
	}
}

/** `PARTITION BY`: splits chunks by the keys, and puts the name of the group into the context of each piece. */
export class SubstreamShufflingOperator extends QueueOperator {
	readonly name = "SubstreamShufflingTransform";
	readonly #keys: readonly number[];
	readonly #streams: number;
	readonly #hash = new SipHash();

	constructor(input: Operator, keys: readonly string[], streams: number) {
		super(input.header, input);
		this.#keys = positionsOf(input.header, keys);
		this.#streams = streams;
	}

	override get streams(): number {
		return this.#streams;
	}

	protected take(chunk: Chunk): void {
		const { rows, columns, context } = chunk;
		if (rows === 0) {
			if (!context || context.checkpoint) this.push(chunk);
			else {
				const plain = chunk.withContext({ substream: undefined });
				if (this.#streams === 1) this.push(plain.withContext({ input: undefined }));
				else for (let input = 0; input < this.#streams; input++) this.push(plain.withContext({ input }));
			}
			return;
		}
		const keys = this.#keys.map((position) => columns[position]!.full());
		const table = distinctTable(
			keys,
			this.#keys.map((position) => this.header[position]!.type),
		);
		const groups = new Uint32Array(rows);
		table.insert(keys, rows, groups);
		// The table may give null a number before those of values that came earlier.
		const lists = listRows(groups, rows, table.size).sort((a, b) => a[0]! - b[0]!);
		for (const list of lists) {
			const { substream, input } = this.#nameOf(keys, list[0]!);
			this.push(pick(chunk, list).withContext({ substream, input: this.#streams === 1 ? undefined : input }));
		}
	}

	/** The name of a group is a hash of its keys, which also says in which stream the group is. */
	#nameOf(keys: readonly Column[], row: number): { substream: string; input: number } {
		const hash = this.#hash.reset();
		for (const [i, key] of keys.entries()) updateSipHash(key, row, hash, this.header[this.#keys[i]!]!.type);
		const words = new Uint32Array(4);
		hash.finish128(new Int32Array(words.buffer));
		const substream = bytesToString(new Uint8Array(words.buffer));
		const input = this.#streams === 1 ? 0 : Number(((BigInt(words[1]!) << 32n) | BigInt(words[0]!)) % BigInt(this.#streams));
		return { substream, input };
	}
}
