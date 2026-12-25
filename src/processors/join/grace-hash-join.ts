import { type Column, ColumnLowCardinality, concatColumns } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { updateWeakHash } from "../../common/hash/columns.ts";
import { crc32cWords } from "../../common/hash/crc.ts";
import type { TemporaryData } from "../../storage/temporary-data.ts";
import { Chunk } from "../chunk.ts";
import type { JoinDescription } from "../descriptions.ts";
import { fits, noLimits } from "../limits.ts";
import { plainColumn } from "../plain-column.ts";
import { keepNumberWidth, type Making } from "./counted-size.ts";
import { HashJoin } from "./hash-join.ts";
import { type JoinProbe, type JoinSide, positionOf } from "./join.ts";
import { type MakeWaitingRows, type RowsBlock, type WaitingRows, waitingRows } from "./waiting-rows.ts";

export interface BucketSettings {
	/** `grace_hash_join_initial_buckets` */
	readonly initial: number;
	/** `grace_hash_join_max_buckets` */
	readonly max: number;
}

/** Rows of both sides that wait until those of all buckets before are joined. */
interface Bucket {
	readonly left: WaitingRows;
	readonly right: WaitingRows;
}

/** The rows of some blocks in one. Dictionaries have only the values that are used then. */
function putTogether(blocks: readonly RowsBlock[], rows: number): Column[] {
	return blocks[0]!.columns.map((first, i) => {
		const parts = blocks.map(({ columns }) => columns[i]!);
		if (!(first instanceof ColumnLowCardinality)) return concatColumns(parts);
		const builder = first.builder(rows);
		for (const part of parts) builder.appendRange(part, 0, part.size);
		const whole = builder.finish();
		keepNumberWidth(whole, first);
		return whole;
	});
}

/** Room that Proton makes for the rows of one of `buckets` before it looks at them: a tenth more than if all get the same. */
const roomFor = (rows: number, buckets: number): Making => ({ by: "rows", reserved: Math.floor((rows * 1.1) / buckets) });

const nextPowerOfTwo = (value: number): number => 2 ** Math.ceil(Math.log2(value));

/** Tells the bucket of each row by the keys of the row. The number of buckets is a power of two. */
class Splitter {
	readonly #keys: readonly number[];
	readonly #header: Header;

	constructor(header: Header, keys: readonly string[]) {
		this.#header = header;
		this.#keys = keys.map((name) => positionOf(header, name));
	}

	/** The rows of each bucket, in their order. */
	split({ columns, rows }: RowsBlock, buckets: number): (index: number) => RowsBlock {
		if (buckets === 1) return () => ({ columns, rows });
		const hashes = new Uint32Array(rows).fill(0xffffffff);
		for (const key of this.#keys) updateWeakHash(plainColumn(columns[key]!), hashes, this.#header[key]!.type);
		const ends = new Uint32Array(buckets + 1);
		const mask = buckets - 1;
		for (let row = 0; row < rows; row++) {
			hashes[row] = crc32cWords(-1, hashes[row]!, 0) & mask;
			ends[hashes[row]! + 1]!++;
		}
		for (let i = 1; i <= buckets; i++) ends[i]! += ends[i - 1]!;
		const starts = ends.slice();
		const order = new Uint32Array(rows);
		for (let row = 0; row < rows; row++) order[starts[hashes[row]!]!++] = row;
		return (index) => {
			const own = order.subarray(ends[index], ends[index + 1]);
			return { columns: own.length === rows ? columns : columns.map((column) => column.gather(own)), rows: own.length };
		};
	}
}

/**
 * `join_algorithm = 'grace_hash'`: rows are put into buckets by their keys, and only one bucket at a time is in a hash table. The rows of
 * the others wait on disk. If a bucket gets too large, there are twice as many from then on, so that about half of its rows go to a later
 * one. The rows of the left side are split in the same way.
 */
export class GraceHashJoin implements JoinSide {
	readonly #join: JoinDescription;
	readonly #left: Splitter;
	readonly #right: Splitter;
	readonly #header: Header;
	readonly #newLeft: MakeWaitingRows;
	readonly #newRight: MakeWaitingRows;
	readonly #max: number;
	readonly #buckets: Bucket[] = [];
	#current = 0;
	#hash: HashJoin;

