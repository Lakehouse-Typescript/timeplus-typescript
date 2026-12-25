/**
 * Compares what `system.query_log` says about queries with a real Proton whose configuration has the section `query_log`. It starts a
 * server of this project, and makes objects whose names begin with `log_` in both:
 * `PROTON_URL=http://localhost:9818 node conformance/query-log.ts`
 */
import { startServer } from "../test/server/support.ts";
import { cases, cleanup, setup } from "./query-log-cases.ts";

const url = process.env.PROTON_URL;
if (!url) throw new Error("PROTON_URL has to name a server with a query_log");

type Row = Record<string, unknown>;

/** Times, places, amounts of memory, and what Proton uses inside. */
const varying =
	/time|duration|date|port$|memory|thread_ids|AsyncRead|query_id|^revision$|^(read|result)_bytes$|^used_(functions|aggregate_functions|data_type_families|formats)$/;
/** Counters that mean the same in both. */
const counters = /^(Query|SelectQuery|InsertQuery|SelectedRows|InsertedRows|SelectedParts|SelectedMarks|Failed\w*Query)$/;

class Client {
	readonly #url: string;
	readonly #run = Date.now().toString(36);
	#usual: Record<string, string> = {};

	constructor(url: string) {
		this.#url = url;
	}

	async query(sql: string, settings: Readonly<Record<string, string>> = {}): Promise<string> {
		const response = await fetch(`${this.#url}/?${new URLSearchParams({ max_execution_time: "10", ...settings })}`, {
			method: "POST",
			body: sql,
			headers: { authorization: `Basic ${btoa("proton:proton@t+")}`, "user-agent": "conformance" },
		});
		return response.text();
	}

	/** Runs a statement; {@link rowsOf} tells later what the log has about it. */
	async run(number: number, line: string): Promise<void> {
		const at = line.indexOf("|");
		await this.query(line.slice(at + 1).trim(), {
			...Object.fromEntries(new URLSearchParams(line.slice(0, at).trim())),
			query_id: `${this.#run}-${number}`,
		});
	}

	async rowsOf(number: number): Promise<string[]> {
		const text = await this.query(
			`select * from system.query_log where query_id = '${this.#run}-${number}' order by event_time_microseconds, type format JSONEachRow`,
			{ log_queries: "0", output_format_json_quote_64bit_integers: "0" },
		);
		return text
			.split("\n")
			.filter((line) => line !== "")
			.map((line) => this.#shown(JSON.parse(line) as Row));
	}

	#shown(row: Row): string {
		const settings = row.Settings as Record<string, string>;
		if (Object.keys(this.#usual).length === 0) this.#usual = settings;
		const cells = Object.entries(row).map(([name, value]) => {
			if (name === "Settings") return [name, Object.entries(settings).filter(([key, text]) => this.#usual[key] !== text)];
			if (name === "ProfileEvents") return [name, Object.entries(value as Row).filter(([key]) => counters.test(key))];
			if (name === "stack_trace") return [name, value !== ""];
			return [name, Array.isArray(value) ? value.toSorted() : value];
		});
		const shown = cells.filter(([name, value]) => !varying.test(name as string) && JSON.stringify(value) !== '""');
		return shown
			.map(([name, value]) => `${name} = ${JSON.stringify(value)}`)
			.join("\n")
			.replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "<uuid>")
			.replace(/elapsed [\d.]+ seconds/g, "elapsed <time> seconds");
	}
}

const server = await startServer({ "query_log.flush_interval_milliseconds": "1000" });
const [ours, theirs] = [new Client(`http://127.0.0.1:${server.http}`), new Client(url)];
const lines = cases.split("\n").filter((line) => line !== "");
const all: string[][][] = [];
for (const client of [ours, theirs]) {
	for (const sql of setup) await client.query(sql);
	for (const [i, line] of lines.entries()) await client.run(i, line);
	await client.query("system flush logs");
	const rows: string[][] = [];
	for (const i of lines.keys()) rows.push(await client.rowsOf(i));
	all.push(rows);
	for (const sql of cleanup) await client.query(sql);
}
let same = 0;
for (const [i, line] of lines.entries()) {
	const [here = [], there = []] = all.map((rows) => rows[i]);
	if (here.join("\n\n") === there.join("\n\n")) {
		same++;
		continue;
	}
	console.log(`${line}`);
	const cellsOf = (rows: readonly string[]): string[] => rows.flatMap((row, number) => row.split("\n").map((cell) => `${number}: ${cell}`));
	const [mine, wanted] = [cellsOf(here), cellsOf(there)];
	for (const cell of mine) if (!wanted.includes(cell)) console.log(`  here    ${cell}`);
	for (const cell of wanted) if (!mine.includes(cell)) console.log(`  Proton  ${cell}`);
}
console.log(`${same} of ${lines.length} are the same`);
await server.stop();
process.exit(0);
