import type { Background } from "../../interpreter/context.ts";
import type { Files } from "../files.ts";
import { defaultLogOptions, type LogOptions, StreamLog } from "./log.ts";

/** Proton does not check the end of logs if there is this file. */
const CLEAN_MARK = ".nlog_cleanshutdown";
const REMOVED = ".delete";
const firstCleanup = 30_000;
const cleanupInterval = 300_000;
const syncInterval = 10_000;

/** Parts of the folder name of a log: `<uuid of the stream>.<shard>` */
const logName = /^([0-9a-f-]{36})\.\d+$/;

export interface LogStoreOptions {
	readonly files: Files;
	readonly background: Background;
	readonly log: (level: "error" | "warning" | "information", message: string) => void;
	/** Folder of all logs. */
	readonly folder?: string;
	readonly defaults?: Partial<LogOptions> | undefined;
}

/** The logs of all streams: `<folder>/<database>/<uuid of the stream>.<shard>/` */
export class LogStore {
	readonly #options: LogStoreOptions;
	readonly #folder: string;
	/** Folders of logs, by name. A log stays where it is when its stream moves to another database. */
	readonly #found = new Map<string, string>();
	readonly #open = new Map<string, StreamLog>();
	/** Numbers up to which the entries of a log are in the parts of its stream. */
	readonly #applied = new Map<string, () => number>();
	#cancelCleanup: (() => void) | undefined;
	#cancelSync: (() => void) | undefined;

	constructor(options: LogStoreOptions) {
		this.#options = options;
		this.#folder = options.folder ?? "nativelog";
		const { files } = options;
		files.remove(`${this.#folder}/${CLEAN_MARK}`);
		for (const database of files.list(this.#folder)) {
			const folder = `${this.#folder}/${database}`;
			if (!files.isFolder(folder)) continue;
			for (const name of files.list(folder)) {
				const path = `${folder}/${name}`;
				if (name.endsWith(REMOVED)) files.remove(path);
				else if (logName.test(name) && files.isFolder(path)) this.#found.set(name, path);
			}
		}
	}

	get defaults(): LogOptions {
		return { ...defaultLogOptions, ...this.#options.defaults };
	}

	/** Opens the log of a shard, which is made if it is not there. Entries up to `applied` may be removed when they are old. */
	open(database: string, uuid: string, shard: number, options: Partial<LogOptions>, applied: () => number): StreamLog {
		const name = `${uuid}.${shard}`;
		const folder = this.#found.get(name) ?? `${this.#folder}/${database}/${name}`;
		const warn = (message: string): void => this.#options.log("error", message);
		const log = new StreamLog(this.#options.files, folder, { ...this.defaults, ...options }, warn);
		this.#found.set(name, folder);
		this.#open.set(name, log);
		this.#applied.set(name, applied);
		return log;
	}

	/** Closes the log of a shard, so that it can be opened again. */
	close(uuid: string, shard: number): void {
		const name = `${uuid}.${shard}`;
		if (!this.#open.has(name)) return;
		this.#open.get(name)!.close();
		this.#open.delete(name);
		this.#applied.delete(name);
	}

	/** Removes the log of a shard. */
	remove(uuid: string, shard: number): void {
		const name = `${uuid}.${shard}`;
		const path = this.#found.get(name);
		this.close(uuid, shard);
		this.#found.delete(name);
		if (path !== undefined) this.#removeFolder(path);
	}

	#removeFolder(path: string): void {
		const { files } = this.#options;
		if (!files.exists(path)) return;
		// The first step cannot stop halfway, so that half a log is never taken for a whole one.
		files.rename(path, path + REMOVED);
		files.remove(path + REMOVED);
	}

	/**
	 * Begins to look after old files. Logs of streams that are not in `known` are left over from a crash and go away. Without it nobody
	 * knows, and all stay.
	 */
	start(known: ReadonlySet<string> | undefined): void {
		for (const [name, path] of known ? this.#found : []) {
			if (this.#open.has(name) || known!.has(logName.exec(name)![1]!)) continue;
			this.#options.log("information", `Cleaning up left over log ${path}`);
			this.#found.delete(name);
			this.#removeFolder(path);
		}
		this.#schedule(firstCleanup);
		this.#scheduleSync();
	}

	/** Entries do not wait forever until the disk keeps them, even if no others follow. */
	#scheduleSync(): void {
		this.#cancelSync = this.#options.background.schedule(
			() => {
				for (const log of this.#open.values()) log.syncOld();
				this.#scheduleSync();
			},
			syncInterval,
			"LogStore",
		);
	}

	#schedule(milliseconds: number): void {
		this.#cancelCleanup = this.#options.background.schedule(
			() => {
				this.cleanUp();
				this.#schedule(cleanupInterval);
			},
			milliseconds,
			"LogStore",
		);
	}

	/** Removes files that are too old or too many. Returns how many. */
	cleanUp(): number {
		let removed = 0;
		for (const [name, log] of this.#open) {
			try {
				removed += log.removeOldSegments(this.#applied.get(name)!());
			} catch (error) {
				this.#options.log("error", `Cannot remove old files of ${log.folder}: ${error}`);
			}
		}
		if (removed > 0) this.#options.log("information", `Removed ${removed} old log files`);
		return removed;
	}

	/** Closes all logs. */
	stop(): void {
		this.#cancelCleanup?.();
		this.#cancelSync?.();
		for (const log of this.#open.values()) log.close();
		this.#open.clear();
	}
}
