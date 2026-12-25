/** What a server says about all that is in a database, to compare it with another server or with an earlier time. */

import { AS_USER, isCounting } from "./random-objects.ts";
import { DATABASE, type Table, type TableColumn } from "./random-tables.ts";
import { type Answer, sleep } from "./server-process.ts";

/** Mutations and changes of columns are done when the statement ends. */
const settings = { mutations_sync: "2", max_threads: "1", wait_end_of_query: "1" };

/** Somebody who answers queries: a server, or an engine in this process. */
export interface Asked {
	readonly isReal: boolean;
	/** Where it takes requests. */
	readonly url: string;
	query(sql: string, settings: Readonly<Record<string, string>>): Promise<Answer>;
}

/** The text without what is another one each time. */
const plain = (text: string, database: string, server: Asked): string =>
	text
		.replaceAll(server.url, "http://127.0.0.1:{http}")
		.replaceAll(` (version 3.0.33)`, "")
		.replaceAll(database, DATABASE)
		.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[1-9a-f][0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
		.replace(/\/\S*\/(real|ours|killed|other)\/data\//g, "<data>/")
		// Rows have other years.
		.replace(/20(2[5-9]|3\d)-\d\d-\d\d \d\d:\d\d:\d\d(\.\d+)?/g, "<time>")
		.replace(/_tmp_alter\d+/g, "_tmp_alter")
		.replace(/_subquery\d+/g, "_subquery")
		// Which slot of the plan a value is in.
		.replace(/(?<=while executing 'FUNCTION .*) :{1,2} \d+(?=[),']|$)/g, "")
		.replace(/(?<=views depend on it: ).*(?=\. \()/, (names) => names.split(", ").sort().join(", "))
		.replace(/, 0x[0-9a-f]+\n/g, "")
		.trimEnd();

/** What a server says, by the name of the question. */
export type View = Map<string, string>;

function hasTimed(answer: Answer): boolean {
	return answer.code === -1;
}

export async function ask(server: Asked, sql: string, database: string, others: Readonly<Record<string, string>> = {}): Promise<string> {
	const isOfUser = sql.startsWith(AS_USER);
	const text = (isOfUser ? sql.slice(AS_USER.length) : sql)
		.replaceAll(DATABASE, database)
		.replaceAll("http://127.0.0.1:{http}", server.url);
	const answer = await Promise.race([
		server.query(text, { ...settings, database, ...(isOfUser && { user: `${database}_u` }), ...others }),
		sleep(60_000).then((): Answer => ({ code: -3, text: "No answer after a minute" })),
	]);
	if (hasTimed(answer)) throw new ServerGone(server, sql);
	return plain(answer.text, database, server);
}

export class ServerGone extends Error {
	readonly server: Asked;

	constructor(server: Asked, sql: string) {
		super(`${server.isReal ? "Proton" : "Our server"} is gone after ${sql}`);
		this.server = server;
	}
}

const quoted = (name: string): string => `\`${name}\``;

/** The tables of a database as a server describes them. */
export async function tablesOf(server: Asked, database: string): Promise<Table[]> {
	const lines = async (sql: string): Promise<string[][]> => {
		const text = await ask(server, sql, database);
		return text === "" ? [] : text.split("\n").map((line) => line.split("\t"));
	};
	const tables = await lines(
		"SELECT name, engine, partition_key, sorting_key, extract(engine_full, '^\\s*([^\\n]*)'), extract(create_table_query, 'mode = \\'(\\w+)\\''), " +
			"primary_key, extract(create_table_query, '^CREATE (?:SCHEDULED )?MATERIALIZED VIEW \\\\S+ INTO [^.]+\\\\.(\\\\S+)') FROM system.tables WHERE database = '{db}' ORDER BY name FORMAT TSVRaw",
	);
	const columns = await lines(
		"SELECT table, name, type, default_kind FROM system.columns WHERE database = '{db}' ORDER BY table, position FORMAT TSVRaw",
	);
	const indexes = await lines(
		"SELECT table, name FROM system.data_skipping_indices WHERE database = '{db}' ORDER BY table, name FORMAT TSVRaw",
	);
	const filled = new Set(tables.map((cells) => cells[7]));
	return tables
		.filter(([name]) => !name!.startsWith("."))
		.map(([name, engine = "", partitionKey = "", sortingKey = "", engineArguments = "", mode = "", primaryKey = ""]) => ({
			name: name!,
			engine,
			partitionKey,
			sortingKey,
			engineArguments,
			mode,
			primaryKey,
			isFilled: filled.has(name),
			columns: columns
				.filter(([table]) => table === name)
				.map(([, column, type, kind = ""]): TableColumn => ({ name: column!, type: type!, kind })),
			indexes: indexes.filter(([table]) => table === name).map(([, index]) => index!),
		}));
}

/** The one question that is an error as long as there is no user. */
const USER_GRANTS = "grants of the user";

/** Questions about the whole database. Proton shows streams and views with their old names there until the next start. */
const general: Readonly<Record<string, string>> = {
	tables:
		"SELECT name, engine, partition_key, sorting_key, primary_key, sampling_key, comment, " +
		"replace_regexp_one(create_table_query, '^([A-Z ]+) [^ \\n]+', '\\\\1') AS query, engine_full, as_select, if(match(name, '^w\\\\d'), 0, total_rows) AS total_rows, " +
		"length(dependencies_table) AS dependencies, storage_policy FROM system.tables WHERE database = '{db}' AND name NOT LIKE '.%' ORDER BY name FORMAT TSVWithNames",
	columns:
		"SELECT table, position, name, type, default_kind, default_expression, comment, is_in_partition_key, is_in_sorting_key, is_in_primary_key, " +
		"is_in_sampling_key, compression_codec, character_octet_length, numeric_precision, numeric_scale, datetime_precision " +
		"FROM system.columns WHERE database = '{db}' AND table NOT LIKE '.%' ORDER BY table, position FORMAT TSVWithNames",
	indexes:
		"SELECT table, name, type, expr, granularity FROM system.data_skipping_indices WHERE database = '{db}' ORDER BY table, name FORMAT TSVWithNames",
	// A merge that drops all rows leaves an empty part behind for a while.
	parts:
		"SELECT table, partition, partition_id, sum(rows) AS rows FROM system.parts WHERE active AND database = '{db}' AND table NOT LIKE '.%' AND NOT match(table, '^w\\\\d') " +
		"GROUP BY table, partition, partition_id HAVING rows > 0 ORDER BY table, partition, partition_id FORMAT TSVWithNames",
	// Those of streams get new columns with a merge, and nobody knows when that comes.
	"columns of parts":
		"SELECT table, column, type, default_kind, default_expression, sum(rows) AS rows FROM system.parts_columns WHERE active AND database = '{db}' " +
		"AND table IN (SELECT name FROM system.tables WHERE database = '{db}' AND engine != 'Stream') AND NOT match(table, '^w\\\\d') GROUP BY table, column, type, default_kind, default_expression HAVING rows > 0 ORDER BY table, column, type FORMAT TSVWithNames",
	mutations:
		"SELECT table, command, is_done, latest_fail_reason != '' AS failed FROM system.mutations WHERE database = '{db}' ORDER BY table, command, is_done FORMAT TSVWithNames",
	"detached parts":
		"SELECT table, partition_id, reason, count() AS n FROM system.detached_parts WHERE database = '{db}' " +
		"GROUP BY table, partition_id, reason ORDER BY table, partition_id, reason FORMAT TSVWithNames",
	dictionaries:
		"SELECT name, key.names, key.types, attribute.names, attribute.types FROM system.dictionaries WHERE database = '{db}' ORDER BY name FORMAT TSVWithNames",
	functions: "SELECT name, create_query FROM system.functions WHERE name LIKE '{db}%' ORDER BY name FORMAT TSVWithNames",
	policies: "SELECT * EXCEPT id FROM system.row_policies WHERE database = '{db}' ORDER BY name FORMAT TSVWithNames",
	grants:
		"SELECT * FROM system.grants WHERE user_name LIKE '{db}%' OR role_name LIKE '{db}%' ORDER BY user_name, role_name, access_type, table, column FORMAT TSVWithNames",
	tasks: "SHOW TASKS",
	alerts: "SHOW ALERTS",
	[USER_GRANTS]: "SHOW GRANTS FOR {db}_u",
};

/** Groups by one of the columns. Threads may do that with these functions, while they do not read rows for other questions. */
function groupsOf(columns: readonly TableColumn[], from: string): string {
	const known = columns.filter(({ name }) => name !== "_tp_time" && name !== "_tp_sn");
	// The names have numbers, so this takes other columns for other tables.
	const first = Number(/\d+/.exec(from)?.[0] ?? 0);
	const [key, value, other] = [0, 1, 2].map((i) => known[(first + i) % known.length]!) as [TableColumn, TableColumn, TableColumn];
	const text = `to_string(${quoted(value.name)})`;
	const most = /^(nullable\()?(u?int|decimal|date|string)/.test(other.type) ? `, max(${quoted(other.name)}) AS most` : "";
	return (
		`SELECT ${quoted(key.name)} AS k, count() AS n, sum(length(${text})) AS size, min(${text}) AS least${most} FROM ${from} ` +
		`WHERE length(to_string(${quoted(other.name)})) != 3 GROUP BY k`
	);
}

export async function look(server: Asked, database: string, tables: readonly Table[]): Promise<View> {
	const questions = Object.entries(general).map(([name, sql]) => {
		const answer = ask(server, sql, database).then((text) => {
			if (text.startsWith("Code: ") && name !== USER_GRANTS) throw new Error(`${text} <- ${sql}`);
			return text;
		});
		return [name, answer] as const;
	});
	for (const { name, engine, columns } of tables) {
		const from = engine === "Stream" || engine === "MaterializedView" || engine === "View" ? `table(${quoted(name)})` : quoted(name);
		const others = columns.some((column) => column.name === "_tp_time") ? "* EXCEPT _tp_time" : "*";
		const sorted = async (sql: string, threads = "1"): Promise<string> => {
			const text = await ask(server, sql, database, { default_format: "TSVWithNamesAndTypes", max_threads: threads });
			const [names, types, ...lines] = text.split("\n");
			// The answer has lost the empty cells at its end, and the servers need not have the same row there.
			return [names, types, ...lines.map((line) => line.trimEnd()).sort()].join("\n");
		};
		const rows = (list: string): Promise<string> => sorted(`SELECT ${list} FROM ${from}${isCounting(name) ? " GROUP BY g" : ""}`);
		questions.push(
			[`SHOW CREATE ${name}`, ask(server, `SHOW CREATE ${quoted(name)}`, database, { default_format: "TSVRaw" })],
			[`DESCRIBE ${name}`, ask(server, `DESCRIBE ${quoted(name)}`, database)],
			[`rows of ${name}`, rows(isCounting(name) ? "g, max(n), max(m)" : others)],
			[
				`what the user sees of ${name}`,
				ask(server, `${AS_USER}SELECT count() > 0, uniq_exact(${isCounting(name) ? "g" : others}) FROM ${from}`, database),
			],
		);
		const computed = columns.filter(({ kind }) => kind === "ALIAS" || kind === "MATERIALIZED").map((column) => quoted(column.name));
		if (computed.length > 0) questions.push([`computed columns of ${name}`, rows(computed.join(", "))]);
		if (engine === "Stream" || engine.endsWith("MergeTree")) questions.push([`groups of ${name}`, sorted(groupsOf(columns, from), "4")]);
	}
	return new Map(await Promise.all(questions.map(async ([name, answer]) => [name, await answer] as const)));
}

/** The first line that is not the same. */
export function firstLine(here: string, there: string): readonly [string, string] {
	const [a, b] = [here.split("\n"), there.split("\n")];
	const cellsOf = (line: string | undefined): string[] => line?.split("\t") ?? [];
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		if (a[i] === b[i]) continue;
		const [left, right] = [cellsOf(a[i]), cellsOf(b[i])];
		if (left.length !== right.length || left.length < 3) return [a[i] ?? "(no line)", b[i] ?? "(no line)"];
		const names = cellsOf(a[0]);
		const cell = left.findIndex((text, k) => text !== right[k]);
		const place = `${left[0]} ${left[1]} ${names[cell] ?? ""}: `;
		return [place + left[cell], place + right[cell]];
	}
	return ["", ""];
}

/** The words of a statement that say what it does. */
export const kindOf = (sql: string): string => {
	const words = sql
		.replace(/'(\\.|[^'\\])*'/g, "")
		.replace(/\{db\}\w*/g, "")
		.match(/\b[A-Z]{2,}\b/g);
	return (words ?? []).slice(0, 5).join(" ");
};

/** What a difference looks like without names and numbers. */
export const patternOf = (text: string): string =>
	text
		.replace(/'(\\.|[^'\\])*'/g, "'…'")
		.replace(/\b[a-z]?\d+\b/g, "#")
		.slice(0, 200);
