#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { VERSION } from "./common/version.ts";

/** The program `timeplus-ts`. */

type Run = (args: readonly string[]) => Promise<number | undefined>;

const commands: Readonly<Record<string, () => Promise<Run>>> = {
	client: async () => (await import("./client/client.ts")).runClient,
	server: async () => (await import("./server/main.ts")).runServer,
	local: async () => (await import("./client/local.ts")).runLocal,
};

const help = ["Use one of the following commands:", ...Object.keys(commands).map((name) => `timeplus-ts ${name} [args] `), ""].join("\n");

async function main([command = "", ...args]: readonly string[]): Promise<number | undefined> {
	const load = Object.hasOwn(commands, command) ? commands[command] : undefined;
	if (load) return (await load())(args);
	if (command === "--help" || command === "-h" || command === "help") {
		process.stdout.write(help);
		return 0;
	}
	if (command === "--version" || command === "-V") {
		const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
		process.stdout.write(`timeplus-ts version ${version}, like Proton ${VERSION}.\n`);
		return 0;
	}
	process.stderr.write(help);
	return 255;
}

const code = await main(process.argv.slice(2));
if (code !== undefined) process.exitCode = code & 255;