	/** Without `data` the rows wait in memory. */
	constructor(join: JoinDescription, left: Header, right: Header, settings: BucketSettings, data: TemporaryData | undefined) {
		const [clause] = join.clauses;
		this.#join = join;
		this.#header = right;
		this.#left = new Splitter(left, clause!.leftKeys);
		this.#right = new Splitter(right, clause!.rightKeys);
		this.#newLeft = waitingRows(left, data);
		this.#newRight = waitingRows(right, data);
		this.#max = settings.max;
		this.#grow(nextPowerOfTwo(Math.min(Math.max(settings.initial, 1), settings.max)));
		this.#hash = this.#newHash(0);
	}

	/** Bytes in memory, where rows that wait are not counted. */
	get byteSize(): number {
		return this.#hash.byteSize;
	}

	get empty(): boolean {
		return this.#hash.empty && this.#buckets.every(({ right }) => right.empty);
	}

	#newHash(expected: number): HashJoin {
		return new HashJoin({ ...this.#join, limits: noLimits }, this.#header, { counts: true, keepsKeys: true, expected });
	}

	#grow(count: number): void {
		while (this.#buckets.length < count) this.#buckets.push({ left: this.#newLeft(), right: this.#newRight() });
	}

	add(columns: readonly Column[], rows: number): void {
		if (rows > 0) this.#add({ columns: columns.map((column) => column.full()), rows });
	}

	#add(block: RowsBlock): void {
		const buckets = this.#buckets.length;
		const own = this.#splitRight(block);
		if (own.rows === 0) return;
		const keys = this.#hash.size;
		this.#hash.add(own.columns, own.rows, roomFor(block.rows, buckets));
		// One key cannot be split.
		if (this.#hash.size < 2 || fits(this.#join.limits, this.#hash.size, this.#hash.countedBytes)) return;
		if (2 * buckets > this.#max) {
			throw new DbError(
				"LIMIT_EXCEEDED",
				`Too many grace hash join buckets (${2 * buckets} > ${this.#max}), consider increasing grace_hash_join_max_buckets or max_rows_in_join/max_bytes_in_join`,
			);
		}
		this.#grow(2 * buckets);
		const blocks = this.#hash.rows.take().map(({ columns }) => ({ columns, rows: columns[0]!.size }));
		this.#hash = this.#newHash(keys);
		const kept = blocks.map((each) => this.#splitRight(each));
		const rows = kept.reduce((sum, each) => sum + each.rows, 0);
		if (rows === 0) return;
		if (kept.length === 1) this.#hash.add(kept[0]!.columns, rows, roomFor(blocks[0]!.rows, 2 * buckets));
		else this.#hash.add(putTogether(kept, rows), rows, { by: "pieces", reserved: rows });
	}

	/** Gives the rows of the bucket that is at work now. Those of later ones have to wait. */
	#splitRight(block: RowsBlock): RowsBlock {
		return this.#split(block, this.#right, ({ right }) => right);
	}

	#split(block: RowsBlock, splitter: Splitter, side: (bucket: Bucket) => WaitingRows): RowsBlock {
		const parts = splitter.split(block, this.#buckets.length);
		for (let i = this.#current + 1; i < this.#buckets.length; i++) {
			const part = parts(i);
			if (part.rows > 0) side(this.#buckets[i]!).write(part);
		}
		return parts(this.#current);
	}

	/** Joins with the bucket that is at work now. Rows of the left side for later ones have to wait. */
	probe(_join: JoinDescription, left: Header): JoinProbe {
		const probe = this.#hash.probe(this.#join, left);
		return {
			join: (chunk) => this.#joinWith(probe, chunk),
			unmatched: () => probe.unmatched(),
		};
	}

	#joinWith(probe: JoinProbe, chunk: Chunk): Iterable<Chunk> {
		if (chunk.rows === 0) return probe.join(chunk);
		const block = { columns: chunk.columns.map((column) => column.full()), rows: chunk.rows };
		const own = this.#split(block, this.#left, ({ left }) => left);
		return own.rows === 0 ? [] : probe.join(chunk.with(own.columns, own.rows));
	}

	/** Goes on to the next bucket. Returns false if there is none left. `breathe` is called now and then. */
	async advance(breathe: () => Promise<void>): Promise<boolean> {
		const keys = this.#hash.size;
		while (++this.#current < this.#buckets.length) {
			const { left, right } = this.#buckets[this.#current]!;
			if (left.empty && right.empty) continue;
			this.#hash = this.#newHash(keys);
			for (let block = right.read(); block; block = right.read()) {
				this.#add(block);
				await breathe();
			}
			return true;
		}
		return false;
	}

	/** The rows of the left side that have waited for the bucket that is at work now. */
	*waiting(): Generator<Chunk, void> {
		const { left } = this.#buckets[this.#current]!;
		for (let block = left.read(); block; block = left.read()) yield new Chunk(block.columns, block.rows);
	}
}
