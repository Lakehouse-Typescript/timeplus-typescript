import { spawn } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { decodeUtf8 } from "../common/bstr.ts";
import { toDbError } from "../common/errors.ts";
import { hintsSuffix } from "../common/hints.ts";
import { VERSION } from "../common/version.ts";
import type { EngineOptions } from "../engine.ts";
import { ArgumentError, readServerArguments, type ServerArguments, serverHelp } from "./arguments.ts";
import { Logs } from "./logs.ts";
import { readServerConfig, Server } from "./server.ts";

/** `timeplus-ts server` */

/** What the shell gets for arguments that cannot be understood. */
const EXIT_CONFIG = 78;

/** Starts the same program again without a terminal, and leaves it alone. */
function startDaemon(args: readonly string[]): number {
	const [node, program] = process.argv as [string, string];
	const all = [...process.execArgv, program, "server", ...args.filter((argument) => argument !== "--daemon")];
	spawn(node, all, { detached: true, stdio: "ignore" }).unref();
	return 0;
}

function setUmask(mask: string): void {
	if (!/^[0-7]+$/.test(mask)) throw new ArgumentError(`Invalid argument: umask contains non-octal characters: ${mask}`);
	process.umask(Number.parseInt(mask, 8));
}

/** Runs a server until a signal ends it. Gives the exit code if it cannot start or has nothing to run for. */
export async function runServer(args: readonly string[]): Promise<number | undefined> {
	let read: ServerArguments;
	try {
		read = readServerArguments(args);
		const umask = read.given.get("umask");
		if (umask !== undefined) setUmask(umask);
	} catch (error) {
		if (!(error instanceof ArgumentError)) throw error;
		process.stderr.write(`${error.message}\n`);
		return EXIT_CONFIG;
	}
	const { given, overrides } = read;
	if (given.has("help")) {
		process.stdout.write(serverHelp());
		return 0;
	}
	if (given.has("version")) {
		process.stdout.write(`proton server version ${VERSION}.\n`);
		return 0;
	}
	if (given.has("daemon")) return startDaemon(args);

	const configPath = given.get("config-file");
	let logs: Logs | undefined;
	/** Until it is known where the messages go. */
	let log: NonNullable<EngineOptions["log"]> = (_level, _source, message) => {
		process.stderr.write(`${message}\n`);
	};
	try {
		process.stderr.write(`Processing configuration file '${configPath ?? "config.xml"}'.\n`);
		if (configPath === undefined && !existsSync("config.xml")) {
			process.stderr.write("There is no file 'config.xml', will use embedded config.\n");
		}
		const config = readServerConfig(configPath, overrides);
		logs = new Logs(config);
		log = logs.write;
		const server = new Server({ config, ...(configPath !== undefined && { configPath }), logs });
		const pidFile = given.get("pid-file") ?? given.get("pidfile");
		if (pidFile !== undefined) {
			writeFileSync(pidFile, String(process.pid));
			process.once("exit", () => rmSync(pidFile, { force: true }));
		}
		const tellMistakes = (): void => {
			for (const [path, hints] of config.misspelled()) {
				server.engine.log("warning", "Application", `Nothing uses the value ${path} of the configuration${hintsSuffix(hints)}`);
			}
		};
		try {
			await server.start();
		} catch (error) {
			tellMistakes();
			await server.stop();
			throw error;
		}
		tellMistakes();
		server.engine.log("information", "Application", "Ready for connections.");
		const stop = (signal: NodeJS.Signals): void => {
			const names: Partial<Record<NodeJS.Signals, string>> = { SIGINT: "Interrupt", SIGTERM: "Terminated" };
			server.engine.log("information", "Application", `Received termination signal (${names[signal]})`);
			void server.stop().then(() => process.exit(0));
		};
		process.once("SIGINT", stop);
		process.once("SIGTERM", stop);
		return undefined;
	} catch (error) {
		const known = toDbError(error);
		if (known.codeName === "CANNOT_CREATE_DIRECTORY" && configPath === undefined) {
			known.message += ". Start in another folder, or name one for the data with -- --path=<folder>";
		}
		const text = `${known.display()} (version ${VERSION})`;
		log("error", "Application", text);
		// Whoever has started it is told, also if the configuration sends the messages only to files.
		if (logs && !logs.hasConsole) process.stderr.write(`${decodeUtf8(text)}\n`);
		return known.code & 255;
	}
}
