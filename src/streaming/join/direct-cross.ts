import type { Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { type Chunk, emptyChunk } from "../../processors/chunk.ts";
import type { JoinDescription } from "../../processors/descriptions.ts";
import { HashJoin } from "../../processors/join/hash-join.ts";
import { Joiner } from "../../processors/join/joiner.ts";
import { RightRows } from "../../processors/join/right-rows.ts";
import { GeneratorOperator, type Operator } from "../../processors/operator.ts";
import type { PlanStep } from "../../processors/plan.ts";
import type { PlanRun } from "../../processors/run.ts";
import { FilledJoinStep } from "../../processors/steps/join.ts";
import { StreamTable } from "../../storage/stream/table.ts";
import type { Table } from "../../storage/table.ts";

/** The rows that a stream has at a moment. */
export class TableSnapshot {
	readonly #table: Table;
	readonly #start: () => Promise<PlanRun>;
	readonly #isCached: boolean;
	/** How far the parts of each shard went when the stream was read. */
	#progress: readonly number[] | undefined;

	/** `start` reads the rows. With `isCached` they are only read again if there are new ones. */
	constructor(table: Table, start: () => Promise<PlanRun>, isCached: boolean) {
		this.#table = table;
		this.#start = start;
		this.#isCached = isCached;
	}

	/** Reads the stream; nothing if its rows are the same as before. */
	async read(): Promise<Chunk[] | undefined> {
		const table = this.#table;
		if (!(table instanceof StreamTable)) {
			throw new DbError("NOT_IMPLEMENTED", `Get all rows are not supported by storage ${table.engine}`);
		}
		const progress = table.shards.map(({ committedSn }) => committedSn);
		if (this.#isCached && this.#progress?.every((sn, shard) => sn === progress[shard])) return undefined;
		// Rows that are left come without a new record.
		this.#progress = table.shards.some(({ hasRowsLeft }) => hasRowsLeft) ? undefined : progress;
		const chunks: Chunk[] = [];
		for await (const chunk of await this.#start()) if (chunk.rows > 0) chunks.push(chunk);
		return chunks;
	}
}

/**
 * Gives all pairs of rows in chunks of at most `limit` rows, or in one chunk if it is 0. Like in Proton, a chunk that begins in the
 * middle of the rows of the right side has only as many rows as if all left rows that follow began there as well.
 */
function* joinAll(joiner: Joiner, chunk: Chunk, limit: number): Iterable<Chunk> {
	const { rows } = joiner.right;
	if (rows === 0) return;
	for (let row = 0, other = 0; row < chunk.rows; ) {
		const all = (chunk.rows - row) * (rows - other);
		const count = limit > 0 ? Math.min(all, limit) : all;
		const left = new Uint32Array(count);
		const right = new Uint32Array(count);
		for (let at = 0; at < count; at++) {
			left[at] = row;
			right[at] = other;
			if (++other === rows) {
				other = 0;
				row++;
			}
		}
		yield joiner.combine(chunk, { left, right, count });
	}
}

/** Joins each chunk of the left side with all rows that the right one has at that moment. */
class DirectCrossOperator extends GeneratorOperator {
	readonly name = "JoiningTransform";
	readonly #join: JoinDescription;
	readonly #right: Header;
	readonly #snapshot: TableSnapshot;

	constructor(header: Header, left: Operator, right: Header, join: JoinDescription, snapshot: TableSnapshot) {
		super(header, [left]);
		this.#join = join;
		this.#right = right;
		this.#snapshot = snapshot;
	}

	protected async *run(): AsyncGenerator<Chunk, void> {
		const [left] = this.inputs;
		let joiner: Joiner | undefined;
		for await (const chunk of this.chunks(left!)) {
			const { context } = chunk;
			if (chunk.rows === 0) {
				yield emptyChunk(this.header, context);
				continue;
			}
			const snapshot = await this.#snapshot.read();
			if (snapshot) {
				const right = new RightRows(this.#right);
				for (const { columns, rows } of snapshot) right.add(columns, rows);
				joiner = new Joiner(right, this.#join, left!.header);
			}
			let last: Chunk | undefined;
			for (const joined of joinAll(joiner!, chunk, this.#join.maxBlockSize)) {
				if (last) yield last;
				last = joined;
				await this.breathe();
			}
			// The watermark and the like are about all rows, so the last ones carry them.
			if (!last) yield emptyChunk(this.header, context);
			else yield context ? last.withContext(context) : last;
		}
	}
}

/** `CROSS JOIN` with a stream: its rows are read again and again, and not kept. */
export class DirectCrossStep extends FilledJoinStep {
	readonly #right: Header;
	readonly #snapshot: TableSnapshot;

	constructor(left: PlanStep, right: Header, join: JoinDescription, snapshot: TableSnapshot) {
		super(left, new HashJoin(join, right), join, "DirectCrossJoin", "JOIN");
		this.#right = right;
		this.#snapshot = snapshot;
	}

	override build([left]: readonly Operator[]): Operator {
		return new DirectCrossOperator(this.header, left!, this.#right, this.join, this.#snapshot);
	}
}
