import { type Column, ColumnVector } from "../../columns/index.ts";
import { Block, type Header, type NameAndType } from "../../common/block.ts";
import type { ByteReader, ByteWriter } from "../../common/bytes.ts";
import { sleep } from "../../connectors/timing.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { Chunk } from "../../processors/chunk.ts";
import type { Next } from "../../processors/operator.ts";
import { type SourceFacts, StreamingSource } from "../../processors/streaming-source.ts";
import { type Clock, steadyClock } from "../../streaming/clock.ts";
import type { Traffic } from "../activity.ts";
import type { ColumnsDescription } from "../columns.ts";
import { DefaultsFiller } from "../defaults.ts";
import { randomColumn } from "./columns.ts";
import { type RandomPart, randomParts } from "./parts.ts";
import type { Pcg64 } from "./pcg64.ts";

export interface RandomSourceOptions {
	readonly random: Pcg64;
	readonly columns: ColumnsDescription;
	readonly context: QueryContext;
	readonly shard: number;
	/** Rows of a chunk if there is no limit for the speed. */
	readonly blockSize: number;
	/** Without it, rows come as fast as possible and end. */
	readonly streaming: boolean;
	/** 0 is as fast as possible. */
	readonly rowsPerSecond: number;
	/** Rows of a second come in portions, one for each of so many milliseconds. */
	readonly interval: number;
	/** All rows that there are; 0 means that they do not end. */
	readonly total: number;
	readonly maxBytes: number;
	/** Counts the rows that are made. */
	readonly traffic?: Traffic;
	readonly clock?: Clock;
}

/** Slower than one row in about a day is the same as 0. */
const SLOWEST = 1e-5;
/** Milliseconds after which a silent source gives a sign of life. */
const LONGEST_SILENCE = 100;
const sequence = "_tp_sn";
const eventTime = "_tp_time";
const shardColumn = "_tp_shard";

/** Tells how many rows are due. */
interface Pace {
	/** Rows to give now; 0 if it is too early. */
	take(now: number): number;
	/** When the next rows are due. */
	readonly due: number;
}

const unlimited = (rows: number): Pace => ({ take: () => rows, due: 0 });

/** Less than one row in a second. */
class SlowPace implements Pace {
	due: number;
	readonly #interval: number;

	constructor(rowsPerSecond: number, now: number) {
		this.due = now;
		this.#interval = Math.trunc(1000 / rowsPerSecond);
	}

	take(now: number): number {
		if (now < this.due) return 0;
		this.due += this.#interval;
		return 1;
	}
}

/** Portions of the same size over a second, but the first one has what is left after dividing, and more time. */
class EvenPace implements Pace {
	due: number;
	readonly #count: number;
	readonly #interval: number;
	readonly #rows: number;
	readonly #rowsLeft: number;
	#portion = 0;

	constructor(rowsPerSecond: number, interval: number, now: number) {
		this.due = now;
		this.#interval = interval;
		this.#count = Math.trunc(1000 / interval);
		this.#rows = Math.trunc(rowsPerSecond / this.#count);
		this.#rowsLeft = rowsPerSecond % this.#count;
	}

	take(now: number): number {
		if (now <= this.due) return 0;
		const isFirst = this.#portion === 0;
		this.#portion = (this.#portion + 1) % this.#count;
		this.due += isFirst ? this.#interval + (1000 % this.#interval) : this.#interval;
		return isFirst ? this.#rows + this.#rowsLeft : this.#rows;
	}
}

/** One of the sources of a random stream. */
export class RandomSource extends StreamingSource {
	readonly name = "Random";
	readonly #options: RandomSourceOptions;
	readonly #clock: Clock;
	readonly #pace: Pace;
	readonly #parts: readonly RandomPart[];
	readonly #defaults: DefaultsFiller;
	readonly #total: number;
	#given = 0;
	/** The number of the last chunk, which stands for the sequence number of its rows. */
	#sequence = 0;
	#givenTime = 0;

	constructor(header: Header, options: RandomSourceOptions) {
		super(header);
		const { columns, context, streaming, rowsPerSecond, interval, blockSize, total, clock = steadyClock } = options;
		this.#options = options;
		this.#clock = clock;
		this.#total = streaming || total > 0 ? total : blockSize;
		const isUnlimited = !streaming || Math.abs(rowsPerSecond) < SLOWEST;
		if (isUnlimited) this.#pace = unlimited(blockSize);
		else if (rowsPerSecond < 1) this.#pace = new SlowPace(rowsPerSecond, clock());
		else this.#pace = new EvenPace(Math.trunc(rowsPerSecond), interval, clock());
		randomParts(header);
		const plain = header.filter(({ name }) => !columns.get(name)?.defaultKind);
		this.#parts = randomParts(plain);
		// Without columns the filler still has to know how many rows there are, which the block says.
		this.#defaults = new DefaultsFiller(plain, header, columns, context, { streaming: true });
	}

	override get position(): number {
		return this.#sequence > 0 ? this.#sequence : -1;
	}

	override get facts(): SourceFacts {
		const { position } = this;
		return { ...super.facts, processed: { start: position, end: position }, processedTime: this.#givenTime };
	}

	protected override read(): Next {
		if (this.#total > 0 && this.#given >= this.#total) return undefined;
		const now = this.#clock();
		let rows = this.#pace.take(now);
		if (rows > 0) {
			if (this.#total > 0) rows = Math.min(rows, this.#total - this.#given);
			this.#given += rows;
			return this.#make(rows);
		}
		const pause = this.#pace.due - now;
		const time = Math.min(Math.max(pause, 1), LONGEST_SILENCE);
		// The rows are counted by whoever waits for them, so this must not go through a `next` that counts them too.
		return sleep(time).then(() => (pause > LONGEST_SILENCE ? this.silence() : super.next()));
	}

	#column(part: RandomPart, rows: number): Column {
		const { name, type } = part;
		const same = (value: number): Column => type.columnOf([type.id.endsWith("64") ? BigInt(value) : value]).gather(new Uint32Array(rows));
		if (name === shardColumn) return same(this.#options.shard);
		if (name === sequence) return same(this.#sequence);
		const { random, maxBytes } = this.#options;
		return randomColumn(type, rows, { random, maxStringLength: 20, maxArrayLength: 20, maxBytes, maker: "Generating" });
	}

	#make(rows: number): Chunk {
		this.#sequence++;
		this.#givenTime = Date.now();
		const made: (NameAndType & { column: Column })[] = [];
		for (const part of this.#parts) {
			for (const [i, column] of part.split(this.#column(part, rows)).entries()) made.push({ ...part.columns[i]!, column });
		}
		const { columns } = this.#defaults.fill(new Block(made, rows));
		// Proton puts the event time in the place of the number if both are asked for.
		const time = columns.find(({ name }) => name === eventTime)?.column;
		const isTime = time instanceof ColumnVector && time.kind === "i64";
		const chunk = new Chunk(
			columns.map(({ name, column }) => (name === sequence && isTime ? time : column)),
			rows,
		);
		const { traffic } = this.#options;
		if (traffic) {
			traffic.readRows += rows;
			traffic.readBytes += chunk.byteSize;
		}
		return chunk;
	}

	protected override save(output: ByteWriter): void {
		output.u64(BigInt(this.position));
	}

	protected override load(input: ByteReader): void {
		const saved = Number(input.i64());
		if (saved >= 0) this.#sequence = saved + 1;
	}
}
