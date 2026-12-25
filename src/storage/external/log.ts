import { type Column, ColumnConst, ColumnFixedString, ColumnVector, StringBuilder } from "../../columns/index.ts";
import type { Header, NameAndType } from "../../common/block.ts";
import { bytesToString } from "../../common/bstr.ts";
import type { ByteReader, ByteWriter } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import { Regex, RegexError } from "../../common/regex/index.ts";
import { sleep } from "../../connectors/timing.ts";
import { libraryError } from "../../formats/arrow/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { columnsOf } from "../../interpreter/table-reading.ts";
import { Chunk } from "../../processors/chunk.ts";
import type { Next } from "../../processors/operator.ts";
import type { PlanStep } from "../../processors/plan.ts";
import { StreamingSource } from "../../processors/streaming-source.ts";
import { types } from "../../types/index.ts";
import type { Files, OpenFile } from "../files.ts";
import { readFromStorage } from "../rows-table.ts";
import { type ReadRequest, streamsOf } from "../table.ts";
import type { ExternalSettings } from "./settings.ts";
import { ExternalStream, type ExternalStreamArguments, registerExternalStreamType } from "./stream.ts";

/** Reads log files, and goes on with what is written to them. An expression says where a new entry starts. */

interface LogFile {
	readonly path: string;
	readonly folder: string;
	readonly name: string;
	readonly modified: number;
}

const readSize = 8 << 20;
/** An entry that has no end yet is given if it gets longer than this. */
const longestEntry = 512 << 10;
const pause = 200;
/** How long nothing may be written until new files are looked for. */
const checkInterval = 30_000;

/** Finds the entries in some bytes, and how many bytes belong to them. What comes after them waits for more. */
function splitEntries(bytes: Uint8Array, delimiter: Regex): { readonly entries: Int32Array; readonly consumed: number } {
	const entries: number[] = [];
	const slots = new Int32Array(4);
	const { length } = bytes;
	let start = 0;
	let last = 0;
	while (delimiter.find(bytes, start, length, start, slots)) {
		const [, end, group] = slots as unknown as [number, number, number];
		if (group > 0) entries.push(last, group);
		last = Math.max(group, 0);
		if (end === start) break;
		start = end;
	}
	let consumed = entries.length > 0 ? last : 0;
	if (length - consumed >= longestEntry) {
		entries.push(consumed, length);
		consumed = length;
	}
	return { entries: Int32Array.from(entries), consumed };
}

interface LogSourceOptions {
	readonly header: Header;
	readonly files: Files;
	readonly find: () => LogFile[];
	readonly delimiter: Regex;
	/** Bytes at the start of a file that tell it from others. */
	readonly hashSize: number;
	readonly isEndless: boolean;
	readonly share: number;
}

class LogStreamSource extends StreamingSource {
	readonly name = "LogStream";
	readonly #files: Files;
	readonly #find: () => LogFile[];
	readonly #delimiter: Regex;
	readonly #hashSize: number;
	readonly #isEndless: boolean;
	/** Proton reads so many files with one source each, and that forgets the name of a file with its last entry if it goes on with another. */
	readonly #share: number;
	#done = 0;
	#waiting: LogFile[];
	#open: OpenFile | undefined;
	/** The size of the file when it was opened; for queries that end. */
	#size = 0;
	#offset = 0;
	#rest = new Uint8Array(0);
	readonly #seen = new Set<string>();
	#lastCheck = Date.now();
	#isClosed = false;

	constructor({ header, files, find, delimiter, hashSize, isEndless, share }: LogSourceOptions) {
		super(header);
		this.#files = files;
		this.#find = find;
		this.#delimiter = delimiter;
		this.#hashSize = hashSize;
		this.#isEndless = isEndless;
		this.#share = share;
		this.#waiting = find();
	}

	protected override read(): Next {
		const [file] = this.#waiting;
		if (!file) return this.#isEndless ? this.#wait() : undefined;
		if (!this.#open) {
			this.#open = this.#files.open(file.path, "read");
			this.#offset = 0;
			this.#size = this.#open.size();
			return this.#begin(this.#open);
		}
		const most = this.#isEndless ? readSize : Math.min(readSize, this.#size - this.#offset);
		const bytes = this.#open.read(this.#offset, most);
		if (bytes.length > 0) return this.#take(bytes);
		if (this.#waiting.length > 1) {
			const name = ++this.#done % this.#share === 0 ? this.#waiting[0] : undefined;
			this.#next();
			return this.#flush(name) ?? this.silence();
		}
		return this.#isEndless ? this.#wait() : this.#flush(this.#waiting[0]);
	}

