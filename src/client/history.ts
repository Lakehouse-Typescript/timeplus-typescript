import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

/** Queries of earlier times, in a file with the time of each before it. Line ends inside of a query are kept as ^W. */

const MOST = 1000;
const NEW_LINE = "\x17";

function timeText(): string {
	const now = new Date();
	const two = (value: number): string => String(value).padStart(2, "0");
	const day = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
	const time = `${two(now.getHours())}:${two(now.getMinutes())}:${two(now.getSeconds())}`;
	return `### ${day} ${time}.${String(now.getMilliseconds()).padStart(3, "0")}`;
}

const isTime = (line: string): boolean => /^### .{23}$/.test(line);

export class History {
	readonly #path: string | undefined;
	/** The oldest first, each query once. */
	readonly entries: string[] = [];

	/** `print` is for what the user should know about the file. */
	constructor(path: string | undefined, print: (text: string) => void) {
		this.#path = path;
		if (path === undefined) return;
		try {
			if (!existsSync(path)) writeFileSync(path, "");
			const lines = readFileSync(path, "utf8").split("\n");
			const isOld = lines[0] !== "" && !isTime(lines[0]!);
			const queries = lines.filter((line) => line !== "" && (isOld || !isTime(line)));
			for (const query of queries) this.#remember(query.replaceAll(NEW_LINE, "\n"));
			if (isOld) print(`The history file (${path}) is in old format. ${queries.length} lines, ${this.entries.length} unique lines.\n`);
			if (isOld) writeFileSync(path, this.entries.map((query) => this.#lines(query)).join(""));
			else if (queries.length > MOST) writeFileSync(path, lines.slice(-2 * MOST - 1).join("\n"));
		} catch {
			this.#path = undefined;
			print(
				"Note: Command history (optional) is not available. To save your commands, start the client with '--history_file path/to/writable/location'\n",
			);
		}
	}

	#remember(query: string): void {
		const known = this.entries.lastIndexOf(query);
		if (known >= 0) this.entries.splice(known, 1);
		this.entries.push(query);
		if (this.entries.length > MOST) this.entries.shift();
	}

	#lines(query: string): string {
		return `${timeText()}\n${query.replaceAll("\n", NEW_LINE)}\n`;
	}

	add(query: string): void {
		if (query === this.entries.at(-1)) return;
		this.#remember(query);
		if (this.#path === undefined) return;
		try {
			appendFileSync(this.#path, this.#lines(query));
		} catch {
			// The file was there at the start; without it the queries are only kept here.
		}
	}
}
