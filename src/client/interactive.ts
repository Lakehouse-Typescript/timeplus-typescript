import { accessSync, constants, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { bytesToString, decodeUtf8, encodeUtf8 } from "../common/bstr.ts";
import { toDbError } from "../common/errors.ts";
import { Settings } from "../common/settings.ts";
import { VERSION } from "../common/version.ts";
import { parseStatement } from "../parser/index.ts";
import { errorDisplay } from "./errors.ts";
import { History } from "./history.ts";
import type { ServerLink } from "./link.ts";
import { Prompt } from "./prompt.ts";
import { print, printError } from "./result-output.ts";
import type { QueryRunner } from "./runner.ts";
import { Suggestions } from "./suggestions.ts";

/** Reading queries from a terminal, one after the other. */

/** Where the queries of earlier times are, in the first folder that can be written to. */
function defaultHistory(): string {
	const given = process.env.PROTON_HISTORY_FILE;
	if (given) return given;
	const folder = [homedir(), "/var/lib/proton", "/tmp"].find((path) => {
		try {
			accessSync(path, constants.W_OK);
			return true;
		} catch {
			return false;
		}
	});
	return `${folder ?? "/tmp"}/.proton-client-history`;
}

const exits: ReadonlySet<string> = new Set([
	...["exit", "quit", "logout", "учше", "йгше", "дщпщге", "учшеж", "йгшеж", "дщпщгеж"],
	...["q", "й", "\\q", "\\Q", "\\й", "\\Й", ":q", "Жй"],
]);

const commands: readonly (readonly [short: string, long: string])[] = [
	["\\l", "SHOW DATABASES"],
	["\\d", "SHOW STREAMS"],
	["\\c", "USE"],
];

/** `exit`, `quit` and so on. */
export const isExit = (text: string): boolean => exits.has(decodeUtf8(text).replace(/^[\s;]+|[\s;]+$/g, ""));

export interface TerminalOptions {
	/** `{display_name} :) ` */
	readonly prompt: string;
	readonly historyFile: string | undefined;
	/** Enter does not end a query, a semicolon does. */
	readonly isMultiline: boolean;
	readonly isColoured: boolean;
	/** How many names of databases, tables and columns are suggested; undefined for no suggestions at all. */
	readonly suggestions: number | undefined;
	/** Another link for what goes on beside the queries. */
	readonly openLink: (() => Promise<ServerLink>) | undefined;
	readonly showsWarnings: boolean;
	/** Reads a file of queries for `\i`. */
	readonly runFile: (path: string) => Promise<boolean>;
}

/** The first column of a result. */
async function fetchTexts(link: ServerLink, text: string): Promise<string[]> {
	const found: string[] = [];
	await link.sendQuery({ text, statement: parseStatement(text), id: "", settings: new Settings(), parameters: new Map() });
	await link.sendBlock(undefined);
	for (;;) {
		const packet = await link.receive();
		if (packet.kind === "end") return found;
		if (packet.kind === "exception") throw new Error(errorDisplay(packet.error));
		if (packet.kind !== "data") continue;
		const { block } = packet;
		for (let row = 0; row < block.rows; row++) found.push(String(block.columns[0]!.column.get(row)));
	}
}

const internal = " SETTINGS _tp_internal_system_open_sesame = true, is_internal = true";

/** Loads the names that can be suggested, at most `limit` of the databases, streams and columns each. */
async function loadNames(open: () => Promise<ServerLink>, limit: number): Promise<string[]> {
	const names = (place: string, column = "name"): string => `SELECT ${column} AS name FROM system.${place}`;
	const parts = [
		...["functions", "table_engines", "formats", "table_functions", "data_type_families", "stream_settings", "settings"].map((one) =>
			names(one),
		),
		names("macros", "macro"),
		names("storage_policies", "policy_name"),
		"SELECT concat(func.name, comb.name) AS name FROM system.functions AS func CROSS JOIN system.aggregate_function_combinators AS comb WHERE is_aggregate",
		...(limit > 0 ? ["databases", "tables", "dictionaries", "columns"] : []).map(
			(place) => `SELECT name FROM (SELECT DISTINCT name FROM system.${place} LIMIT ${limit})`,
		),
	];
	const link = await open();
	try {
		const words = "array_join(extract_all(name, '[\\\\w_]{2,}'))";
		return await fetchTexts(link, `SELECT DISTINCT ${words} AS word FROM (${parts.join(" UNION ALL ")}) WHERE not_empty(word)${internal}`);
	} finally {
		link.close();
	}
}

/** Asks for lines until a query is whole. Undefined at the end of the input. */
async function readQuery(prompt: Prompt, first: string, isMultiline: boolean): Promise<string | undefined> {
	let query = "";
	let goesOn = false;
	for (;;) {
		const { line, isAborted } = await prompt.read(goesOn ? ":-] " : first);
		if (isAborted) {
			query = "";
			goesOn = false;
			continue;
		}
		if (line === undefined) return undefined;
		let text = line.trimEnd();
		if (text === "") {
			if (query !== "" && !isMultiline && !prompt.hasMore) return query;
			continue;
		}
		const isExtended = text.endsWith("\\");
		goesOn = isExtended || (isMultiline && !/(;|\\G)$/.test(text)) || prompt.hasMore;
		if (isExtended) text = text.slice(0, -1).trim();
		if (text === "") continue;
		query += (query === "" ? "" : "\n") + text;
		if (!goesOn) return query;
	}
}

/** Not always, so that it is a surprise. */
const isNewYear = (): boolean => {
	const now = new Date();
	if (Math.floor(now.getTime() / 1000) % 3 !== 0) return false;
	const [month, day] = [now.getMonth(), now.getDate()];
	return (month === 11 && day >= 20) || (month === 0 && day <= 5);
};

export function showVersion(name: string): void {
	print(`\x1b[0J\x1b[?25hproton ${name} version ${VERSION}.\n`);
}

/** Runs queries until the user has enough. */
export async function runInteractive(runner: QueryRunner, options: TerminalOptions): Promise<number> {
	const { prompt, isMultiline, openLink, runFile } = options;
	const { link } = runner.options;
	const suggestions = new Suggestions();
	if (openLink && options.suggestions !== undefined) {
		loadNames(openLink, options.suggestions).then(
			(names) => suggestions.add(names.map(decodeUtf8)),
			(error) => printError(`Cannot load data for command line suggestions: ${toDbError(error).display()}\n`),
		);
	}
	if (openLink && options.showsWarnings) await showWarnings(openLink);
	const history = new History(options.historyFile ?? defaultHistory(), print);
	const terminal = new Prompt({
		input: process.stdin,
		output: process.stdout,
		history,
		suggestions,
		isColoured: options.isColoured,
		isMultiline,
	});
	for (;;) {
		terminal.open();
		const line = await readQuery(terminal, decodeUtf8(prompt.replaceAll("{database}", link.database || "default")), isMultiline);
		terminal.close();
		if (line === undefined) break;
		history.add(line);
		let query = encodeUtf8(line);
		const isVertical = query.endsWith("\\G");
		if (isVertical) query = query.slice(0, -2);
		if (isExit(query)) break;
		for (const [short, long] of commands) {
			const rest = query.trimStart();
			if (rest.startsWith(short) && /^(\s|;|$)/.test(rest.slice(short.length))) query = long + rest.slice(short.length);
		}
		try {
			const file = /^\s*\\i\s*(.*?)[\s;]*$/s.exec(query);
			if (!(await (file ? runFile(decodeUtf8(file[1]!)) : runner.run(query, isVertical)))) break;
		} catch (error) {
			const failure = toDbError(error);
			printError(`Exception on client:\n${failure.display()}\n\n`);
			if (!link.isOpen) await link.open();
		}
	}
	print(isNewYear() ? "Happy new year.\n" : "Bye.\n");
	return 0;
}

async function showWarnings(open: () => Promise<ServerLink>): Promise<void> {
	try {
		const link = await open();
		const messages = await fetchTexts(link, `SELECT message FROM system.warnings${internal}`);
		link.close();
		if (messages.length > 0) print(`Warnings:\n${messages.map((message) => ` * ${message}\n`).join("")}\n`);
	} catch {
		// Older servers do not have that table.
	}
}

/** Reads a file of queries as a byte string. */
export const readQueries = (path: string): string => bytesToString(readFileSync(path));
