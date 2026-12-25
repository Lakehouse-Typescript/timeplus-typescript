import type { Value } from "../../src/columns/index.ts";
import type { Header } from "../../src/common/block.ts";
import { LocalEngine } from "../../src/engine.ts";
import { QueryContext, Session } from "../../src/interpreter/context.ts";
import { executeQuery } from "../../src/interpreter/execute.ts";
import { interpretQuery } from "../../src/interpreter/query.ts";
import { completePlan } from "../../src/interpreter/run-query.ts";
import { parseStatement, type SelectUnion } from "../../src/parser/index.ts";
import { Chunk, type ChunkContext, emptyChunk } from "../../src/processors/chunk.ts";
import { Operator } from "../../src/processors/operator.ts";
import { buildPlan, type PlanOutput, PlanStep } from "../../src/processors/plan.ts";
import type { StreamTable } from "../../src/storage/stream/table.ts";
import { chunkOf, headerOf, SavedStates, textOf } from "./chunks.ts";

/** Gives the chunks of the test, and waits when there are none. */
class TestSource extends Operator {
	readonly name = "TestSource";
	readonly #streams: number;
	readonly #chunks: Chunk[] = [];
	#wake: ((chunk: Chunk | undefined) => void) | undefined;
	#idle: (() => void) | undefined;
	#ended = false;

	constructor(header: Header, streams: number) {
		super(header);
		this.#streams = streams;
	}

	override get streams(): number {
		return this.#streams;
	}

	next(): Chunk | undefined | Promise<Chunk | undefined> {
		const chunk = this.#chunks.shift();
		if (chunk || this.#ended) return chunk;
		return new Promise((resolve) => {
			this.#wake = resolve;
			this.#idle?.();
		});
	}

	#continue(): void {
		const wake = this.#wake;
		this.#wake = undefined;
		if (wake) wake(this.#chunks.shift());
	}

	/** Settled when the query has taken all chunks and asks for more. */
	add(chunk: Chunk): Promise<void> {
		this.#chunks.push(chunk);
		return new Promise((resolve) => {
			this.#idle = resolve;
			this.#continue();
		});
	}

	end(): void {
		this.#ended = true;
		this.#continue();
	}
}

class TestSourceStep extends PlanStep {
	readonly name = "TestSource";
	readonly source: TestSource;

	constructor(source: TestSource) {
		super();
		this.source = source;
	}

	protected override computeOutput(): PlanOutput {
		return { header: this.source.header, streaming: true };
	}

	build(): Operator {
		return this.source;
	}
}

type Rows = readonly (readonly Value[])[];

/** A query over a stream that runs as far as the test lets it. */
export class LiveTest {
	readonly #source: TestSource;
	/** The columns of the stream; the query may read only some of them. */
	readonly #header: Header;
	readonly #texts: string[] = [];
	readonly #ended: Promise<void>;
	#error: unknown;

	constructor(source: TestSource, header: Header, root: Operator) {
		this.#source = source;
		this.#header = header;
		this.#ended = this.#read(root).catch((error: unknown) => {
			this.#error = error;
		});
	}

	async #read(root: Operator): Promise<void> {
		for (let chunk = await root.next(); chunk; chunk = await root.next()) {
			const text = textOf(root.header, chunk);
			if (text) this.#texts.push(text);
		}
	}

	async #push(chunk: Chunk): Promise<string[]> {
		const { header } = this.#source;
		const columns = chunk.rows === 0 ? emptyChunk(header).columns : header.map(({ name }) => chunk.columns[this.#position(name)]!);
		await Promise.race([this.#source.add(new Chunk(columns, chunk.rows, chunk.context)), this.#ended]);
		if (this.#error) throw this.#error;
		return this.#texts.splice(0);
	}

	#position(name: string): number {
		return this.#header.findIndex((column) => column.name === name);
	}

	/** Gives rows to the query. Returns the chunks that come out, as texts. */
	send(rows: Rows, context?: ChunkContext): Promise<string[]> {
		return this.#push(chunkOf(this.#header, rows, context));
	}

	/** A chunk without rows, as sources send them for time to pass. */
	tick(context?: ChunkContext): Promise<string[]> {
		return this.#push(emptyChunk(this.#header, context));
	}

	/** Sends a checkpoint through the query. */
	async save(): Promise<SavedStates> {
		const states = new SavedStates();
		await this.tick({ checkpoint: states });
		return states;
	}

	/** Lets the stream end. */
	async end(): Promise<string[]> {
		this.#source.end();
		await this.#ended;
		if (this.#error) throw this.#error;
		return this.#texts.splice(0);
	}
}

export interface LiveOptions {
	/** Number of shards. */
	readonly shards?: number;
	/** Go on with these states. */
	readonly states?: SavedStates;
}

/** An engine with streams that are fed by hand. */
export class TestStreams {
	readonly #engine = new LocalEngine();
	readonly #session = new Session(this.#engine, "proton");
	readonly #headers = new Map<string, Header>();

	/** Makes a stream with columns such as `{ k: "string" }`. */
	async create(name: string, columns: Readonly<Record<string, string>>, settings = ""): Promise<void> {
		const list = Object.entries(columns).map(([column, type]) => `${column} ${type}`);
		await executeQuery(`create stream ${name} (${list.join(", ")}) ${settings}`, new QueryContext(this.#session, {}));
		this.#headers.set(name, headerOf(columns));
	}

	/** Starts a query over one of the streams. */
	async start(sql: string, { shards = 1, states }: LiveOptions = {}): Promise<LiveTest> {
		const context = new QueryContext(this.#session, {});
		let source: TestSource | undefined;
		let header: Header = [];
		for (const [name, columns] of this.#headers) {
			const table = this.#engine.catalog.get({ database: "default", name }) as StreamTable;
			table.read = async ({ columns: names }) => {
				header = columns;
				source = new TestSource(
					names.map((wanted) => columns.find((column) => column.name === wanted)!),
					shards,
				);
				return new TestSourceStep(source);
			};
		}
		const interpreter = await interpretQuery(parseStatement(sql) as SelectUnion, context);
		const root = buildPlan(await completePlan(await interpreter.plan(), context), context);
		let count = 0;
		const prepare = (operator: Operator): void => {
			for (const input of operator.inputs) prepare(input);
			if (!operator.hasState) return;
			operator.node = count++;
			if (states) operator.restore(states);
		};
		prepare(root);
		return new LiveTest(source!, header, root);
	}
}
