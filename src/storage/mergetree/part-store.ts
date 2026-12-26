import type { Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { formatReadableSize } from "../../common/readable.ts";
import { NotReady } from "../../functions/not-ready.ts";
import type { Engine, QueryContext } from "../../interpreter/context.ts";
import { backQuote } from "../../parser/index.ts";
import { backgroundContext } from "../background-context.ts";
import type { Disk } from "../disks/disk.ts";
import type { StoragePolicy } from "../disks/policy.ts";
import { type Files, MemoryFiles } from "../files.ts";
import { fullPath } from "../full-path.ts";
import { removeWhenUnread, settled } from "../remote-files.ts";
import type { TableId } from "../table.ts";
import { FileHasher } from "./checksums.ts";
import { partCodec } from "./codecs.ts";
import { DeduplicationLog } from "./dedup-log.ts";
import { flushPart, partOfLog, rowsOfPart } from "./memory-parts.ts";
import type { MergingRules } from "./merging-rules.ts";
import { BrokenPartSequences, type DataPart, loadPart } from "./part.ts";
import type { PartEvent } from "./part-log.ts";
import { PartName, parseDetachedName } from "./part-name.ts";
import { PartOutput } from "./part-output.ts";
import { moveRules, PartPlaces, type PlaceRequest } from "./part-places.ts";
import { PartSet } from "./part-set.ts";
import type { PartitionValues } from "./partition.ts";
import type { PartSchema } from "./schema.ts";
import { PartSparsity } from "./sparse.ts";
import { blocksOfLog, isLogName, LOG_FILE, readLog, WriteAheadLog } from "./write-ahead-log.ts";

export interface PartStoreOptions {
	/** Folder of the table, without a slash at the end. */
	readonly folder: string;
	/** The disks for the parts. */
	readonly policy: StoragePolicy;
	readonly schema: PartSchema;
	readonly rules: MergingRules;
	/** Parts are named after their first and last day in this column: the old syntax. */
	readonly dateColumn?: string | undefined;
	readonly engine: Engine;
	/** The table that the parts belong to. */
	readonly id: () => TableId;
	/** The table was there before. */
	readonly attach: boolean;
	/** Load the table even if many parts are broken. */
	readonly restore?: boolean | undefined;
	/** Whether the stream log can replace a part with damaged sequence metadata. */
	readonly canReplay?: ((part: DataPart) => boolean) | undefined;
}

export const DETACHED = "detached";
/** Parts with these reasons are removed after some time. */
const removableReasons = new Set(["broken", "unexpected", "noquorum", "ignored", "broken-on-start", "deleting", "clone"]);

/** A part found on disk, and those that it has replaced. */
interface PartFolder {
	readonly name: PartName;
	readonly folder: string;
	readonly disk: Disk;
}

/** A folder among the detached parts. */
export interface DetachedFolder {
	readonly disk: Disk;
	readonly name: string;
}

interface FoundPart extends PartFolder {
	readonly covered: FoundPart[];
}

/** Sorts the parts of a table into trees with the ones that cover others at the top. */
function arrangeParts(found: PartFolder[]): FoundPart[] {
	const top: FoundPart[] = [];
	found.sort((a, b) => b.name.level - a.name.level || b.name.mutation - a.name.mutation);
	for (const { name, folder, disk } of found) {
		let list = top;
		for (;;) {
			const over = list.find((other) => other.name.contains(name));
			if (!over) break;
			list = over.covered;
		}
		const crossing = list.find((other) => !other.name.isDisjoint(name));
		if (crossing) throw new DbError("LOGICAL_ERROR", `Part ${folder} intersects part ${crossing.folder}. It is a bug!`);
		list.push({ name, folder, disk, covered: [] });
	}
	return top;
}

/** Keep the stream unavailable across restarts until its data are repaired. */
export class UnrecoverablePart extends DbError {}

/** A partial set of old parts or a pre-mutation version is unsafe to serve. */
function hasReplacement(part: FoundPart): boolean {
	let next = part.name.minBlock;
	for (const { name } of [...part.covered].sort((a, b) => a.name.minBlock - b.name.minBlock)) {
		if (name.minBlock !== next || name.mutation !== part.name.mutation) return false;
		next = name.maxBlock + 1;
	}
	return next === part.name.maxBlock + 1;
}

/** Check local data before even count-only queries can see the part. Remote files are fetched lazily. */
function verifyLocalData(part: DataPart): void {
	if (part.files.prepare) return;
	for (const [name, { size, hash }] of part.content.checksums.entries()) {
		if (!name.endsWith(".bin")) continue;
		const path = `${part.path}/${name}`;
		const file = part.files.open(path, "read");
		try {
			const hasher = new FileHasher();
			while (hasher.size < size) {
				const chunk = file.read(hasher.size, Math.min(1024 * 1024, size - hasher.size));
				if (!chunk.length) throw new DbError("CANNOT_READ_ALL_DATA", `Short read of ${path}`);
				hasher.update(chunk);
			}
			if (!hasher.digest().every((byte, i) => byte === hash[i]))
				throw new DbError("CHECKSUM_DOESNT_MATCH", `Checksum mismatch for ${path}`);
		} finally {
			file.close();
		}
	}
}

/** The parts of a table on its disks: loads them, puts new ones in the place of old ones, and removes what nobody needs. */
export class PartStore {
	places: PartPlaces;
	/** Files of parts that are too small for the disk, with the paths that they would have there. */
	readonly memory: Files = new MemoryFiles();
	readonly folder: string;
	readonly engine: Engine;
	readonly rules: MergingRules;
	readonly dateColumn: string | undefined;
	readonly parts = new PartSet();
	readonly deduplication: DeduplicationLog;
	/** Folders of parts that are being written, or what their names begin with. */
	readonly temporary = new Set<string>();
	schema: PartSchema;
	readonly #id: () => TableId;
	/** Keeps the rows of parts that are only in memory. */
	#log: WriteAheadLog | undefined;
	#lastBlock = 0;
	/** Some part may have rows that were marked as deleted. */
	#hasDeletedRows = false;

	constructor(options: PartStoreOptions) {
		const { folder, policy, schema, rules, dateColumn, engine, id, attach, restore = false } = options;
		this.folder = folder;
		this.places = new PartPlaces(policy, folder, (message) => this.log("warning", message));
		this.schema = schema;
		this.rules = rules;
		this.dateColumn = dateColumn;
		this.engine = engine;
		this.#id = id;
		this.#prepareFolders(attach);
		if (policy.name !== "default" && !restore) this.#checkOtherDisks();
		this.#load(restore, options.canReplay);
		if (!attach && this.parts.active.length > 0) {
			throw new DbError(
				"INCORRECT_DATA",
				"Data directory for stream already containing data parts - probably it was unclean DROP stream or manual intervention. You must either clear directory by hand or use ATTACH STREAM instead of CREATE STREAM if you need to use that parts.",
			);
		}
		const window = schema.settings.number("non_replicated_deduplication_window");
		if (window !== 0 && dateColumn) {
			throw new DbError("BAD_ARGUMENTS", "Deduplication for the current engine in old syntax is not supported");
		}
		this.deduplication = new DeduplicationLog(this.files, folder, window, dateColumn !== undefined);
	}

	/** Has everything that belongs to the table and not to a part. */
	get files(): Files {
		return this.places.main.files;
	}

	get name(): string {
		const { database, name } = this.#id();
		return `${database}.${name}`;
	}

	/** Tells whoever keeps `system.part_log`. */
	record(event: Partial<PartEvent> & Pick<PartEvent, "type" | "name">): void {
		this.engine.partLog?.({ id: this.#id(), sources: [], milliseconds: 0, reason: "not_a_merge", ...event });
	}

	/** Records parts with new rows. `started` is a time of `performance.now()`. */
	recordNew(parts: readonly DataPart[], started: number, queryId?: string): void {
		const milliseconds = Math.floor(performance.now() - started);
		for (const part of parts) this.record({ type: "new", name: part.name, part, milliseconds, queryId });
	}

	log(level: Parameters<Engine["log"]>[0], message: string): void {
		this.engine.log(level, this.name, message);
	}

	backgroundContext(): QueryContext {
		return backgroundContext(this.engine);
	}

	#prepareFolders(attach: boolean): void {
		const { places, folder } = this;
		const file = `${folder}/format_version.txt`;
		const version = this.dateColumn ? 0 : 1;
		if (!attach && places.main.kind.readOnly) throw new DbError("NOT_IMPLEMENTED", "Only read-only operations are supported");
		let found: number | undefined;
		for (const disk of places.disks) {
			const { files } = disk;
			if (!disk.isFixed) files.makeFolder(`${folder}/${DETACHED}`);
			if (!files.exists(file)) continue;
			const text = new TextDecoder().decode(files.read(file));
			if (!/^\d+$/.test(text)) throw new DbError("CORRUPTED_DATA", `Bad version file: ${fullPath(files, file)}`);
			found ??= Number(text);
			if (found === Number(text)) continue;
			throw new DbError(
				"CORRUPTED_DATA",
				`Version file on ${fullPath(files, file)} contains version ${text} expected version is ${found}.`,
			);
		}
		if (found === undefined) {
			if (!places.main.isFixed) places.main.files.write(file, new TextEncoder().encode(String(version)));
			return;
		}
		if (attach && found === 0 && version === 1) {
			throw new DbError("METADATA_MISMATCH", "MergeTree data format version on disk doesn't support custom partitioning");
		}
	}

	get #withDays(): boolean {
		return this.dateColumn !== undefined;
	}

	/** Throws if a disk that is not one of the table's has parts of it. */
	#checkOtherDisks(): void {
		const { places, folder } = this;
		const own = new Set<Files>(places.disks.flatMap(({ files, inner }) => (inner ? [files, inner.files] : [files])));
		for (const { name, files, isCustom } of this.engine.disks.all) {
			if (own.has(files) || isCustom) continue;
			const part = files.list(folder).find((entry) => PartName.tryParse(entry, this.#withDays));
			if (part === undefined) continue;
			const [partName, path, disk] = [part, `${folder}/${part}`, name].map(backQuote);
			const names = places.disks.map((one) => one.name).join(", ");
			throw new DbError(
				"UNKNOWN_DISK",
				`Part ${partName} (${path}) was found on disk ${disk} which is not defined in the storage policy (defined disks: ${names})`,
			);
		}
	}

	#load(restore: boolean, canReplay: PartStoreOptions["canReplay"]): void {
		const { places, folder, schema, parts } = this;
		const { settings } = schema;
		const found: PartFolder[] = [];
		for (const disk of places.disks) {
			for (const entry of disk.files.list(folder)) {
				if (entry.startsWith("tmp") || entry === "format_version.txt" || entry === DETACHED) continue;
				const name = PartName.tryParse(entry, this.#withDays);
				if (!name) continue;
				found.push({ name, folder: entry, disk });
				this.#lastBlock = Math.max(this.#lastBlock, name.maxBlock, name.mutation);
			}
		}
		const broken: PartFolder[] = [];
		const outdated: FoundPart[] = [];
		const replayable = (error: unknown): boolean => {
			if (!canReplay || !(error instanceof BrokenPartSequences) || error.part.files.prepare) return false;
			try {
				verifyLocalData(error.part);
				return canReplay(error.part);
			} catch (cause) {
				this.log("error", `Cannot verify recovery of ${error.part.name}: ${cause}`);
				return false;
			}
		};
		const load = (part: FoundPart): void => {
			try {
				const loaded = loadPart(part.disk.files, `${folder}/${part.folder}`, part.name, schema);
				verifyLocalData(loaded);
				this.parts.add(loaded);
				outdated.push(...part.covered);
			} catch (error) {
				if (error instanceof NotReady) throw new DbError("CANNOT_READ_ALL_DATA", `Files of part ${part.folder} are missing on its disk`);
				if (!restore && !hasReplacement(part) && !replayable(error)) {
					throw new UnrecoverablePart(
						"CANNOT_READ_ALL_DATA",
						`Cannot recover part ${part.folder} of ${this.#id().name}. ${String(error)}`,
						{ cause: error },
					);
				}
				this.log("error", `Detaching broken part ${part.folder}: ${error}`);
				broken.push(part);
				for (const one of part.covered) load(one);
			}
		};
		for (const part of arrangeParts(found)) load(part);
		this.#checkBroken(
			broken,
			restore,
			settings.number("max_suspicious_broken_parts"),
			settings.number("max_suspicious_broken_parts_bytes"),
		);
		for (const part of places.isFixed ? [] : broken) this.detach(part.disk.files, `${folder}/${part.folder}`, "broken-on-start");
		for (const part of outdated) this.#loadOutdated(part);
		if (this.#keepsLog) this.#loadLogs();
		this.#hasDeletedRows = parts.active.some((part) => part.hasDeletedRows);
	}

	#loadOutdated({ name, folder, disk, covered }: FoundPart): void {
		for (const part of covered) this.#loadOutdated(part);
		const { files } = disk;
		const path = `${this.folder}/${folder}`;
		try {
			// A part that was being moved when the program ended is on both disks.
			const same = this.parts.find(String(name));
			if (!same) this.parts.addOutdated(loadPart(files, path, name, this.schema));
			else if (hasSameChecksums(same.files, same.path, files, path)) files.remove(path);
			else this.log("error", `Part ${name} already exists but with different checksums`);
		} catch {
			if (!disk.isFixed) files.remove(path);
		}
	}

	get #keepsLog(): boolean {
		return this.schema.settings.bool("in_memory_parts_enable_wal");
	}

	#openLog(): WriteAheadLog {
		this.#log ??= new WriteAheadLog(this.files, this.folder, () => this.schema.settings);
		return this.#log;
	}

	/** Makes the parts again that were only in memory. */
	#loadLogs(): void {
		const { files, folder, parts } = this;
		const context = this.backgroundContext();
		const found: DataPart[] = [];
		for (const file of files.list(folder).filter(isLogName)) {
			const path = `${folder}/${file}`;
			const { added, dropped, error } = readLog(files.read(path));
			const loaded = added
				.map((entry) => ({ ...entry, name: PartName.parse(entry.name, this.#withDays) }))
				.filter(({ name, block }) => block.rows > 0 && !parts.findCovering(name))
				.map((entry) => partOfLog(entry, this, context));
			if (error) this.log("warning", `WAL file '${path}' is broken. ${error.display()}`);
			const left = loaded.filter(({ name }) => !dropped.has(String(name)));
			if (left.length === 0) files.remove(path);
			else if (file === LOG_FILE) {
				const log = this.#openLog();
				for (const { name } of loaded) log.covers(name);
				if (error) log.rotate();
			}
			found.push(...left);
		}
		found.sort((a, b) => b.name.level - a.name.level || b.name.mutation - a.name.mutation);
		for (const part of found) {
			if (parts.findCovering(part.name)) continue;
			parts.add(part);
			this.reserveBlocks(Math.max(part.name.maxBlock, part.name.mutation));
		}
	}

	#checkBroken(broken: readonly PartFolder[], restore: boolean, mostParts: number, mostBytes: number): void {
		if (restore) return;
		const bytes = broken.reduce((sum, part) => sum + this.folderSize(part.disk.files, `${this.folder}/${part.folder}`), 0);
		if (broken.length > mostParts) {
			throw new DbError(
				"TOO_MANY_UNEXPECTED_DATA_PARTS",
				`Suspiciously many (${broken.length} parts, ${formatReadableSize(bytes)} in total) broken parts to remove while maximum allowed broken parts count is ${mostParts}. You can change the maximum value with merge tree setting 'max_suspicious_broken_parts' in <merge_tree> configuration section or in table settings in .sql file (don't forget to return setting back to default value)`,
			);
		}
		if (bytes > mostBytes) {
			throw new DbError(
				"TOO_MANY_UNEXPECTED_DATA_PARTS",
				`Suspiciously big size (${broken.length} parts, ${formatReadableSize(bytes)} in total) of all broken parts to remove while maximum allowed broken parts size is ${formatReadableSize(mostBytes)}. You can change the maximum value with merge tree setting 'max_suspicious_broken_parts_bytes' in <merge_tree> configuration section or in table settings in .sql file (don't forget to return setting back to default value)`,
			);
		}
	}

	folderSize(files: Files, path: string): number {
		return files.isFolder(path)
			? files.list(path).reduce((sum, name) => sum + this.folderSize(files, `${path}/${name}`), 0)
			: files.exists(path)
				? files.size(path)
				: 0;
	}

	/** Finds a disk with space for a part that is written at once. */
	reserve(request: PlaceRequest): Disk {
		const reservation = this.places.reserve({ rules: moveRules(this.schema.metadata), ...request });
		reservation.release();
		return reservation.disk;
	}

	/** Moves a folder to those that do not count. A number is added to the name if there is such a folder. */
	detach(files: Files, path: string, reason = ""): string {
		const base = `${reason ? `${reason}_` : ""}${path.slice(path.lastIndexOf("/") + 1)}`;
		const name = this.freeDetachedName(files, base);
		files.rename(path, `${this.folder}/${DETACHED}/${name}`);
		return name;
	}

	freeDetachedName(files: Files, base: string): string {
		let name = base;
		for (let i = 1; i < 10 && files.exists(`${this.folder}/${DETACHED}/${name}`); i++) name = `${base}_try${i}`;
		return name;
	}

	/** The folders of all detached parts, and whatever else is beside them. */
	detachedFolders(): DetachedFolder[] {
		return this.places.disks.flatMap((disk) => disk.files.list(`${this.folder}/${DETACHED}`).map((name) => ({ disk, name })));
	}

	/** The next number for a block or a mutation. */
	nextBlock(): number {
		return ++this.#lastBlock;
	}

	get lastBlock(): number {
		return this.#lastBlock;
	}

	/** Makes sure that numbers go on after this one. */
	reserveBlocks(last: number): void {
		this.#lastBlock = Math.max(this.#lastBlock, last);
	}

	get hasDeletedRows(): boolean {
		return this.#hasDeletedRows;
	}

	/** Columns that a part has for the rows that a query cannot see. */
	get physicalHeader(): Header {
		return this.schema.metadata.columns.physical.map(({ name, type }) => ({ name, type }));
	}

	/** Gives a part that is new the next block number. */
	assignBlock(part: DataPart, level = 0): void {
		const block = this.nextBlock();
		part.name = new PartName(part.name.partition, block, block, level, 0, part.name.days);
	}

	/** Waits until parts are safe on their disks. Gives nothing if there is no need to wait. */
	settled(parts: readonly DataPart[]): Promise<void> | undefined {
		return settled(parts);
	}

	/** Gives the folder of a part its name for good. */
	#place(files: Files, from: string, to: string): void {
		const isSynced = this.schema.settings.bool("fsync_part_directory");
		if (isSynced) files.syncFolder?.(from);
		files.rename(from, to);
		if (isSynced) files.syncFolder?.(this.folder);
	}

	/** Moves a part that was written to the folder of its final name, and puts it in the place of those that it covers. */
	commit(part: DataPart): readonly DataPart[] {
		const { folder, parts } = this;
		const { files } = part;
		const path = `${folder}/${part.name}`;
		if (part.path !== path) {
			if (files.exists(path)) {
				throw new DbError("DUPLICATE_DATA_PART", `Part ${part.name} (state Outdated) already exists`);
			}
			this.#place(files, part.path, path);
			this.temporary.delete(folderOf(part.path));
			part.relocate(files, path);
		}
		this.#hasDeletedRows ||= part.hasDeletedRows;
		if (part.inMemory && this.#keepsLog) this.#openLog().add(part, rowsOfPart(part, this.backgroundContext()));
		const covered = parts.add(part);
		this.#dropFromLog(covered);
		return covered;
	}

	/** Puts a complete copy of a part on another disk in its place. False if the part has been replaced or removed by now. */
	move(part: DataPart, copy: DataPart): boolean {
		if (part.state !== "active") return false;
		const path = `${this.folder}/${copy.name}`;
		if (copy.files.exists(path)) {
			throw new DbError("DIRECTORY_ALREADY_EXISTS", `Move is not possible: ${fullPath(copy.files, path)} already exists`);
		}
		this.#place(copy.files, copy.path, path);
		if (part.inMemory) {
			copy.relocate(copy.files, path);
			this.parts.exchange(part, copy);
			this.#dropFromLog([part]);
		} else {
			const { files, path: old } = part;
			part.relocate(copy.files, path);
			// Threads and other machines cannot go on with files that are gone.
			if (part.isRead) void removeWhenUnread({ files, path: old }, () => part.isRead);
			else this.removeFolder(files, old);
		}
		return true;
	}

	/** Takes parts away without anything in their place. */
	retire(parts: readonly DataPart[], time?: number): void {
		this.parts.retire(parts, time);
		this.#dropFromLog(parts);
	}

	#dropFromLog(parts: readonly DataPart[]): void {
		if (!this.#keepsLog) return;
		for (const { inMemory, name } of parts) if (inMemory) this.#openLog().drop(String(name));
	}

	/** Removes files with rows of parts that are on disk by now. */
	clearOldLogs(): void {
		const onDisk = this.parts.active
			.filter(({ inMemory }) => !inMemory)
			.map(({ name }): [number, number] => [name.minBlock, name.maxBlock]);
		if (onDisk.length === 0) return;
		onDisk.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
		const ranges = [onDisk[0]!];
		for (const [i, [min, max]] of onDisk.entries()) {
			if (i === 0) continue;
			if (min === onDisk[i - 1]![1] + 1) ranges[ranges.length - 1] = [ranges.at(-1)![0], max];
			else ranges.push([min, max]);
		}
		for (const file of this.files.list(this.folder)) {
			const blocks = blocksOfLog(file);
			if (!blocks || !ranges.some(([min, max]) => blocks.min >= min && blocks.max <= max)) continue;
			this.log("debug", `Removing from filesystem the outdated WAL file ${file}`);
			this.files.remove(`${this.folder}/${file}`);
		}
	}

	/** Called when nothing is written any more. Parts in memory get files if no log keeps their rows. */
	close(): void {
		if (!this.#keepsLog && !this.places.isFixed) {
			const context = this.backgroundContext();
			for (const part of this.parts.active) {
				if (part.inMemory && part.rows > 0) flushPart(part, this.files, `${this.folder}/${part.name}`, context);
			}
		}
		this.#log?.close();
		this.#log = undefined;
		this.deduplication.close();
	}

	/** Removes a part that was written but not used. */
	discard(part: DataPart): void {
		this.temporary.delete(folderOf(part.path));
		part.files.remove(part.path);
	}

	/** Removes files of parts that were replaced some time ago. */
	clearOldParts(force = false): number {
		const now = Date.now();
		const lifetime = this.schema.settings.number("old_parts_lifetime") * 1000;
		const waiting = this.parts.outdated;
		if (waiting.length === 0) return 0;
		const unused = this.parts.unread.filter((part) => {
			// An empty part hides the old ones under it, which would come back if it went first.
			if (part.rows === 0 && waiting.some((other) => other !== part && part.name.contains(other.name))) return false;
			return force || part.inMemory || (part.removed <= now && now - part.removed >= lifetime);
		});
		if (unused.length === 0) return 0;
		for (const part of unused) {
			part.state = "deleting";
			if (part.inMemory) part.files.remove(part.path);
			else this.removeFolder(part.files, part.path);
			this.record({ type: "remove", name: part.name, part });
		}
		this.parts.forget(unused);
		this.log("debug", `Removed ${unused.length} old parts`);
		return unused.length;
	}

	/** Removes a folder in a way that never leaves half of a part behind. */
	removeFolder(files: Files, path: string): void {
		const at = path.lastIndexOf("/");
		const temporary = `${path.slice(0, at)}/delete_tmp_${path.slice(at + 1)}`;
		files.remove(temporary);
		files.rename(path, temporary);
		files.remove(temporary);
	}

	/** Removes folders that were left behind when something failed. */
	clearTemporary(lifetime: number, prefixes: readonly string[] = ["tmp_", "tmp-fetch_"]): number {
		const { places, folder } = this;
		const deadline = Date.now() - lifetime * 1000;
		let removed = 0;
		for (const { files } of places.writable) {
			for (const entry of files.list(folder)) {
				if (!prefixes.some((prefix) => entry.startsWith(prefix)) || this.#isInUse(entry)) continue;
				const path = `${folder}/${entry}`;
				if (!files.isFolder(path) || files.modified(path) > deadline) continue;
				this.log("warning", `Removing temporary directory ${path}`);
				files.remove(path);
				removed++;
			}
		}
		return removed;
	}

	/**
	 * Detached parts have another name while they are attached or removed, and keep it if the program ends then. At the start, those get their
	 * name back, so that `ATTACH` finds them again, and these are removed. Not where files are far away, as nobody knows them before they are read.
	 */
	restoreDetached(): void {
		const folder = `${this.folder}/${DETACHED}`;
		for (const { files } of this.places.writable) {
			if (files.prepare) continue;
			for (const entry of files.list(folder)) {
				const path = `${folder}/${entry}`;
				if (entry.startsWith("deleting_")) files.remove(path);
				if (!entry.startsWith("attaching_")) continue;
				const name = `${folder}/${entry.slice("attaching_".length)}`;
				if (!files.exists(name)) files.rename(path, name);
			}
		}
	}

	#isInUse(entry: string): boolean {
		for (const start of this.temporary) if (entry.startsWith(start)) return true;
		return false;
	}

	/** Removes parts that broke long ago. */
	clearBrokenDetached(): number {
		const lifetime = this.schema.settings.number("merge_tree_clear_old_broken_detached_parts_ttl_timeout_seconds");
		const deadline = Date.now() - lifetime * 1000;
		let removed = 0;
		for (const { disk, name: entry } of this.detachedFolders()) {
			const { files } = disk;
			const { reason, name } = parseDetachedName(entry);
			const path = `${this.folder}/${DETACHED}/${entry}`;
			if (!name || !removableReasons.has(reason) || files.modified(path) >= deadline) continue;
			files.remove(path);
			removed++;
		}
		return removed;
	}

	/** Takes parts without rows away, but not those for which `isBusy` is true. */
	clearEmptyParts(isBusy: (part: DataPart) => boolean): number {
		if (!this.schema.settings.bool("remove_empty_parts")) return 0;
		const empty = this.parts.active.filter((part) => part.rows === 0 && !isBusy(part));
		if (empty.length === 0) return 0;
		this.retire(empty);
		for (const part of empty) this.deduplication.drop(part.name);
		this.clearOldParts();
		return empty.length;
	}

	/** Makes a part without rows that stands for others which are to go. */
	writeEmptyPart(files: Files, name: PartName, partition: PartitionValues): DataPart {
		const { folder, schema } = this;
		const path = `${folder}/tmp_empty_${name}`;
		this.temporary.add(folderOf(path));
		files.remove(path);
		const columns = this.physicalHeader;
		const { settings } = schema;
		const output = new PartOutput({
			files,
			path,
			name,
			schema,
			columns,
			sparsity: new PartSparsity(columns, settings.number("ratio_of_defaults_for_sparse_serialization")),
			codec: partCodec(),
			compact: settings.number("index_granularity_bytes") > 0,
			adaptive: settings.number("index_granularity_bytes") > 0,
			settings: this.backgroundContext().settings,
			indexes: schema.indexes,
			partition,
		});
		return output.finish();
	}

	/** Removes all rows of some parts at once. They stay on disk until no query reads them. */
	async dropParts(dropped: readonly DataPart[]): Promise<void> {
		const started = performance.now();
		const covers = dropped.map((part) => {
			const { partition, minBlock, maxBlock, level, mutation, days } = part.name;
			const { files } = this.places.diskOf(part);
			return this.writeEmptyPart(files, new PartName(partition, minBlock, maxBlock, level + 1, mutation, days), part.content.partition);
		});
		await settled(covers);
		for (const cover of covers) {
			for (const part of this.commit(cover)) {
				part.removed = 0;
				this.deduplication.drop(part.name);
			}
		}
		await settled(covers);
		this.recordNew(covers, started);
	}

	/** Removes old parts that no other one stands for. If a query still reads them they get an empty one, or a crash would bring them back. */
	async removeUncovered(): Promise<void> {
		this.clearOldParts();
		const { active, outdated } = this.parts;
		const all = [...active, ...outdated];
		const isCovered = (part: DataPart): boolean => all.some((other) => other !== part && other.name.contains(part.name));
		const left = outdated.filter((part) => part.rows > 0 && !part.inMemory && !isCovered(part));
		if (left.length > 0) await this.dropParts(left);
	}

	/** Waits, or throws, if there are so many parts that merges cannot keep up. */
	async checkPartCount(context: QueryContext): Promise<void> {
		const { settings } = this.schema;
		const number = (name: string): number => settings.number(name);
		const { active, outdated } = this.parts;
		const tooMany = (message: string): DbError => new DbError("TOO_MANY_PARTS", message);
		if (active.length >= number("max_parts_in_total")) {
			throw tooMany(
				`Too many parts (${active.length}) in all partitions in total. This indicates wrong choice of partition key. The threshold can be modified with 'max_parts_in_total' setting in <merge_tree> element in config.xml or with per-stream setting.`,
			);
		}
		const [delayInactive, throwInactive] = [number("inactive_parts_to_delay_insert"), number("inactive_parts_to_throw_insert")];
		let inactiveOver = 0;
		if (delayInactive > 0 || throwInactive > 0) {
			const { count } = largestPartition(outdated);
			if (throwInactive > 0 && count >= throwInactive) {
				throw tooMany(`Too many inactive parts (${count}). Parts cleaning are processing significantly slower than inserts`);
			}
			if (delayInactive > 0 && count >= delayInactive) inactiveOver = count - delayInactive + 1;
		}
		const { count, bytes } = largestPartition(active);
		const average = count > 0 ? Math.floor(bytes / count) : 0;
		const delayActive = context.settings.number("parts_to_delay_insert") || number("parts_to_delay_insert");
		const throwActive = context.settings.number("parts_to_throw_insert") || number("parts_to_throw_insert");
		const mostAverage = number("max_avg_part_size_for_too_many_parts");
		const areLarge = mostAverage > 0 && average > mostAverage;
		if (count >= throwActive && !areLarge) {
			throw tooMany(
				`Too many parts (${count} with average size of ${formatReadableSize(average)}). Merges are processing significantly slower than inserts`,
			);
		}
		const activeOver = delayActive > 0 && count >= delayActive && !areLarge ? count - delayActive + 1 : 0;
		if (activeOver === 0 && inactiveOver === 0) return;

		let over = activeOver;
		let allowed = throwActive - delayActive;
		if (activeOver < inactiveOver) {
			over = inactiveOver;
			allowed = throwInactive > 0 ? throwInactive - delayInactive : inactiveOver;
		}
		const most = (number("max_delay_to_insert") || 1) * 1000;
		const delay = allowed === 0 || over > allowed ? most : Math.max(number("min_delay_to_insert_ms"), Math.floor((most * over) / allowed));
		this.log("information", `Delaying inserting block by ${delay} ms. because there are ${count} parts`);
		await new Promise((resolve) => setTimeout(resolve, delay));
	}
}

/** Whether two folders have the same part. */
function hasSameChecksums(files: Files, path: string, otherFiles: Files, otherPath: string): boolean {
	const [one, other] = [files.read(`${path}/checksums.txt`), otherFiles.read(`${otherPath}/checksums.txt`)];
	return one.length === other.length && one.every((byte, i) => byte === other[i]);
}

/** Name of the folder of a part. */
export const folderOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** The partition with the most parts. */
function largestPartition(parts: readonly DataPart[]): { count: number; bytes: number } {
	const partitions = new Map<string, { count: number; bytes: number }>();
	let most = { count: 0, bytes: 0 };
	for (const part of parts) {
		const { partition } = part.name;
		let sum = partitions.get(partition);
		if (!sum) partitions.set(partition, (sum = { count: 0, bytes: 0 }));
		sum.count++;
		sum.bytes += part.bytes;
		if (sum.count > most.count) most = sum;
	}
	return most;
}