	#next(): void {
		this.#open?.close();
		this.#open = undefined;
		this.#waiting = this.#waiting.slice(1);
	}

	/** Leaves a file out that was read under another name. */
	async #begin(file: OpenFile): Promise<Chunk> {
		const start = await this.#start(file);
		if (this.#seen.has(start)) this.#next();
		this.#seen.add(start);
		return this.silence();
	}

	/** The first bytes of a file tell it from others. */
	async #start(file: OpenFile): Promise<string> {
		while (this.#isEndless && !this.#isClosed && file.size() < this.#hashSize) await sleep(pause);
		return bytesToString(file.read(0, this.#hashSize));
	}

	async #wait(): Promise<Chunk> {
		if (Date.now() - this.#lastCheck > checkInterval) {
			this.#lastCheck = Date.now();
			const found: LogFile[] = [];
			for (const file of this.#find()) {
				const open = this.#files.open(file.path, "read");
				if (!this.#seen.has(await this.#start(open))) found.push(file);
				open.close();
			}
			if (found.length > 0) {
				this.#open?.close();
				this.#open = undefined;
				this.#waiting = found;
				return this.silence();
			}
		}
		await sleep(pause);
		return this.silence();
	}

	#take(bytes: Uint8Array): Chunk {
		this.#offset += bytes.length;
		this.#lastCheck = Date.now();
		const rest = this.#rest;
		let all = bytes;
		if (rest.length > 0) {
			all = new Uint8Array(rest.length + bytes.length);
			all.set(rest);
			all.set(bytes, rest.length);
		}
		const { entries, consumed } = splitEntries(all, this.#delimiter);
		this.#rest = all.slice(consumed);
		return entries.length > 0 ? this.#chunk(all, entries, this.#waiting[0]) : this.silence();
	}

	/** The last entry of a file. */
	#flush(file: LogFile | undefined): Chunk | undefined {
		const rest = this.#rest;
		if (rest.length === 0) return undefined;
		this.#rest = new Uint8Array(0);
		return this.#chunk(rest, Int32Array.of(0, rest.length), file);
	}

	#chunk(bytes: Uint8Array, entries: Int32Array, file: LogFile | undefined): Chunk {
		const rows = entries.length / 2;
		const endOf = (row: number): number => entries[2 * row + 1]! - (bytes[entries[2 * row + 1]! - 1] === 10 ? 1 : 0);
		const columns = this.header.map(({ name, type }): Column => {
			if (name === "_filename") return new ColumnConst(type.columnOf([file?.name ?? ""]), rows);
			if (name === "_filepath") return new ColumnConst(type.columnOf([file?.folder ?? ""]), rows);
			const empty = type.defaults(0);
			if (empty instanceof ColumnFixedString || empty instanceof ColumnVector) {
				// Anything but a string gets the first bytes of the entry.
				const column = type.defaults(rows).full() as ColumnFixedString | ColumnVector;
				const { buffer, byteOffset, byteLength } = column instanceof ColumnVector ? column.data : column.chars;
				const width = byteLength / rows;
				const into = new Uint8Array(buffer, byteOffset, byteLength);
				for (let row = 0; row < rows; row++) {
					const [start, end] = [entries[2 * row]!, endOf(row)];
					if (column instanceof ColumnFixedString && end - start > width) {
						throw new DbError("TOO_LARGE_STRING_SIZE", "Too large string for FixedString column");
					}
					into.set(bytes.subarray(start, Math.min(end, start + width)), row * width);
				}
				return column;
			}
			const texts = new StringBuilder(rows);
			for (let row = 0; row < rows; row++) texts.appendBytes(bytes, entries[2 * row]!, endOf(row));
			return texts.finish();
		});
		return new Chunk(columns, rows);
	}

	override close(): void {
		this.#isClosed = true;
		this.#open?.close();
		this.#open = undefined;
		super.close();
	}

	protected override save(_output: ByteWriter): void {}

	protected override load(_input: ByteReader): void {}
}

