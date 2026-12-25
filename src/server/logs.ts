import {
	closeSync,
	createReadStream,
	createWriteStream,
	existsSync,
	fstatSync,
	mkdirSync,
	openSync,
	renameSync,
	rmSync,
	writeSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { isatty } from "node:tty";
import { createGzip } from "node:zlib";
import { decodeUtf8, encodeUtf8 } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";
import { type LogLevel, logLevels } from "../common/loggers.ts";
import type { EngineOptions } from "../engine.ts";
import type { Configuration } from "./config/node.ts";

/** Where the messages of the server go: the console, and files that make room for a new one when they are full. */

function levelNamed(name: string): LogLevel {
	const known = logLevels.find((level) => level === name.toLowerCase());
	if (known) return known;
	throw new DbError("INVALID_CONFIG_PARAMETER", `Not a valid log level: ${name}`);
}

/** The level for all messages in the configuration, and those for single sources. */
export function levelsIn(config: Configuration): { all: LogLevel; sources: [name: string, level: LogLevel][] } {
	const sources = config.keys("logger.levels").map((key): [string, LogLevel] => {
		const path = `logger.levels.${key}`;
		const isEntry = /^logger(\[|$)/.test(key);
		const [name, level] = isEntry ? [config.string(`${path}.name`), config.string(`${path}.level`)] : [key, config.string(path)];
		return [encodeUtf8(name), levelNamed(level || "trace")];
	});
	return { all: levelNamed(config.string("logger.level") || "trace"), sources };
}

const sizeUnits: Readonly<Record<string, number>> = { "": 1, K: 2 ** 10, M: 2 ** 20, G: 2 ** 30 };

/** Bytes in a size such as `100M`; no limit for `never`. */
function bytesOf(size: string): number {
	const [, count, unit = ""] = /^\s*(\d+)\s*([KMG]?)\s*$/.exec(size) ?? [];
	return count === undefined ? Number.POSITIVE_INFINITY : Number(count) * sizeUnits[unit]!;
}

/** A file that is moved to `<name>.0` when it is full, the one before it to `<name>.1`, and so on. */
export class LogFile {
	readonly #path: string;
	readonly #most: number;
	readonly #kept: number;
	readonly #compresses: boolean;
	#descriptor: number;
	#size: number;

	constructor(path: string, { size, count, compress }: { size: string; count: number; compress: boolean }) {
		this.#path = resolve(path);
		this.#most = bytesOf(size);
		this.#kept = count;
		this.#compresses = compress;
		mkdirSync(dirname(this.#path), { recursive: true });
		this.#descriptor = openSync(this.#path, "a", 0o640);
		this.#size = fstatSync(this.#descriptor).size;
	}

	write(line: string): void {
		if (this.#size >= this.#most) this.#rotate();
		this.#size += writeSync(this.#descriptor, line);
	}

	#rotate(): void {
		closeSync(this.#descriptor);
		for (const ending of ["", ".gz"]) {
			const nth = (i: number): string => `${this.#path}.${i}${ending}`;
			rmSync(nth(this.#kept - 1), { force: true });
			for (let i = this.#kept - 2; i >= 0; i--) if (existsSync(nth(i))) renameSync(nth(i), nth(i + 1));
		}
		const full = `${this.#path}.0`;
		if (this.#kept > 0) renameSync(this.#path, full);
		else rmSync(this.#path, { force: true });
		this.#descriptor = openSync(this.#path, "a", 0o640);
		this.#size = 0;
		if (this.#compresses && this.#kept > 0) void this.#compress(full);
	}

	async #compress(path: string): Promise<void> {
		try {
			await pipeline(createReadStream(path), createGzip(), createWriteStream(`${path}.gz`));
			rmSync(path, { force: true });
		} catch {
			// The file can have been moved on in the meantime. It stays as it is.
			rmSync(`${path}.gz`, { force: true });
		}
	}

	close(): void {
		closeSync(this.#descriptor);
	}
}

/** Opens the files that the configuration names and gives the function that writes a message. */
export function openLogs(config: Configuration): NonNullable<EngineOptions["log"]> {
	const open = (path: string): LogFile | undefined =>
		path === ""
			? undefined
			: new LogFile(path, {
					size: config.string("logger.size") || "100M",
					count: config.number("logger.count", 1),
					compress: config.bool("logger.compress", true),
				});
	const paths = { log: config.string("logger.log"), errors: config.string("logger.errorlog") };
	if (paths.log !== "") process.stderr.write(`Logging ${config.string("logger.level") || "trace"} to ${paths.log}\n`);
	if (paths.errors !== "") process.stderr.write(`Logging errors to ${paths.errors}\n`);
	const [all, errors] = [open(paths.log), open(paths.errors)];
	const errorLevel = logLevels.indexOf(levelNamed(config.string("logger.errorlog_level") || "notice"));
	const hasConsole = config.bool("logger.console", isatty(0) || isatty(2));
	return (level, source, message) => {
		const time = new Date().toISOString().replace("T", " ").replace("Z", "000").replaceAll("-", ".");
		const kind = level[0]!.toUpperCase() + level.slice(1);
		const line = `${time} [ ${process.pid} ] {} <${kind}> ${decodeUtf8(source)}: ${decodeUtf8(message)}\n`;
		all?.write(line);
		if (logLevels.indexOf(level) <= errorLevel) errors?.write(line);
		if (hasConsole) process.stderr.write(line);
	};
}
