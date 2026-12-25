import { closeSync, createReadStream, createWriteStream, existsSync, fstatSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { isatty } from "node:tty";
import { createGzip } from "node:zlib";
import { decodeUtf8, encodeUtf8 } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";
import { isShown, type LogLevel, type LogOutputs, logLevels } from "../common/loggers.ts";
import { maskText } from "../common/masks.ts";
import type { EngineOptions } from "../engine.ts";
import { makeFolder } from "../storage/folder-lock.ts";
import type { Configuration } from "./config/node.ts";

/** Where the messages of the server go: the console, and files that make room for a new one when they are full. */

function levelNamed(name: string): LogLevel {
	const known = logLevels.find((level) => level === name.toLowerCase());
	if (known) return known;
	throw new DbError("INVALID_CONFIG_PARAMETER", `Not a valid log level: ${name}`);
}

type Place = "log" | "errorlog" | "console";

/** Where the configuration wants messages, and the least important that each place gets. */
function placesIn(config: Configuration): Map<Place, LogLevel> {
	const places = new Map<Place, LogLevel>();
	const level = config.string("logger.level") || "trace";
	if (config.string("logger.log") !== "") places.set("log", levelNamed(level));
	if (config.string("logger.errorlog") !== "") {
		places.set("errorlog", levelNamed(config.string("logger.errorlog_level") || "notice"));
	}
	if (config.bool("logger.console", isatty(0) || isatty(2) || places.size === 0)) {
		places.set("console", levelNamed(config.string("logger.console_log_level") || level));
	}
	return places;
}

/**
 * The level for all messages, which is that of the place that gets the most, and those for single sources. Without any place it is up to
 * whoever has opened the server what to do with the messages.
 */
export function levelsIn(config: Configuration): { all: LogLevel; sources: [name: string, level: LogLevel][] } {
	const sources = config.keys("logger.levels").map((key): [string, LogLevel] => {
		const path = `logger.levels.${key}`;
		const isEntry = /^logger(\[|$)/.test(key);
		const [name, level] = isEntry ? [config.string(`${path}.name`), config.string(`${path}.level`)] : [key, config.string(path)];
		return [encodeUtf8(name), levelNamed(level || "trace")];
	});
	const levels = [...placesIn(config).values()];
	if (levels.length === 0) levels.push(levelNamed(config.string("logger.level") || "trace"));
	return { all: levels.reduce((most, level) => (isShown(most, level) ? level : most)), sources };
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
		makeFolder(dirname(this.#path));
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

/** Writes messages to the files that the configuration names, and to the console. */
export class Logs implements LogOutputs {
	readonly #places: Map<Place, LogLevel>;
	readonly #writers: Partial<Record<Place, (line: string) => void>>;

	constructor(config: Configuration) {
		this.#places = placesIn(config);
		const open = (path: string): ((line: string) => void) => {
			const file = new LogFile(path, {
				size: config.string("logger.size") || "100M",
				count: config.number("logger.count", 1),
				compress: config.bool("logger.compress", true),
			});
			return (line) => file.write(line);
		};
		const paths = { log: config.string("logger.log"), errors: config.string("logger.errorlog") };
		if (paths.log !== "") process.stderr.write(`Logging ${config.string("logger.level") || "trace"} to ${paths.log}\n`);
		if (paths.errors !== "") process.stderr.write(`Logging errors to ${paths.errors}\n`);
		this.#writers = {
			...(paths.log !== "" && { log: open(paths.log) }),
			...(paths.errors !== "" && { errorlog: open(paths.errors) }),
			console: (line) => process.stderr.write(line),
		};
	}

	/** Whether whoever has started the server sees the messages. */
	get hasConsole(): boolean {
		return (this.#places.get("console") ?? "none") !== "none";
	}

	/** Takes the levels from a configuration that was read again. The files stay the same. */
	setLevels(config: Configuration): void {
		const levels = placesIn(config);
		for (const place of ["log", "errorlog", "console"] as const) this.#places.set(place, levels.get(place) ?? "none");
	}

	/** The log of errors keeps its level. */
	follow(level: LogLevel, isForAll: boolean): void {
		for (const place of ["log", "console"] as const) {
			const now = this.#places.get(place);
			if (now && (isForAll || !isShown(level, now))) this.#places.set(place, level);
		}
	}

	readonly write: NonNullable<EngineOptions["log"]> = (level, source, message) => {
		const time = new Date().toISOString().replace("T", " ").replace("Z", "000").replaceAll("-", ".");
		const kind = level[0]!.toUpperCase() + level.slice(1);
		const line = `${time} [ ${process.pid} ] {} <${kind}> ${decodeUtf8(source)}: ${decodeUtf8(maskText(message))}\n`;
		for (const [place, least] of this.#places) if (isShown(level, least)) this.#writers[place]?.(line);
	};
}