function regexOf(text: string, describe: (error: string) => string): Regex {
	try {
		return new Regex(text);
	} catch (error) {
		if (!(error instanceof RegexError)) throw error;
		throw new DbError("INVALID_SETTING_VALUE", describe(error.message));
	}
}

class LogStream extends ExternalStream {
	readonly kind = "FileLogExternalStream";
	readonly #context: QueryContext;

	constructor(given: ExternalStreamArguments) {
		super(given);
		this.#context = given.context;
	}

	override get virtuals(): readonly NameAndType[] {
		return [
			{ name: "_filename", type: types.string },
			{ name: "_filepath", type: types.string },
		];
	}

	override get preferredColumn(): string {
		return "_filename";
	}

	override checkSettings(settings: ExternalSettings): void {
		for (const name of ["log_files", "log_dir", "timestamp_regex", "row_delimiter"]) {
			if (settings.string(name) !== "") continue;
			throw new DbError("INVALID_SETTING_VALUE", `Empty \`${name}\` setting for ${this.type} external stream`);
		}
	}

	get #delimiter(): Regex {
		const { settings, type } = this;
		return regexOf(
			settings.string("row_delimiter"),
			(error) => `Invalid regex \`row_delimiter\` setting for ${type} external stream, error=${error}`,
		);
	}

	get #names(): readonly Regex[] {
		return this.settings
			.string("log_files")
			.split(",")
			.filter((text) => text !== "")
			.map((text) => regexOf(text, (error) => `regex \`log_files\` is invalid for ${this.type} external stream, error=${error}`));
	}

	override validate(): void {
		const { settings, type } = this;
		this.checkSettings(settings);
		const time = settings.string("timestamp_regex");
		regexOf(time, (error) => `Invalid \`timestamp_regex\` setting for ${type} external stream, error=${error}`);
		const { groups } = this.#delimiter;
		if (groups !== 1) {
			const text = `requires only 1 capturing group for ${type} external stream, got capture groups=${groups}`;
			throw new DbError("INVALID_SETTING_VALUE", `regex \`row_delimiter\` ${text}`);
		}
		void this.#names;
	}

	/** The files whose names fit, the oldest first. */
	#find(files: Files, folder: string): LogFile[] {
		if (!files.isFolder(folder)) {
			// The logs of the server itself may be somewhere else.
			if (this.id.database === "system") return [];
			const text = `filesystem error: in directory_iterator::directory_iterator(...): No such file or directory ["${folder}"]`;
			throw libraryError("std::__1::__fs::filesystem::filesystem_error", `${text}\nCannot print extra info for Poco::Exception`);
		}
		const names = this.#names;
		const plain = folder.replace(/\/+$/, "");
		const found = files.list(folder).flatMap((name): LogFile[] => {
			const bytes = new TextEncoder().encode(name);
			const path = `${plain}/${name}`;
			if (files.isFolder(path) || !names.some((regex) => regex.testAll(bytes, 0, bytes.length))) return [];
			return [{ path, folder: plain, name, modified: files.modified(path) }];
		});
		return found.sort((a, b) => a.modified - b.modified || (a.path < b.path ? -1 : 1));
	}

	override read(request: ReadRequest): PlanStep {
		const { host, files: own } = this.#context.engine;
		const files = host?.files ?? own;
		const folder = this.settings.string("log_dir");
		const path = host?.fullPath(folder) ?? folder;
		const header = columnsOf(this, request.columns.length > 0 ? request.columns : [this.preferredColumn]);
		const isEndless = request.streaming !== undefined;
		const count = this.#find(files, path).length;
		const isShared = !isEndless && count > 1 && streamsOf(request) > 1;
		const share = isShared ? Math.ceil(count / streamsOf(request)) : count;
		const hashSize = Math.min(Math.max(128, this.settings.number("hash_bytes")), 2048);
		const options = { header, files, find: () => this.#find(files, path), delimiter: this.#delimiter, hashSize, isEndless, share };
		return readFromStorage(this.kind, header, () => new LogStreamSource(options), {
			processor: "LogStream",
			streams: isShared ? Math.ceil(count / share) : 1,
			streaming: isEndless,
		});
	}
}

registerExternalStreamType("log", {
	isKnown: ({ settings, internal }) => internal || settings.bool("_tp_enable_log_stream_expr"),
	create: (given) => new LogStream(given),
});
