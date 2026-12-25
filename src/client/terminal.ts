import { closeSync, openSync, writeSync } from "node:fs";
import { isatty, WriteStream } from "node:tty";
import type { Block } from "../common/block.ts";
import { decodeUtf8 } from "../common/bstr.ts";
import { formatReadableDecimalSize, formatReadableQuantity } from "../common/readable.ts";
import type { QueryProgress } from "./link.ts";

/** What a client writes besides results: the progress of a query, logs and events. */

const CLEAR_LINE = "\x1b[K";
const indicators = ["1;30m→", "1;31m↘", "1;32m↓", "1;33m↙", "1;34m←", "1;35m↖", "1;36m↑", "1m↗"].map((one) => `\x1b[${one}\x1b[0m`);
const eighths = " ▏▎▍▌▋▊▉█";

/** `default` is for terminals in interactive mode only. */
export type ProgressMode = "default" | "off" | "tty" | "err";

export function progressMode(text: string): ProgressMode {
	const mode = text.toLowerCase();
	if (/^(tty|on|1|true|yes)$/.test(mode)) return "tty";
	if (/^(off|0|false|no)$/.test(mode)) return "off";
	return mode === "err" ? "err" : "default";
}

function openTerminal(): number | undefined {
	try {
		return openSync("/dev/tty", "w");
	} catch {
		return undefined;
	}
}

/** The line that says how far a query is. */
export class ProgressLine {
	readonly #output: number | undefined;
	#start = performance.now();
	#sum: QueryProgress = { readRows: 0, readBytes: 0, totalRowsToRead: 0, writtenRows: 0, writtenBytes: 0 };
	#isShown = false;
	#showsBar = false;
	#step = 0;

	constructor(mode: ProgressMode, isInteractive: boolean) {
		if (mode === "off" || (mode === "default" && !isInteractive)) return;
		const terminal = isInteractive || mode === "tty" ? openTerminal() : undefined;
		this.#output = terminal ?? (isatty(2) || mode === "err" ? 2 : undefined);
	}

	get isOn(): boolean {
		return this.#output !== undefined;
	}

	/** Seconds since the query began. */
	get elapsed(): number {
		return (performance.now() - this.#start) / 1000;
	}

	get progress(): QueryProgress {
		return this.#sum;
	}

	reset(): void {
		this.#start = performance.now();
		this.#sum = { readRows: 0, readBytes: 0, totalRowsToRead: 0, writtenRows: 0, writtenBytes: 0 };
		this.#showsBar = false;
	}

	add(more: QueryProgress): void {
		const { readRows, readBytes, totalRowsToRead, writtenRows, writtenBytes } = this.#sum;
		this.#sum = {
			readRows: readRows + more.readRows,
			readBytes: readBytes + more.readBytes,
			totalRowsToRead: totalRowsToRead + more.totalRowsToRead,
			writtenRows: writtenRows + more.writtenRows,
			writtenBytes: writtenBytes + more.writtenBytes,
		};
		if (more.readRows > 0) this.show();
	}

