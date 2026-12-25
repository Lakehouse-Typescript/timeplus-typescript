import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { createInterface, type Interface } from "node:readline";
import { bytesToString, decodeUtf8, encodeUtf8 } from "../common/bstr.ts";
import { toDbError } from "../common/errors.ts";
import { Settings } from "../common/settings.ts";
import { VERSION } from "../common/version.ts";
import { parseStatement } from "../parser/index.ts";
import { errorDisplay } from "./errors.ts";
import type { ServerLink } from "./link.ts";
import { print, printError } from "./result-output.ts";
import type { QueryRunner } from "./runner.ts";

/** Reading queries from a terminal, one after the other. */

const keywords =
	"CREATE DATABASE IF NOT EXISTS TEMPORARY STREAM VIEW ON DEFAULT MATERIALIZED ALIAS ENGINE AS SETTINGS ATTACH DETACH DROP RENAME TO ALTER ADD MODIFY CLEAR COLUMN AFTER PRIMARY KEY CHECK PARTITION PART FREEZE FETCH FROM SHOW INTO OUTFILE FORMAT STREAMS DATABASES LIKE CASE WHEN THEN ELSE END DESCRIBE USE SET OPTIMIZE FINAL INSERT VALUES SELECT DISTINCT SAMPLE ARRAY JOIN GLOBAL ANY ALL INNER LEFT RIGHT FULL OUTER CROSS USING PREWHERE WHERE GROUP BY WITH TOTALS HAVING ORDER LIMIT UNION AND OR ASC IN KILL QUERY SYNC ASYNC BETWEEN TRUNCATE USER ROLE PROFILE QUOTA POLICY ROW GRANT REVOKE EXCEPT REPLACE INTERVAL TTL EMIT".split(
		" ",
	);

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

async function loadNames(open: () => Promise<ServerLink>, limit: number): Promise<string[]> {
	const places = ["functions", "table_engines", "formats", "table_functions", "data_type_families", "settings"].map(
		(name) => `system.${name}`,
	);
	const own = limit > 0 ? ["databases", "tables", "columns"].map((name) => `system.${name}`) : [];
	const parts = [
		...places.map((place) => `SELECT name FROM ${place}`),
		...own.map((place) => `SELECT name FROM (SELECT DISTINCT name FROM ${place} LIMIT ${limit})`),
	];
	const link = await open();
	try {
		return await fetchTexts(link, `SELECT DISTINCT name FROM (${parts.join(" UNION ALL ")})${internal}`);
	} finally {
		link.close();
	}
}

/** Gives the words that can stand at the end of a line. */
class Suggestions {
	#names: string[] = [...keywords];

	add(names: readonly string[]): void {
		this.#names = [...new Set([...this.#names, ...names])].sort();
	}

	complete(line: string): [string[], string] {
		const word = /[\w$]*$/.exec(line)![0];
		if (word === "") return [[], word];
		const lower = word.toLowerCase();
		return [this.#names.filter((name) => name.toLowerCase().startsWith(lower)), word];
	}
}

const defaultHistory = (): string => process.env.PROTON_HISTORY_FILE ?? `${homedir()}/.proton-client-history`;

function readHistory(path: string): string[] {
	try {
		if (!existsSync(path)) writeFileSync(path, "");
		// Entries of several lines have their time before them, and all lines behind it belong to one.
		return readFileSync(path, "utf8")
			.split(/^### .*\n/m)
			.map((entry) => entry.trimEnd().replaceAll("\n", " "))
			.filter((entry) => entry !== "")
			.reverse()
			.slice(0, 1000);
	} catch {
		print(
			"Note: Command history (optional) is not available. To save your commands, start the client with '--history_file path/to/writable/location'\n",
		);
		return [];
	}
}

function remember(path: string, query: string): void {
	const time = new Date().toISOString().replace("T", " ").replace("Z", "");
	try {
		appendFileSync(path, `### ${time}\n${query}\n`);
	} catch {
		// It was told at the start already.
	}
}

/** Asks for lines until a query is whole. Undefined at the end of the input. */
async function readQuery(terminal: Interface, prompt: string, isMultiline: boolean): Promise<string | undefined> {
	const ask = (text: string): Promise<string | undefined> =>
		new Promise((done) => {
			const end = (): void => done(undefined);
			terminal.once("close", end);
			terminal.question(text, (line) => {
				terminal.off("close", end);
				done(line);
			});
		});
	let query = "";
	for (;;) {
		const line = await ask(query === "" ? prompt : ":-] ");
		if (line === undefined) return undefined;
		const trimmed = line.trimEnd();
		if (query === "" && trimmed === "") continue;
		const goesOn = trimmed.endsWith("\\") && !trimmed.endsWith("\\G");
		query += (query === "" ? "" : "\n") + (goesOn ? trimmed.slice(0, -1) : trimmed);
		const isWhole = /(;|\\G)$/.test(query) || isExit(encodeUtf8(query)) || /^\s*\\/.test(query);
		if (!goesOn && (isWhole || !isMultiline)) return query;
	}
}

const isNewYear = (): boolean => {
	const [month, day] = [new Date().getMonth(), new Date().getDate()];
	return (month === 11 && day > 20) || (month === 0 && day <= 5);
};

export function showVersion(name: string): void {
	print(`\x1b[0J\x1b[?25hproton ${name} version ${VERSION}.\n`);
}

/** Runs queries until the user has enough. */
export async function runInteractive(runner: QueryRunner, options: TerminalOptions): Promise<number> {
	const { prompt, isMultiline, openLink, runFile } = options;
	const { link } = runner.options;
	const history = options.historyFile ?? defaultHistory();
	const suggestions = new Suggestions();
	if (openLink && options.suggestions !== undefined) {
		loadNames(openLink, options.suggestions).then(
			(names) => suggestions.add(names.map(decodeUtf8)),
			(error) => printError(`Cannot load data for command line suggestions: ${toDbError(error).display()}\n`),
		);
	}
	if (openLink && options.showsWarnings) await showWarnings(openLink);
	const makeTerminal = (): Interface => {
		const made = createInterface({
			input: process.stdin,
			output: process.stdout,
			terminal: true,
			historySize: 1000,
			history: readHistory(history),
			completer: (line: string) => suggestions.complete(line),
		});
		// Ctrl-C while there is no query only empties the line.
		made.on("SIGINT", () => made.write("", { ctrl: true, name: "u" }));
		return made;
	};
	for (;;) {
		const terminal = makeTerminal();
		const line = await readQuery(terminal, decodeUtf8(prompt.replaceAll("{database}", link.database || "default")), isMultiline);
		terminal.close();
		if (line === undefined) break;
		remember(history, line);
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
