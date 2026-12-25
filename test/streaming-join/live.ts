import type { DbError } from "../../src/common/errors.ts";
import { QueryContext, Session } from "../../src/interpreter/context.ts";
import { executeQuery } from "../../src/interpreter/execute.ts";
import type { PlanRun } from "../../src/processors/run.ts";
import type { StreamClient } from "../stream/client.ts";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A query that goes on, and the rows that it has given. */
export class LiveQuery {
	readonly #context: QueryContext;
	readonly rows: string[] = [];
	/** The error that the query ended with. */
	error = "";
	#reading: Promise<void> | undefined;

	private constructor(context: QueryContext) {
		this.#context = context;
	}

	static async start({ engine }: StreamClient, sql: string, queryId?: string): Promise<LiveQuery> {
		const context = new QueryContext(new Session(engine), queryId ? { queryId } : {});
		const live = new LiveQuery(context);
		live.#reading = live.#read(sql).catch((error: DbError) => {
			live.error = `${error.message}. (${error.codeName})`;
		});
		await sleep(0);
		return live;
	}

	async #read(sql: string): Promise<void> {
		const { rows: run } = await executeQuery(sql, this.#context);
		for await (const { columns, rows } of run as PlanRun) {
			const full = columns.map((column) => column.full());
			for (let row = 0; row < rows; row++) this.rows.push(full.map((column) => String(column.get(row) ?? "\\N") || "''").join(" "));
		}
	}

	get text(): string {
		return this.error || this.rows.join(", ");
	}

	async stop(): Promise<void> {
		this.#context.abort.abort();
		await this.#reading;
	}

	/** Waits until the queries have nothing more to say. */
	static async settle(queries: readonly LiveQuery[], quiet = 60): Promise<void> {
		const count = (): number => queries.reduce((sum, { rows, error }) => sum + rows.length + error.length, 0);
		for (let before = -1, now = count(); before !== now; now = count()) {
			before = now;
			await sleep(quiet);
		}
	}
}
