import type { Header } from "../../common/block.ts";
import type { ByteReader, ByteWriter } from "../../common/bytes.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { Chunk } from "../../processors/chunk.ts";
import type { Next, Operator } from "../../processors/operator.ts";
import { StreamingUnion } from "../../processors/operators/streaming-union.ts";
import { PipelineModel } from "../../processors/pipeline-model.ts";
import { type PlanOutput, PlanStep } from "../../processors/plan.ts";
import { type SourceFacts, StreamingSource } from "../../processors/streaming-source.ts";

/** A shard of a stream on another server that goes on and on. */
export interface FollowedShard {
	/** Such as the address of the server. */
	readonly description: string;
	/** Where to begin, as `seek_to` says it; empty for the rows to come. */
	readonly start: string;
	/** Asks for the rows. Chunks without rows say how far the server is. */
	ask(start: string, context: QueryContext, signal: AbortSignal): AsyncGenerator<Chunk, void>;
}

/** Takes the rows of a shard as they come. */
class RemoteStreamSource extends StreamingSource {
	readonly name = "Remote";
	readonly #shard: FollowedShard;
	readonly #context: QueryContext;
	readonly #timeout: number;
	readonly #abort = new AbortController();
	#start: string;
	#chunks: AsyncGenerator<Chunk, void> | undefined;
	#pending: Promise<IteratorResult<Chunk, void>> | undefined;
	/** The last record that has been read. */
	#processed = -1;

	constructor(header: Header, shard: FollowedShard, context: QueryContext) {
		super(header);
		this.#shard = shard;
		this.#start = shard.start;
		this.#context = context;
		this.#timeout = context.settings.number("record_consume_timeout_ms") || 100;
	}

	override get position(): number {
		return this.#processed;
	}

	override get facts(): SourceFacts {
		const processed = { start: this.#processed, end: this.#processed };
		return { ...super.facts, description: this.#shard.description, processed };
	}

	override restartAt(sn: number): void {
		if (sn < 0) return;
		this.#start = String(sn);
		this.#processed = sn - 1;
	}

	protected override async read(): Promise<Awaited<Next>> {
		this.#chunks ??= this.#shard.ask(this.#start, this.#context, this.#abort.signal);
		if (!this.#pending) {
			this.#pending = this.#chunks.next();
			this.#pending.catch(() => {});
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const silence = new Promise<undefined>((done) => {
			timer = setTimeout(() => done(undefined), this.#timeout);
		});
		const next = await Promise.race([this.#pending, silence]).finally(() => clearTimeout(timer));
		if (!next) return this.silence();
		this.#pending = undefined;
		if (next.done) return undefined;
		const chunk = next.value;
		const { sequence, watermark } = chunk.context ?? {};
		if (sequence !== undefined) this.#processed = sequence;
		return chunk.rows > 0
			? chunk.withContext({ sequence: undefined, appendTime: undefined })
			: this.silence(watermark === undefined ? undefined : { watermark });
	}

	override close(): void {
		this.#abort.abort();
		void this.#chunks?.return().catch(() => {});
		super.close();
	}

	protected override save(output: ByteWriter): void {
		output.u64(BigInt.asUintN(64, BigInt(this.#processed)));
	}

	protected override load(input: ByteReader): void {
		this.restartAt(Number(input.i64()) + 1);
	}
}

/** Reads streams on other servers that do not end. */
export class FollowRemoteStep extends PlanStep {
	readonly name = "ReadFromRemote";
	override description = "Read from remote replica";
	readonly #header: Header;
	readonly #shards: readonly FollowedShard[];

	constructor(header: Header, shards: readonly FollowedShard[]) {
		super();
		this.#header = header;
		this.#shards = shards;
	}

	protected override computeOutput(): PlanOutput {
		return { header: this.#header, streaming: true };
	}

	build(_inputs: readonly Operator[], context: QueryContext): Operator {
		const sources = this.#shards.map((shard) => new RemoteStreamSource(this.#header, shard, context));
		return sources.length === 1 ? sources[0]! : new StreamingUnion(this.#header, sources);
	}

	/** Proton does not show the processors of this step. */
	override modelPipeline(): PipelineModel {
		const model = new PipelineModel(this.#header);
		model.streams = this.#shards.length;
		return model;
	}
}
