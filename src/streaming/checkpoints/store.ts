import { bytesToString, stringToBytes } from "../../common/bstr.ts";
import { ByteReader, ByteWriter } from "../../common/bytes.ts";
import { BlockCompressor, BlockDecompressor, transformAll } from "../../common/compression/index.ts";
import { DbError } from "../../common/errors.ts";
import type { CheckpointStates } from "../../processors/checkpoint.ts";
import { isTurnOver, nextTurn } from "../../processors/turns.ts";
import type { Files } from "../../storage/files.ts";

/**
 * Where the states of queries are kept: a folder for each query, with its text, and in it a folder for each round of saving, named by
 * the number of the round. A round counts once the file `committed` is there.
 */

const FORMAT = 1;
const committed = "committed";
/** So many bytes are compressed without a break. */
const STEP = 1 << 20;
const nothing = new Uint8Array(0);

export interface Round {
	readonly epoch: number;
	/** Path of its folder. */
	readonly path: string;
}

/** The states of one round while they are written down. */
export class RoundWriter {
	readonly epoch: number;
	readonly #files: Files;
	readonly #path: string;
	/** Bytes of all states, compressed. */
	size = 0;
	/** Ends when all states that were taken are in their files. */
	#writing: Promise<void> = Promise.resolve();
	#isAbandoned = false;

	constructor(files: Files, path: string, epoch: number) {
		this.#files = files;
		this.#path = path;
		this.epoch = epoch;
	}

	/** Takes a state at once and writes it down later, see {@link written}. */
	save(node: number, version: number, write: (output: ByteWriter) => void): void {
		const state = new ByteWriter();
		write(state);
		this.#plan(node, version, state.view());
	}

	/** Takes a state bit by bit. */
	async saveInSteps(node: number, version: number, write: (output: ByteWriter) => Generator<void>): Promise<void> {
		const state = new ByteWriter();
		for (const _ of write(state)) if (isTurnOver()) await nextTurn();
		this.#plan(node, version, state.view());
	}

	#plan(node: number, version: number, state: Uint8Array): void {
		this.#writing = this.#writing.then(() => this.#write(node, version, state));
		// Whoever waits for the states gets the error.
		this.#writing.catch(() => {});
	}

	async #write(node: number, version: number, state: Uint8Array): Promise<void> {
		if (this.#isAbandoned) return;
		const file = this.#files.open(`${this.#path}/${node}.ckpt`, "write");
		try {
			file.truncate(0);
			const head = new ByteWriter();
			head.u8(FORMAT);
			head.varUInt(version);
			file.append(head.view());
			const compressor = new BlockCompressor();
			for (let start = 0; start < state.length; start += STEP) {
				file.append(compressor.push(state.subarray(start, start + STEP)));
				if (isTurnOver()) await nextTurn();
				if (this.#isAbandoned) return;
			}
			file.append(compressor.finish());
			this.size += file.size();
			if (file.syncLater) await file.syncLater();
			else file.sync();
		} finally {
			file.close();
		}
	}

	/** Waits until the disk has all states. */
	written(): Promise<void> {
		return this.#writing;
	}

	/** From now on the round counts. */
	commit(): void {
		this.#files.write(`${this.#path}/${committed}`, nothing, { sync: true });
	}

	abandon(): void {
		this.#isAbandoned = true;
		this.#files.remove(this.#path);
	}
}

/** The folder of one query. */
export class QueryFolder {
	readonly id: string;
	readonly #files: Files;
	readonly #path: string;

	constructor(files: Files, path: string, id: string) {
		this.#files = files;
		this.#path = path;
		this.id = id;
	}