	get #width(): number {
		return isatty(2) ? new WriteStream(2).columns : isatty(0) ? (process.stdout.columns ?? 0) : 0;
	}

	#speed(): string {
		const { readRows, readBytes } = this.#sum;
		const { elapsed } = this;
		return `${formatReadableQuantity(readRows)} rows, ${formatReadableDecimalSize(readBytes)} (${formatReadableQuantity(
			readRows / elapsed,
		)} rows/s., ${formatReadableDecimalSize(readBytes / elapsed)}/s.)`;
	}

	show(): void {
		if (this.#output === undefined) return;
		const width = this.#width;
		const { readRows, totalRowsToRead } = this.#sum;
		const text = ` Progress: ${this.#speed()} `;
		// The line may be used already; this goes to the next one then.
		let line = this.#isShown ? "\r" : `${" ".repeat(width)}\r`;
		line += indicators[this.#step++ % indicators.length]! + text;
		if (totalRowsToRead > 0) {
			const most = Math.max(readRows, totalRowsToRead);
			if (this.elapsed > 0.5) {
				if (readRows * 2 < most) this.#showsBar = true;
				const room = width - text.length - 1 - 4;
				if (this.#showsBar && room > 0) line += `\x1b[0;32m${bar(readRows / most, room)}\x1b[0m`;
			}
			line += ` ${Math.floor((99 * readRows) / most)}%`;
		}
		writeSync(this.#output, line + CLEAR_LINE);
		this.#isShown = true;
	}

	clear(): void {
		if (this.#output === undefined || !this.#isShown) return;
		writeSync(this.#output, `\r${CLEAR_LINE}`);
		this.#isShown = false;
	}

	/** What is told behind the result, for queries that are worth it. */
	summary(): string {
		return this.#sum.readRows < 1000 ? "" : `Processed ${this.#speed()}`;
	}

	close(): void {
		this.clear();
		if (this.#output !== undefined && this.#output !== 2) closeSync(this.#output);
	}
}

function bar(share: number, width: number): string {
	const filled = Math.floor(share * width * 8);
	const text = "█".repeat(Math.floor(filled / 8)) + (filled % 8 > 0 ? eighths[filled % 8]! : "");
	return text.padEnd(width);
}

const priorities = ["", "Fatal", "Critical", "Error", "Warning", "Notice", "Information", "Debug", "Trace", "Test"];

function rowsOf(block: Block): (name: string, row: number) => string {
	const columns = new Map(block.columns.map(({ name, column }) => [name, column]));
	return (name, row) => String(columns.get(name)?.get(row) ?? "");
}

function timeText(seconds: number): string {
	const time = new Date(seconds * 1000);
	const two = (value: number): string => String(value).padStart(2, "0");
	const day = `${time.getFullYear()}.${two(time.getMonth() + 1)}.${two(time.getDate())}`;
	return `${day} ${two(time.getHours())}:${two(time.getMinutes())}:${two(time.getSeconds())}`;
}

const hostText = (host: string): string => (host === "" ? "" : `[${host}] `);

/** Lines of the log of the server. */
export function logText(block: Block): string {
	const cell = rowsOf(block);
	let text = "";
	for (let row = 0; row < block.rows; row++) {
		const id = cell("query_id", row);
		const micros = cell("event_time_microseconds", row).padStart(6, "0");
		text += `${hostText(cell("host_name", row))}${timeText(Number(cell("event_time", row)))}.${micros} [ ${cell("thread_id", row)} ]`;
		text += `${id === "" ? "" : ` {${id}}`} <${priorities[Number(cell("priority", row))] ?? ""}> ${cell("source", row)}: ${cell("text", row)}\n`;
	}
	return decodeUtf8(text);
}

const isGauge = (type: string): boolean => type === "2" || type === "gauge";

/** Events that a query has counted, one per line. */
export class EventsPrinter {
	readonly #delay: number;
	#last = performance.now();
	/** Sums that wait to be printed. */
	#waiting = new Map<string, { host: string; time: number; name: string; value: number; type: string }>();

	/** `delay` in milliseconds; -1 prints everything at the end. */
	constructor(delay: number) {
		this.#delay = delay < 0 ? Number.POSITIVE_INFINITY : delay;
	}

	reset(): void {
		this.#last = performance.now();
	}

	add(block: Block): string {
		const cell = rowsOf(block);
		for (let row = 0; row < block.rows; row++) {
			if (cell("thread_id", row) !== "0") continue;
			const [host, name, type] = [cell("host_name", row), cell("name", row), cell("type", row)];
			const known = this.#waiting.get(`${host}\0${name}`);
			const value = Number(cell("value", row)) + (known && !isGauge(type) ? known.value : 0);
			this.#waiting.set(`${host}\0${name}`, { host, time: Number(cell("current_time", row)), name, value, type });
		}
		if (performance.now() - this.#last < this.#delay) return "";
		this.reset();
		return this.rest();
	}

	/** What was not printed yet. */
	rest(): string {
		const lines = Array.from(
			this.#waiting.values(),
			({ host, time, name, value, type }) =>
				`${hostText(host)}${timeText(time)} [ 0 ] ${name}: ${value} (${isGauge(type) ? "gauge" : "increment"})\n`,
		);
		this.#waiting.clear();
		return decodeUtf8(lines.join(""));
	}
}
