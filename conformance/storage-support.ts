/** Tables of a running Proton server and their files, to compare our own files with. */
import { existsSync } from "node:fs";
import "../src/functions/core/index.ts";
import "../src/functions/dates/index.ts";
import "../src/functions/hashing/index.ts";
import { encodeUtf8 } from "../src/common/bstr.ts";
import { Settings } from "../src/common/settings.ts";
import { type Engine, QueryContext, Session } from "../src/interpreter/context.ts";
import { type CreateQuery, parseStatement } from "../src/parser/index.ts";
import { ColumnsDescription } from "../src/storage/columns.ts";
import { DiskFiles } from "../src/storage/disk-files.ts";
import { type Files, MemoryFiles } from "../src/storage/files.ts";
import { defineMergeTree, type MergeTreeDefinition } from "../src/storage/mergetree/definition.ts";
import { PartSchema } from "../src/storage/mergetree/schema.ts";
import { makeType } from "../src/types/index.ts";
import { reference } from "./reference.ts";

const data = process.env.PROTON_DATA ?? "/home/user/timeplus-io/proton-3.0.33/tmp_data_8463/data";

export function makeContext(files: Files = new MemoryFiles(), settings: Record<string, string> = {}): QueryContext {
	const engine: Engine = {
		files,
		catalog: { database: () => undefined, databases: () => [], find: () => undefined, get: () => undefined as never },
		settings: new Settings(Object.entries(settings)),
		background: { schedule: () => () => {}, stop: async () => {} },
		services: {},
		timeZone: "UTC",
		queries: new Map(),
		startTime: Date.now(),
		macros: new Map(),
		log: () => {},
	};
	return new QueryContext(new Session(engine));
}

/** Runs statements on the server and gives the text of the last answer. Throws at the first error. */
export async function run(...statements: string[]): Promise<string> {
	let last = "";
	for (const sql of statements) {
		const { text, code } = await reference(sql, "TabSeparated");
		if (code !== 0) throw new Error(`${text.trim()}\n${sql}`);
		last = text;
	}
	return last;
}

/** Inserts the rows of a query as `RowBinary`, so that they are read from bytes and not taken over as they are in memory. */
export async function insertRows(table: string, select: string, settings: Record<string, string> = {}): Promise<void> {
	const { bytes, code, text } = await reference(select, "RowBinary", { max_threads: "1" });
	if (code !== 0) throw new Error(`${text.trim()}\n${select}`);
	const query = new URLSearchParams({ query: `INSERT INTO ${table} FORMAT RowBinary`, ...settings });
	const url = process.env.PROTON_URL ?? "http://localhost:8123";
	const login = `${process.env.PROTON_USER ?? "proton"}:${process.env.PROTON_PASSWORD ?? "proton@t+"}`;
	const response = await fetch(`${url}/?${query}`, {
		method: "POST",
		body: bytes.slice(),
		headers: { authorization: `Basic ${btoa(login)}` },
	});
	const answer = await response.text();
	if (Number(response.headers.get("x-timeplus-exception-code") ?? 0) !== 0) throw new Error(`${answer.trim()}\n${table}`);
}

/** What a `CREATE STREAM … ENGINE = …MergeTree` says. */
export function describeTable(sql: string, context: QueryContext): MergeTreeDefinition & { schema: PartSchema } {
	const query = parseStatement(encodeUtf8(sql)) as CreateQuery;
	const list = query.columns!.columns.map(({ name, type, default: value, codec, ttl, settings }) => ({
		name,
		type: makeType(type!),
		defaultKind: value?.type,
		defaultExpression: value?.expression,
		comment: "",
		codec,
		ttl,
		settings,
	}));
	const definition = defineMergeTree({
		engine: query.storage!.engine!.name,
		args: query.storage!.engine!.args,
		storage: query.storage!,
		definition: query.columns,
		columns: new ColumnsDescription(list),
		comment: "",
		attach: false,
		context,
	});
	return { ...definition, schema: new PartSchema(definition.metadata, definition.settings) };
}

export interface ServerTable extends MergeTreeDefinition {
	readonly schema: PartSchema;
	readonly files: DiskFiles;
	/** Folder of the table within {@link files}. */
	readonly path: string;
	readonly parts: readonly string[];
}

/** Opens the files of a table of the server. */
export async function serverTable(name: string, context: QueryContext): Promise<ServerTable> {
	const [uuid, sql] = (await run(`SELECT uuid, create_table_query FROM system.tables WHERE database = 'default' AND name = '${name}'`))
		.trimEnd()
		.split("\t");
	const text = sql!.replace(/\\(.)/g, (_, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : c));
	const parts = (
		await run(`SELECT name FROM system.parts WHERE database = 'default' AND table = '${name}' AND active ORDER BY name`)
	).trim();
	if (!existsSync(`${data}/store/${uuid}`)) throw new Error(`No files of ${name} in ${data}/store/${uuid}`);
	return {
		...describeTable(text, context),
		files: new DiskFiles(`${data}/store`),
		path: uuid!,
		parts: parts === "" ? [] : parts.split("\n"),
	};
}
