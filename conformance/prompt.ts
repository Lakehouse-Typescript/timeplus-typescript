/**
 * Presses the same keys in the prompt of the client of a real Proton and in that of this project, both at a real server, and compares
 * the screens: `node conformance/prompt.ts --folder=/tmp/prompt [--only=basic] [--show]`. The other options are in `server-pair.ts`.
 */

import { rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { type Conversation, colouredQueries, conversations } from "./prompt-cases.ts";
import { Comparison, pairOptions } from "./server-pair.ts";
import { ServerProcess } from "./server-process.ts";
import { Terminal } from "./terminal.ts";

const { values: options } = parseArgs({ options: { ...pairOptions, show: { type: "boolean", default: false } } });
const folder = resolve(options.folder);
const ours = options.program ? resolve(options.program) : `--experimental-strip-types ${join(import.meta.dirname, "../src/cli.ts")}`;
const programs = [options.proton, `${process.execPath} --no-warnings ${ours}`];
const server = new ServerProcess({ folder: join(folder, "server"), port: Number(options.port), program: options.proton });
const comparison = new Comparison();

async function openBoth(name: string, more = ""): Promise<[real: Terminal, ours: Terminal]> {
	const editor = join(folder, "editor.sh");
	writeFileSync(editor, "#!/bin/sh\nsed -i 's/one/two/' \"$1\"\n", { mode: 0o755 });
	const login = `client --port ${server.tcpPort} --user proton --password proton@t+ ${more}`;
	const both = programs.map((program, i) => {
		const home = join(folder, `${name}-${i}`);
		rmSync(home, { recursive: true, force: true });
		return new Terminal(`${program} ${login}`, home, { EDITOR: editor });
	}) as [Terminal, Terminal];
	for (const terminal of both) {
		for (let i = 0; i < 60 && !terminal.lines.some((line) => line.includes(":)")); i++) await terminal.wait(500);
		await terminal.wait(2000);
	}
	return both;
}

const withoutChance = (line: string): string =>
	line.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{22}/g, "‹id›").replace(/Elapsed: [\d.]+ sec\..*/, "Elapsed: ‹time›");

/** All that is to be seen. After a difference only what belongs to the last prompt. */
function look(terminal: Terminal, isApart: boolean): string {
	const lines = terminal.lines.map(withoutChance);
	const [row, column] = terminal.cursor;
	const from = isApart
		? Math.max(
				0,
				lines.findLastIndex((line) => /^proton :\)|\((reverse-)?i-search/.test(line)),
			)
		: 0;
	const styles = isApart ? [] : terminal.styles.filter((style) => style !== "");
	return [...lines.slice(from), `cursor ${row - from} ${column}`, ...styles].join("\n");
}

async function compareConversation(name: string, { options: more, keys }: Conversation): Promise<void> {
	const both = await openBoth(name, more);
	let isApart = false;
	for (const text of keys) {
		for (const terminal of both) terminal.send(text);
		let seen: string[] = [];
		// What differs may only be late.
		for (let i = 0; i < 6; i++) {
			for (const terminal of both) await terminal.wait(i === 0 ? 500 : 800);
			seen = both.map((terminal) => look(terminal, isApart));
			if (seen[0] === seen[1]) break;
		}
		if (options.show) console.log(`--- ${name} ${JSON.stringify(text)}\n${seen[0]}`);
		comparison.add(`${name}: ${JSON.stringify(text).slice(0, 80)}`, seen[0]!, seen[1]!);
		if (seen[0] !== seen[1]) isApart = true;
	}
	for (const terminal of both) await terminal.close();
}

/** With `--highlight=0` queries are written without colours, but the client prints them with colours. */
async function compareColours(): Promise<void> {
	const both = await openBoth("colours-of-queries", "--highlight=0 --readonly=1");
	for (const query of colouredQueries) {
		const seen: string[] = [];
		for (const terminal of both) {
			// An empty screen for each.
			terminal.send("\x0c");
			await terminal.wait(300);
			terminal.send(`${query}\r`);
			for (let i = 0; i < 10 && !terminal.lines.some((line) => /^(Query id:|Elapsed:|Ok\.|Syntax error)/.test(line)); i++)
				await terminal.wait(600);
			const lines = terminal.lines;
			const end = lines.findIndex((line) => line.startsWith("Query id:"));
			seen.push([...lines.slice(0, end), ...terminal.styles.slice(0, end)].join("\n"));
		}
		comparison.add(`colours: ${query.slice(0, 80)}`, seen[0]!, seen[1]!);
	}
	for (const terminal of both) await terminal.close();
}

await server.start();
try {
	for (const [name, conversation] of Object.entries(conversations)) {
		if (name.includes(options.only)) await compareConversation(name, conversation);
	}
	if ("queries".includes(options.only)) await compareColours();
} finally {
	await server.stop();
}
comparison.finish();
