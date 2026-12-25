import { Block, type Header } from "../common/block.ts";
import { DbError, toDbError } from "../common/errors.ts";
import { VERSION } from "../common/version.ts";
import type { LocalEngine } from "../engine.ts";
import { type Progress, QueryContext, Session } from "../interpreter/context.ts";
import { executeQuery } from "../interpreter/execute.ts";
import type { RunningInsert } from "../interpreter/statements/insert.ts";
import type { Chunk } from "../processors/chunk.ts";
import type { Packet, QueryProgress, SentQuery, ServerLink } from "./link.ts";

const PROGRESS_DELAY = 100;

const blockOf = (header: Header, { columns, rows }: Chunk): Block =>
	new Block(
		header.map(({ name, type }, i) => ({ name, type, column: columns[i]! })),
		rows,
	);

const emptyBlock = (header: Header): Block =>
	new Block(
		header.map(({ name, type }) => ({ name, type, column: type.defaults(0) })),
		0,
	);

/** Runs queries in an engine of this process. */
export class LocalLink implements ServerLink {
	readonly isOpen = true;
	readonly version = VERSION;
	readonly displayName: string;
	readonly timeZone: string;
	readonly session: Session;
	#answer: AsyncGenerator<Packet, void> | undefined;
	#context: QueryContext | undefined;
	#insert: RunningInsert | undefined;
	#failure: unknown;
	#sent: Omit<Progress, "resultRows" | "resultBytes"> = { readRows: 0, readBytes: 0, totalRowsToRead: 0, writtenRows: 0, writtenBytes: 0 };

	constructor(engine: LocalEngine, displayName: string, database: string) {
		this.session = new Session(engine, "default", { interface: "embedded" });
		this.session.currentDatabase = database;
		this.displayName = displayName;
		this.timeZone = engine.timeZone;
	}

	get database(): string {
		return this.session.currentDatabase;
	}

	set database(name: string) {
		this.session.currentDatabase = name;
	}

	async open(): Promise<void> {}

	async ready(): Promise<void> {}

	close(): void {}

	async sendQuery({ text, id, settings, parameters }: SentQuery): Promise<void> {
		const own = settings.clone();
		const context = new QueryContext(this.session, {
			queryId: id,
			settings: own,
			parameters: new Map([...this.session.parameters, ...parameters]),
		});
		context.text = text;
		this.#context = context;
		this.#insert = undefined;
		this.#failure = undefined;
		this.#sent = { readRows: 0, readBytes: 0, totalRowsToRead: 0, writtenRows: 0, writtenBytes: 0 };
		this.#answer = this.#run(text, context);
	}

	#progress(context: QueryContext): Packet | undefined {
		const { readRows, readBytes, totalRowsToRead, writtenRows, writtenBytes } = context.progress;
		const now = { readRows, readBytes, totalRowsToRead, writtenRows, writtenBytes };
		const before = this.#sent;
		this.#sent = now;
		const keys = Object.keys(now) as (keyof QueryProgress)[];
		if (keys.every((key) => now[key] === before[key])) return undefined;
		return { kind: "progress", progress: Object.fromEntries(keys.map((key) => [key, now[key] - before[key]])) as unknown as QueryProgress };
	}

	async *#run(text: string, context: QueryContext): AsyncGenerator<Packet, void> {
		const { header, rows, insert } = await executeQuery(text, context);
		if (insert) {
			this.#insert = insert;
			yield { kind: "columns", columns: [...insert.table.metadata.columns] };
			yield { kind: "data", block: emptyBlock(insert.header) };
			// Whoever asks for more has sent all rows.
			if (this.#failure !== undefined) throw this.#failure;
		} else if (rows) {
			yield { kind: "data", block: emptyBlock(header) };
			let shown = performance.now();
			try {
				for await (const chunk of rows) {
					if (chunk.rows > 0) yield { kind: "data", block: blockOf(header, chunk) };
					if (performance.now() - shown < PROGRESS_DELAY) continue;
					shown = performance.now();
					const progress = this.#progress(context);
					if (progress) yield progress;
				}
			} finally {
				rows.close();
			}
			const [totals, extremes] = [rows.totals(), rows.extremes()];
			if (totals) yield { kind: "totals", block: blockOf(header, totals) };
			if (extremes) yield { kind: "extremes", block: blockOf(header, extremes) };
			if (rows.rowsBeforeLimit !== undefined) yield { kind: "rows before limit", rows: rows.rowsBeforeLimit };
		}
		const progress = this.#progress(context);
		if (progress) yield progress;
	}

	async sendBlock(block: Block | undefined): Promise<void> {
		const insert = this.#insert;
		if (!insert || this.#failure !== undefined) return;
		try {
			if (block) await insert.write(block);
			else await insert.finish();
		} catch (error) {
			this.#failure = error;
			insert.abort(error);
		}
	}

	cancel(): void {
		const error = new DbError("QUERY_WAS_CANCELLED", "Query was cancelled");
		this.#insert?.abort(error);
		this.#context?.abort.abort(error);
	}

	get hasAnswer(): boolean {
		return this.#failure !== undefined;
	}

	async receive(): Promise<Packet> {
		try {
			const { value, done } = await this.#answer!.next();
			if (!done) return value;
		} catch (thrown) {
			const error = toDbError(thrown);
			if (this.#context?.abort.signal.aborted) return { kind: "end" };
			return {
				kind: "exception",
				error: {
					code: error.code,
					text: error
						.display()
						.replace(/^Code: \d+\. /, "")
						.replace(/ \(\w*\)$/, ""),
				},
			};
		}
		return { kind: "end" };
	}
}