	#text(name: string): string | undefined {
		const path = `${this.#path}/${name}.ckpt`;
		return this.#files.exists(path) ? bytesToString(this.#files.read(path)) : undefined;
	}

	get query(): string | undefined {
		return this.#text("query");
	}

	get settings(): string | undefined {
		return this.#text("settings");
	}

	/** Names of the operators that have a state, by their number. */
	get operators(): readonly string[] | undefined {
		return this.#text("dag")
			?.split("\n")
			.filter((name) => name !== "");
	}

	/** Begins anew. */
	create({ query, settings, operators }: { query: string; settings: string; operators: readonly string[] }): void {
		this.remove();
		const write = (name: string, text: string): void => {
			this.#files.write(`${this.#path}/${name}.ckpt`, stringToBytes(text), { sync: true });
		};
		write("dag", operators.map((name) => `${name}\n`).join(""));
		write("query", query);
		write("settings", settings);
	}

	/** For a query that was changed, but has the same states. */
	setQuery(query: string): void {
		if (this.query !== query) this.#files.write(`${this.#path}/query.ckpt`, stringToBytes(query), { sync: true });
	}

	/** Whether a run of the query has given all its rows. */
	get isComplete(): boolean {
		return this.#text("complete") !== undefined;
	}

	markComplete(): void {
		this.#files.write(`${this.#path}/complete.ckpt`, nothing, { sync: true });
	}

	#rounds(): { round: Round; isCommitted: boolean }[] {
		return this.#files.list(this.#path).flatMap((name) => {
			if (!/^\d+$/.test(name)) return [];
			const path = `${this.#path}/${name}`;
			return [{ round: { epoch: Number(name), path }, isCommitted: this.#files.exists(`${path}/${committed}`) }];
		});
	}

	/** The last round that counts. */
	get last(): Round | undefined {
		let last: Round | undefined;
		for (const { round, isCommitted } of this.#rounds()) if (isCommitted && round.epoch > (last?.epoch ?? 0)) last = round;
		return last;
	}

	begin(epoch: number): RoundWriter {
		return new RoundWriter(this.#files, `${this.#path}/${epoch}`, epoch);
	}

	/** Removes all rounds but this one. */
	keepOnly(epoch: number | undefined): void {
		for (const { round, isCommitted } of this.#rounds()) if (round.epoch !== epoch || !isCommitted) this.#files.remove(round.path);
	}

	/** The states of a round. With `offsetsOnly` operators may have none. */
	load({ epoch, path }: Round, offsetsOnly = false): CheckpointStates {
		return {
			epoch,
			load: (node, read) => {
				const file = `${path}/${node}.ckpt`;
				if (!this.#files.exists(file)) {
					if (offsetsOnly) return false;
					throw new DbError("CHECKPOINT_DOESNT_EXIST", `Cannot load checkpoint for query_id=${this.id}, key=${node}.ckpt, epoch=${epoch}`);
				}
				const input = new ByteReader(this.#files.read(file));
				const format = input.u8();
				if (format !== FORMAT) {
					throw new DbError("RECOVER_CHECKPOINT_FAILED", `Unknown format ${format} of the checkpoint file ${file}`);
				}
				const version = input.varUInt();
				read(new ByteReader(transformAll(new BlockDecompressor(), input.take(input.remaining))), version);
				return true;
			},
		};
	}

	get exists(): boolean {
		return this.#files.exists(this.#path);
	}

	/** When a round was saved for the last time. Milliseconds since 1970. */
	get used(): number {
		const { last } = this;
		const path = last ? `${last.path}/${committed}` : `${this.#path}/query.ckpt`;
		return this.#files.exists(path) ? this.#files.modified(path) : 0;
	}

	/** Bytes of all files. */
	get size(): number {
		const sizeOf = (path: string): number => {
			if (!this.#files.isFolder(path)) return this.#files.size(path);
			return this.#files.list(path).reduce((sum, name) => sum + sizeOf(`${path}/${name}`), 0);
		};
		return this.exists ? sizeOf(this.#path) : 0;
	}

	remove(): void {
		this.#files.remove(this.#path);
	}
}

/** Ids of queries come from clients, and must not lead out of the folder. */
const folderName = (id: string): string =>
	encodeURIComponent(id)
		.replaceAll("*", "%2A")
		.replace(/^\.+$/, (dots) => dots.replaceAll(".", "%2E"));

/** The states of all queries. */
export class CheckpointStore {
	readonly #files: Files;
	readonly #root: string;

	constructor(files: Files, root = "checkpoint") {
		this.#files = files;
		this.#root = root;
	}

	folder(id: string): QueryFolder {
		return new QueryFolder(this.#files, `${this.#root}/${folderName(id)}`, id);
	}

	*folders(): Generator<QueryFolder, void> {
		for (const name of this.#files.list(this.#root)) {
			const path = `${this.#root}/${name}`;
			if (this.#files.isFolder(path)) yield new QueryFolder(this.#files, path, decodeURIComponent(name));
		}
	}
}
