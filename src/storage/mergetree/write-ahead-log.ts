import type { Block } from "../../common/block.ts";
import { bytesToString, stringToBytes } from "../../common/bstr.ts";
import { ByteReader, ByteWriter } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import { NativeReader, NativeWriter } from "../../formats/native.ts";
import type { Files, OpenFile } from "../files.ts";
import type { DataPart } from "./part.ts";
import type { PartName } from "./part-name.ts";
import type { StorageSettings } from "./settings.ts";

const VERSION = 1;
const ADD_PART = 0;
const DROP_PART = 1;

/** The file that is written now. Files that were finished have the numbers of their blocks in the name. */
export const LOG_FILE = "wal.bin";

export const isLogName = (file: string): boolean => file.startsWith("wal");

/** The numbers in the name of a finished file. */
export function blocksOfLog(file: string): { min: number; max: number } | undefined {
	const match = /^wal_(-?\d+)_(-?\d+)/.exec(file);
	return match ? { min: Number(match[1]), max: Number(match[2]) } : undefined;
}

/** A part as it is in the log. */
export interface LoggedPart {
	readonly name: string;
	readonly block: Block;
	readonly uuid?: string | undefined;
	readonly sequences?: Uint8Array | undefined;
}

export interface LogContent {
	readonly added: readonly LoggedPart[];
	/** Names of parts that are not needed any more. */
	readonly dropped: ReadonlySet<string>;
	/** Why the file could not be read to its end. */
	readonly error?: DbError | undefined;
}

/** What is said about an entry besides the name of the part. Proton knows only the uuid and leaves out the rest. */
interface EntryDetails {
	readonly part_uuid?: string | undefined;
	readonly sequences?: string | undefined;
}

function readDetails(input: ByteReader): EntryDetails {
	const version = input.u8();
	if (version > VERSION) {
		throw new DbError("UNKNOWN_FORMAT_VERSION", `WAL metadata version ${version} is not compatible with this proton version`);
	}
	const text = input.string();
	if (text === "") return {};
	try {
		return JSON.parse(text);
	} catch {
		throw new DbError("CORRUPTED_DATA", `Cannot parse metadata of an entry: ${text}`);
	}
}

/** Reads all entries of a file, or those before the first one that is broken. */
export function readLog(bytes: Uint8Array): LogContent {
	const input = new ByteReader(bytes);
	const blocks = new NativeReader();
	const added: LoggedPart[] = [];
	const dropped = new Set<string>();
	try {
		while (!input.atEnd) {
			const { part_uuid: uuid, sequences } = input.u8() > 0 ? readDetails(input) : {};
			const action = input.u8();
			const name = input.string();
			if (action === DROP_PART) dropped.add(name);
			else if (action === ADD_PART) {
				added.push({ name, block: blocks.read(input)!, uuid, sequences: sequences === undefined ? undefined : stringToBytes(sequences) });
			} else throw new DbError("CORRUPTED_DATA", `Unknown action type: ${action}`);
		}
	} catch (error) {
		if (error instanceof DbError) return { added, dropped, error };
		throw error;
	}
	return { added, dropped };
}

/** The rows of parts that are only in memory, so that they are there again after a restart. */
export class WriteAheadLog {
	readonly #files: Files;
	readonly #folder: string;
	readonly #settings: () => StorageSettings;
	#file: OpenFile;
	#written = 0;
	#synced = 0;
	#timer: ReturnType<typeof setTimeout> | undefined;
	/** Numbers of the blocks in the file. */
	#min = Number.POSITIVE_INFINITY;
	#max = -1;

	constructor(files: Files, folder: string, settings: () => StorageSettings) {
		this.#files = files;
		this.#folder = folder;
		this.#settings = settings;
		this.#file = files.open(`${folder}/${LOG_FILE}`, "write");
	}

	/** Tells of a part that was in the file before it was opened. */
	covers({ minBlock, maxBlock }: PartName): void {
		this.#min = Math.min(this.#min, minBlock);
		this.#max = Math.max(this.#max, maxBlock);
	}

	add({ name, content }: DataPart, block: Block): void {
		this.covers(name);
		const { uuid, sequences } = content;
		this.#write(ADD_PART, String(name), { part_uuid: uuid, sequences: sequences && bytesToString(sequences) }, block);
		if (this.#written > this.#settings().number("write_ahead_log_max_bytes")) this.rotate();
	}

	drop(name: string): void {
		this.#write(DROP_PART, name, {});
	}

	#write(action: number, name: string, details: EntryDetails, block?: Block): void {
		const output = new ByteWriter();
		output.u8(VERSION);
		output.u8(0);
		output.string(JSON.stringify(details));
		output.u8(action);
		output.string(name);
		if (block) new NativeWriter(output).write(block);
		this.#file.append(output.view());
		this.#written += output.length;
		this.#planSync();
	}

	#planSync(): void {
		const settings = this.#settings();
		const most = settings.number("write_ahead_log_bytes_to_fsync");
		const pause = settings.number("write_ahead_log_interval_ms_to_fsync");
		if (settings.bool("in_memory_parts_insert_sync") || (most > 0 && this.#written - this.#synced > most)) this.#sync();
		else if (pause > 0) this.#timer ??= setTimeout(() => this.#sync(), pause);
	}

	#sync(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		if (this.#synced === this.#written) return;
		this.#synced = this.#written;
		this.#file.sync();
	}

	/** Gives the file a name of its own, and goes on with an empty one. */
	rotate(): void {
		const path = `${this.#folder}/${LOG_FILE}`;
		this.close();
		this.#files.rename(path, `${this.#folder}/wal_${this.#min}_${this.#max}.bin`);
		this.#file = this.#files.open(path, "write");
		this.#written = 0;
		this.#synced = 0;
		this.#min = Number.POSITIVE_INFINITY;
		this.#max = -1;
	}

	close(): void {
		this.#sync();
		this.#file.close();
	}
}
