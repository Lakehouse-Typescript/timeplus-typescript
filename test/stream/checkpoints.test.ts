import assert from "node:assert/strict";
import { test } from "node:test";
import { QueryContext, Session } from "../../src/interpreter/context.ts";
import { executeQuery } from "../../src/interpreter/execute.ts";
import type { PlanRun } from "../../src/processors/run.ts";
import { StreamClient } from "./client.ts";

/** A query that does not end, and the rows that it gives. */
class Live {
	readonly #context: QueryContext;
	readonly #run: PlanRun;
	#next: Promise<unknown> | undefined;
	readonly #rows: string[] = [];

	private constructor(context: QueryContext, run: PlanRun) {
		this.#context = context;
		this.#run = run;
	}

	static async start({ engine }: StreamClient, sql: string, queryId: string): Promise<Live> {
		const context = new QueryContext(new Session(engine), { queryId });
		const { rows } = await executeQuery(sql, context);
		const live = new Live(context, rows as PlanRun);
		live.#next = live.#read();
		return live;
	}

	async #read(): Promise<void> {
		for await (const { columns, rows } of this.#run) {
			for (let row = 0; row < rows; row++) this.#rows.push(columns.map((column) => String(column.full().get(row))).join(" "));
		}
	}

	/** Waits for this many rows, or for the error that the query ends with. */
	async take(count: number): Promise<string[]> {
		const enough = async (): Promise<void> => {
			for (let i = 0; i < 500 && this.#rows.length < count; i++) await new Promise((resolve) => setTimeout(resolve, 10));
		};
		await Promise.race([enough(), this.#next]);
		return this.#rows.splice(0);
	}

	/** Ends the query as a client does that goes away. */
	async stop(): Promise<void> {
		this.#context.abort.abort();
		await this.ended();
	}

	/** The error that the query ends with. */
	ended(): Promise<string> {
		return this.#next!.then(
			() => "",
			(error) => String(error.message),
		);
	}
}

test("a subscription goes on after a restart", async () => {
	const client = await StreamClient.start();
	await client.run("CREATE STREAM s (a int32)");
	let live = await Live.start(client, "SUBSCRIBE TO SELECT a FROM s", "q1");
	await client.run("INSERT INTO s (a) VALUES (1), (2)");
	assert.deepEqual(await live.take(2), ["1", "2"]);
	const [error] = await Promise.all([live.ended(), client.restart()]);
	assert.match(error, /shutting down/);

	await client.run("INSERT INTO s (a) VALUES (3)");
	live = await Live.start(client, "RECOVER FROM 'q1'", "other");
	assert.deepEqual(await live.take(1), ["3"]);
	assert.match(await client.run("SELECT query_id FROM system.processes"), /q1/);
	await live.stop();
	assert.equal(await client.run("UNSUBSCRIBE TO 'q1'"), "");
	await assert.rejects(Live.start(client, "RECOVER FROM 'q1'", "other"), /Can't find query=q1/);
	await client.engine.stop();
});

test("the states of an aggregation come back", async () => {
	const client = await StreamClient.start();
	await client.run("CREATE STREAM s (k string, a int32)");
	const query = "SELECT k, sum(a), count() FROM s GROUP BY k EMIT PERIODIC 100ms SETTINGS exec_mode = 'subscribe', checkpoint_interval = 1";
	let live = await Live.start(client, query, "q2");
	await client.run("INSERT INTO s (k, a) VALUES ('x', 1), ('x', 2), ('y', 5)");
	assert.deepEqual((await live.take(2)).sort(), ["x 3 2", "y 5 1"]);
	await Promise.all([live.ended(), client.restart()]);

	await client.run("INSERT INTO s (k, a) VALUES ('x', 10)");
	live = await Live.start(client, "RECOVER FROM 'q2'", "other");
	assert.deepEqual((await live.take(2)).sort(), ["x 13 3", "y 5 1"]);
	await live.stop();
	await client.engine.stop();
});

test("only streaming queries can be subscribed to", async () => {
	const client = await StreamClient.start();
	assert.match(await client.run("SUBSCRIBE TO SELECT 1"), /SUBSCRIBE can only work with streaming query/);
	assert.match(await client.run("RECOVER FROM 'no'"), /Can't find query=no/);
	assert.equal(await client.run("UNSUBSCRIBE TO 'no'"), "");
	await client.engine.stop();
});
