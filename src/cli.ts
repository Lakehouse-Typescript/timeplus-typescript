#!/usr/bin/env node
import { cliName } from "./cli-name.ts";
import { readFileSync } from "node:fs";
import { setFlagsFromString } from "node:v8";
import { VERSION } from "./common/version.ts";

/** The program `timeplus-ts`. */

type Run = (args: readonly string[]) => Promise<number | undefined>;

interface Command {
	readonly help: string;
	load(): Promise<Run>;
}

const commands: Readonly<Record<string, Command>> = {
	server: {
		help: "runs a server with the ports of Proton",
		load: async () => (await import("./server/main.ts")).runServer,
	},
	client: {
		help: "sends queries to a server, or opens a prompt for them",
		load: async () => (await import("./client/client.ts")).runClient,
	},
	local: {
		help: "runs queries on files and on what comes in through a pipe, without a server",
		load: async () => (await import("./client/local.ts")).runLocal,
	},
};

const help = `Usage: ${cliName} <command> [options]

Commands:
${Object.entries(commands)
	.map(([name, command]) => `${cliName} ${name.padEnd(6)} [args]   ${command.help}`)
	.join("\n")}

Options:
  -h, --help  Show this help
  --version   Print the installed version

${cliName} <command> --help shows the options of a command.

Example:
  ${cliName} local -q "SELECT 1"
`;

/** The oldest Node.js that has all that we need. */
const OLDEST_NODE = [22, 15] as const;

function isOldNode(): boolean {
	const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
	return major < OLDEST_NODE[0] || (major === OLDEST_NODE[0] && minor < OLDEST_NODE[1]);
}

/** The version of the package; empty if the program was put into one file and is somewhere else. */
function ownVersion(): string {
	try {
		const { name, version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as Record<string, string>;
		return name === "timeplus-typescript" ? ` version ${version}` : "";
	} catch {
		return "";
	}
}

async function main([command = "", ...args]: readonly string[]): Promise<number | undefined> {
	if (isOldNode()) {
		process.stderr.write(`${cliName} needs Node.js ${OLDEST_NODE.join(".")} or later, and this is ${process.versions.node}.\n`);
		return 1;
	}
	const known = Object.hasOwn(commands, command) ? commands[command] : undefined;
	if (known) return (await known.load())(args);
	if (command === "--help" || command === "-h" || command === "help") {
		process.stdout.write(help);
		return 0;
	}
	if (command === "--version" || command === "-V") {
		process.stdout.write(`${cliName}${ownVersion()}, like Proton ${VERSION}.\n`);
		return 0;
	}
	process.stderr.write(command === "" ? help : `There is no command ${command}. Run ${cliName} --help for usage.\n`);
	return 255;
}

// The memory of columns lies outside of the heap, but counts when Node.js decides when to look for garbage. While rows are inserted it would
// go through the whole heap some ten times a second. With this it waits until there is about as much garbage as there is data.
setFlagsFromString("--heap-growing-percent=100");
// Otherwise columns that are made often are put with the data that lives long, and only a look through the whole heap frees them.
setFlagsFromString("--no-allocation-site-pretenuring");

const code = await main(process.argv.slice(2));
if (code !== undefined) process.exitCode = code & 255;
