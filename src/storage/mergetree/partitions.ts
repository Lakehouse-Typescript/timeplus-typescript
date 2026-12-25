import { DbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import {
	backQuote,
	backQuoteIfNeeded,
	type Expression,
	formatNode,
	type Partition,
	type PartitionOrPart,
	quoteString,
} from "../../parser/index.ts";
import { partitionCommandName } from "../alter-commands.ts";
import { Volume } from "../disks/policy.ts";
import { checkDropSize } from "../drop-limit.ts";
import { escapeFileName } from "../file-name.ts";
import { fullPath } from "../full-path.ts";
import { type Place, settled } from "../remote-files.ts";
import type { PartitionCommand, PartitionResult, TableId, TableMetadata } from "../table.ts";
import type { Maintenance } from "./maintenance.ts";
import { flushPart } from "./memory-parts.ts";
import type { MutationQueue } from "./mutation-queue.ts";
import { type DataPart, loadPart } from "./part.ts";
import type { PartMoves } from "./part-moves.ts";
import { PartName, parseDetachedName } from "./part-name.ts";
import { DETACHED, type DetachedFolder, type PartStore } from "./part-store.ts";
import { checkPartitionCommands, partitionIdOf } from "./partition-commands.ts";

type CommandOf<Kind extends PartitionCommand["kind"]> = Extract<PartitionCommand, { kind: Kind }>;
type Result = Omit<PartitionResult, "command">;

/** A table as far as its parts are concerned. */
export interface PartOwner {
	readonly id: TableId;
	readonly engine: string;
	readonly metadata: TableMetadata;
	readonly store: PartStore;
	readonly maintenance: Maintenance;
	readonly moves: PartMoves;
	readonly mutations: MutationQueue;
}

const nameOf = ({ database, name, uuid }: TableId): string =>
	`${backQuoteIfNeeded(database)}.${backQuoteIfNeeded(name)}${uuid ? ` (${uuid})` : ""}`;

/** Copies share their files, so each copy has a name of its own that no other uses at the same time. */
let copies = 0;

/** Gives the files of a part a second name in another folder. The version of the table's definition is not taken along. */
function linkPart({ files, path }: DataPart, folder: string): void {
	const link = (from: string, to: string): void => {
		files.makeFolder(to);
		for (const name of files.list(from)) {
			const [source, target] = [`${from}/${name}`, `${to}/${name}`];
			if (files.isFolder(source)) link(source, target);
			else if (name !== "metadata_version.txt") files.link(source, target);
		}
	};
	link(path, folder);
}

interface RenamedFolder extends DetachedFolder {
	/** Where it is now. */
	readonly path: string;
}

/** Folders of detached parts that have another name while they are worked on. Those that were not used get their name back. */
class DetachedFolders {
	readonly #folder: string;
	readonly #renamed = new Set<RenamedFolder>();

	constructor(store: PartStore) {
		this.#folder = `${store.folder}/${DETACHED}`;
	}

	rename(folders: readonly DetachedFolder[], prefix: string): void {
		for (const { disk, name } of folders) {
			const path = `${this.#folder}/${prefix}${name}`;
			disk.files.rename(`${this.#folder}/${name}`, path);
			this.#renamed.add({ disk, name, path });
		}
	}

	get renamed(): RenamedFolder[] {
		return [...this.#renamed];
	}

	done(folder: RenamedFolder): void {
		this.#renamed.delete(folder);
	}

	restore(): void {
		for (const { disk, name, path } of this.#renamed) disk.files.rename(path, `${this.#folder}/${name}`);
		this.#renamed.clear();
	}
}

function parseDetachedNameOf({ name: folder }: DetachedFolder, withDays: boolean) {
	const { name: part, reason } = parseDetachedName(folder, withDays);
	return { part, reason };
}

function checkDetachedName(name: string): void {
	if (name.includes("/") || name === "." || name === "..") throw new DbError("INCORRECT_FILE_NAME", `Invalid part name '${name}'`);
	if (!name.startsWith("attaching_") && !name.startsWith("deleting_")) return;
	throw new DbError("BAD_DATA_PART_NAME", `Cannot drop part ${name}: most likely it is used by another DROP or ATTACH query.`);
}

/** Runs the commands of an `ALTER` that work on whole partitions and parts. */
export class PartitionWork {
	readonly #owner: PartOwner;
	readonly #store: PartStore;
	readonly #context: QueryContext;
	/** Finds another table, or its engine if that does not have parts. */
	readonly #find: (id: TableId) => PartOwner | { readonly engine: string; readonly id: TableId };

	constructor(
		owner: PartOwner,
		context: QueryContext,
		find: (id: TableId) => PartOwner | { readonly engine: string; readonly id: TableId },
	) {
		this.#owner = owner;
		this.#store = owner.store;
		this.#context = context;
		this.#find = find;
	}

	async run(commands: readonly PartitionCommand[]): Promise<PartitionResult[]> {
		checkPartitionCommands(commands, this.#store, this.#context);
		const results: PartitionResult[] = [];
		for (const command of commands) {
			const name = partitionCommandName(command);
			for (const result of await this.#runOne(command)) results.push({ ...result, command: name });
		}
		return results;
	}

	#runOne(command: PartitionCommand): readonly Result[] | Promise<readonly Result[]> {
		switch (command.kind) {
			case "drop_partition":
				return this.#drop(command);
			case "drop_detached_partition":
				return this.#dropDetached(command.partition);
			case "attach_partition":
				return this.#attach(command.partition);
			case "move_partition":
				return this.#move(command);
			case "replace_partition":
				return this.#replace(command);
			case "fetch_partition":
				throw new DbError("NOT_IMPLEMENTED", `FETCH PARTITION is not supported by storage ${this.#owner.engine}`);
			case "freeze":
				return this.#freeze(command);
			case "unfreeze":
				return this.#unfreeze(command);
		}
	}

	get #withDays(): boolean {
		return this.#store.dateColumn !== undefined;
	}

	#idOf(partition: Partition): string {
		return partitionIdOf(partition, this.#store, this.#context);
	}

	#partsOf(partition: string, { store } = this.#owner): readonly DataPart[] {
		return store.parts.active.filter(({ name }) => name.partition === partition);
	}

	#active(name: string): DataPart | undefined {
		return this.#store.parts.active.find((part) => String(part.name) === name);
	}

	/** Puts the files of a part into another folder of its disk, too. A part in memory gets files. */
	#copyFiles(part: DataPart, folder: string, { places } = this.#store): void {
		const { files } = places.diskOf(part);
		if (part.inMemory) flushPart(part, files, folder, this.#context);
		else linkPart(part, folder);
	}

	/** Runs something while no merge is running. */
	async #withoutMerges(work: () => void | Promise<void>, { maintenance } = this.#owner): Promise<void> {
		const release = await maintenance.stopMergesAndWait();
		try {
			await work();
		} finally {
			release();
		}
	}

	async #drop({ partition, detach = false }: CommandOf<"drop_partition">): Promise<Result[]> {
		const store = this.#store;
		const { maintenance, mutations } = this.#owner;
		let find: () => readonly DataPart[];
		if (partition.kind === "part") {
			const { name } = partition;
			if (!this.#active(name)) throw new DbError("NO_SUCH_DATA_PART", `No part ${name} in committed state`);
			find = () => {
				const part = this.#active(name);
				if (part) return [part];
				throw new DbError("NO_SUCH_DATA_PART", `Part ${name} not found, won't try to drop it.`);
			};
		} else {
			const partitionId = this.#idOf(partition);
			find = () => this.#partsOf(partitionId);
		}
		this.#checkSize(find());
		await this.#withoutMerges(async () => {
			const parts = find();
			if (detach) await this.#copyToDetached(parts);
			await store.dropParts(parts);
		});
		mutations.clearDone(0);
		store.clearOldParts();
		store.clearEmptyParts(maintenance.isBusy);
		return [];
	}

	/** Copies parts into the folder of those that do not count. They get their names there when they are whole, as nobody can tell later. */
	async #copyToDetached(parts: readonly DataPart[]): Promise<void> {
		const store = this.#store;
		const made = parts.map((part) => {
			const { files } = store.places.diskOf(part);
			const temporary = `tmp_detach_${++copies}_${part.name}`;
			store.temporary.add(temporary);
			return { part, files, temporary, path: `${store.folder}/${temporary}` };
		});
		try {
			for (const { part, path } of made) {
				store.log("information", `Detaching ${part.name}`);
				this.#copyFiles(part, path);
			}
			await settled(made);
			const detached = made.map(({ files, path, part }): Place => {
				const name = store.freeDetachedName(files, String(part.name));
				const place = { files, path: `${store.folder}/${DETACHED}/${name}` };
				files.rename(path, place.path);
				return place;
			});
			await settled(detached);
		} finally {
			for (const { files, path, temporary } of made) {
				files.remove(path);
				store.temporary.delete(temporary);
			}
		}
	}

	#detachedFolder(name: string): DetachedFolder {
		checkDetachedName(name);
		const found = this.#store.detachedFolders().find((folder) => folder.name === name);
		if (found) return found;
		throw new DbError("BAD_DATA_PART_NAME", `Detached part "${name}" not found`);
	}

	#detachedParts(partition: Partition) {
		const id = this.#idOf(partition);
		return this.#store
			.detachedFolders()
			.map((folder) => ({ folder, ...parseDetachedNameOf(folder, this.#withDays) }))
			.filter(({ part }) => part?.partition === id);
	}

	#dropDetached(partition: PartitionOrPart): Result[] {
		const folders = new DetachedFolders(this.#store);
		const chosen =
			partition.kind === "part"
				? [this.#detachedFolder(partition.name)]
				: this.#detachedParts(partition)
						.filter(({ reason }) => reason !== "attaching" && reason !== "deleting")
						.map(({ folder }) => folder);
		try {
			folders.rename(chosen, "deleting_");
			for (const folder of folders.renamed) {
				folder.disk.files.remove(folder.path);
				folders.done(folder);
			}
		} finally {
			folders.restore();
		}
		return [];
	}

	/** Detached parts to attach. Those whose rows are in others of them too are marked, so that nobody attaches them later. */
	#attachable(partition: PartitionOrPart): DetachedFolder[] {
		if (partition.kind === "part") return [this.#detachedFolder(partition.name)];
		const { folder: tableFolder } = this.#store;
		const parts = this.#detachedParts(partition).filter(({ reason }) => reason === "");
		return parts
			.filter(({ folder, part }) => {
				if (!parts.some((other) => other.folder !== folder && other.part!.contains(part!))) return true;
				const path = `${tableFolder}/${DETACHED}`;
				folder.disk.files.rename(`${path}/${folder.name}`, `${path}/inactive_${folder.name}`);
				return false;
			})
			.map(({ folder }) => folder);
	}

	async #attach(partition: PartitionOrPart): Promise<Result[]> {
		const store = this.#store;
		const { schema } = store;
		const folders = new DetachedFolders(store);
		try {
			folders.rename(this.#attachable(partition), "attaching_");
			const parts = folders.renamed.map((folder): [RenamedFolder, DataPart] => {
				const { path, name, disk } = folder;
				const { files } = disk;
				files.remove(`${path}/txn_version.txt`);
				files.write(`${path}/metadata_version.txt`, new TextEncoder().encode(String(schema.metadata.version)));
				return [folder, loadPart(files, path, PartName.parse(name, this.#withDays), schema)];
			});
			const results = parts.map(([folder, part]): Result => {
				const { name } = folder;
				store.log("information", `Attaching part ${name}`);
				store.assignBlock(part, part.name.level);
				store.commit(part);
				folders.done(folder);
				return { partitionId: part.name.partition, part: String(part.name), oldPart: name };
			});
			await store.settled(parts.map(([, part]) => part));
			this.#owner.maintenance.trigger();
			return results;
		} finally {
			folders.restore();
		}
	}

	#other(id: TableId, fail: (other: { readonly engine: string; readonly id: TableId }) => string): PartOwner {
		const other = this.#find(id);
		if ("store" in other) return other;
		throw new DbError("NOT_IMPLEMENTED", fail(other));
	}

	/** Throws if the parts of one table cannot be used by another. */
	#checkSame(target: PartOwner, source: PartOwner): void {
		const [mine, theirs] = [target.metadata, source.metadata];
		const columns = (metadata: TableMetadata): string =>
			metadata.columns.physical
				.map(({ name, type }) => `${name} ${type.name}`)
				.sort()
				.join();
		if (columns(mine) !== columns(theirs)) throw new DbError("INCOMPATIBLE_COLUMNS", "Tables have different structure");
		const text = (key: { readonly definition: Expression } | undefined): string => (key ? formatNode(key.definition) : "");
		if (text(mine.sortingKey) !== text(theirs.sortingKey)) throw new DbError("BAD_ARGUMENTS", "Tables have different ordering");
		if (text(mine.partitionKey) !== text(theirs.partitionKey)) {
			throw new DbError("BAD_ARGUMENTS", "Tables have different partition key");
		}
		if ((target.store.dateColumn === undefined) !== (source.store.dateColumn === undefined)) {
			throw new DbError("BAD_ARGUMENTS", "Tables have different format_version");
		}
	}

	/** Copies parts into another table, where nobody sees them yet. */
	#copy(parts: readonly DataPart[], { store }: PartOwner, prefix: string, fail: (part: DataPart) => DbError): DataPart[] {
		const { folder, schema, places } = store;
		const { settings } = schema;
		const adaptive = settings.number("index_granularity_bytes") !== 0;
		return parts.map((part) => {
			const { name, content } = part;
			const mixed = settings.bool("enable_mixed_granularity_parts") && adaptive;
			if (!mixed && adaptive !== content.markType.adaptive) throw fail(part);
			const block = ++copies;
			const copyName = new PartName(name.partition, block, block, name.level, 0, name.days);
			const temporary = `${prefix}${copyName}`;
			store.temporary.add(temporary);
			const path = `${folder}/${temporary}`;
			// A part in memory gets its files on the first disk.
			const { files } = part.inMemory ? places.main : part;
			if (!places.disks.some((disk) => disk.files === files)) {
				const place = `${fullPath(files, part.path)}/`;
				const message = `Could not clone and load part ${quoteString(place)} because disk does not belong to storage policy`;
				throw new DbError("BAD_ARGUMENTS", message);
			}
			files.remove(path);
			this.#copyFiles(part, path, store);
			return loadPart(files, path, copyName, schema);
		});
	}

	/** Puts parts into a table. Those of this table that are to go do so at the same moment, so that no query sees both. */
	async #commit(
		parts: readonly DataPart[],
		{ store, maintenance }: PartOwner,
		started: number,
		old: readonly DataPart[] = [],
	): Promise<void> {
		await store.settled(parts);
		for (const part of parts) {
			store.assignBlock(part, part.name.level);
			store.commit(part);
		}
		this.#store.retire(old, 0);
		await store.settled(parts);
		store.recordNew(parts, started);
		maintenance.trigger();
	}

	/** Throws if parts are so large that they are not removed by mistake. */
	#checkSize(parts: readonly DataPart[]): void {
		const bytes = parts.reduce((sum, part) => sum + part.bytes, 0);
		checkDropSize(this.#owner.id, bytes, "partition", this.#context);
	}

	async #replace({ partition, from, replace }: CommandOf<"replace_partition">): Promise<Result[]> {
		if (replace) this.#checkSize(this.#partsOf(this.#idOf(partition)));
		const owner = this.#owner;
		const store = this.#store;
		const id = { database: from.database ?? this.#context.currentDatabase, name: from.table };
		const source = this.#other(
			id,
			(other) => `Cannot replace partition from table ${nameOf(other.id)} with storage ${other.engine} to table ${nameOf(owner.id)}`,
		);
		const started = performance.now();
		await this.#withoutMerges(async () => {
			this.#checkSame(owner, source);
			const partitionId = this.#idOf(partition);
			const old = replace ? this.#partsOf(partitionId) : [];
			const added = this.#copy(this.#partsOf(partitionId, source), owner, "tmp_replace_from_", ({ name }) => {
				const message = `Cannot replace partition '${partitionId}' because part '${name}' has inconsistent granularity with table`;
				return new DbError("BAD_ARGUMENTS", message);
			});
			if (!replace && added.length === 0) return;
			if (replace) {
				// Numbers of old parts that may still come are lower than those of the new ones.
				store.nextBlock();
			}
			await this.#commit(added, owner, started, old);
			// Without a new part over them, old ones would come back after a restart as long as their files are there.
			for (const part of store.parts.outdated) if (part.name.partition === partitionId && replace) part.removed = 0;
			await store.removeUncovered();
		});
		return [];
	}

	async #move({ partition, to }: CommandOf<"move_partition">): Promise<Result[]> {
		if (to.type === "table") {
			const id = { database: to.database ?? this.#context.currentDatabase, name: to.name };
			await this.#moveToTable(partition as Partition, id);
			return [];
		}
		if (to.type === "shard") {
			if (this.#store.schema.settings.bool("part_moves_between_shards_enable")) {
				throw new DbError("NOT_IMPLEMENTED", `MOVE PARTITION TO SHARD is not supported by storage ${this.#owner.engine}`);
			}
			throw new DbError(
				"SUPPORT_IS_DISABLED",
				"Moving parts between shards is experimental and work in progress, see part_moves_between_shards_enable setting",
			);
		}
		await this.#moveToPlace(partition, to.type, to.name);
		return [];
	}

	async #moveToPlace(partition: PartitionOrPart, type: "disk" | "volume", name: string): Promise<void> {
		const { places } = this.#store;
		const { policy } = places;
		const isPart = partition.kind === "part";
		const id = isPart ? partition.name : this.#idOf(partition);
		const part = isPart ? this.#active(id) : undefined;
		if (isPart && !part) throw new DbError("NO_SUCH_DATA_PART", `Part ${id} is not exists or not active`);
		const parts = part ? [part] : this.#partsOf(id);
		const place = type === "disk" ? policy.disk(name) : policy.volume(name);
		if (!place) {
			const kind = type === "disk" ? "UNKNOWN_DISK" : "UNKNOWN_VOLUME";
			throw new DbError(kind, `No such ${type} ${backQuote(name)} in storage policy ${backQuote(policy.name)}`);
		}
		if (type === "volume" && parts.length === 0) {
			throw new DbError("NO_SUCH_DATA_PART", "Nothing to move (check that the partition exists).");
		}
		const disks = new Set(place instanceof Volume ? place.disks : [place]);
		const others = parts.filter((one) => !disks.has(places.diskOf(one)));
		if (others.length > 0) {
			await this.#owner.moves.move(others, place);
			return;
		}
		const what = isPart ? `Part '${id}' is` : `All parts of partition '${id}' are`;
		throw new DbError("UNKNOWN_DISK", `${what} already on ${type} '${name}'`);
	}

	async #moveToTable(partition: Partition, id: TableId): Promise<void> {
		const owner = this.#owner;
		const store = this.#store;
		const target = this.#other(id, (other) =>
			other.engine === "Stream"
				? `Stream ${nameOf(owner.id)} supports movePartitionToTable only for MergeTree family of table engines. Got ${other.engine}`
				: `Cannot move partition from table ${nameOf(owner.id)} to table ${nameOf(other.id)} with storage ${other.engine}`,
		);
		const [policy, other] = [store.places.policy, target.store.places.policy];
		if (policy !== other) {
			const [mine, theirs] = [nameOf(owner.id), nameOf(target.id)];
			throw new DbError(
				"UNKNOWN_POLICY",
				`Destination stream ${theirs} should have the same storage policy of source table ${mine}. ${mine}: ${policy.name}, ${theirs}: ${other.name}`,
			);
		}
		const started = performance.now();
		await this.#withoutMerges(async () => {
			this.#checkSame(target, owner);
			const partitionId = this.#idOf(partition);
			const parts = this.#partsOf(partitionId);
			const added = this.#copy(parts, target, "tmp_move_from_", ({ name }) => {
				const message = `Cannot move partition '${partitionId}' because part '${name}' has inconsistent granularity with table`;
				return new DbError("LOGICAL_ERROR", message);
			});
			if (added.length === 0) return;
			await this.#commit(added, target, started, parts);
			await store.removeUncovered();
		});
	}

	/** Which partitions a backup is about. The old syntax also takes the start of a name, such as a year. */
	#matcher(partition: Partition | undefined): (id: string) => boolean {
		if (!partition) return () => true;
		const { value } = partition;
		if (this.#withDays && value?.kind === "literal" && "value" in value.value) {
			const start = String(value.value.value);
			return (id) => id.startsWith(start);
		}
		const wanted = this.#idOf(partition);
		return (id) => id === wanted;
	}

	/** Backups without a name are numbered. */
	#nextBackup(): string {
		const { files } = this.#store.engine;
		const path = "shadow/increment.txt";
		const last = files.exists(path) ? Number(new TextDecoder().decode(files.read(path))) : 0;
		files.makeFolder("shadow");
		files.write(path, new TextEncoder().encode(`${last + 1}\n`));
		return String(last + 1);
	}

	#freeze({ partition, name }: CommandOf<"freeze">): Result[] {
		const { places, folder, parts } = this.#store;
		const next = this.#nextBackup();
		const backupName = name ? escapeFileName(name) : next;
		const backup = `shadow/${backupName}/${folder}`;
		const matches = this.#matcher(partition);
		for (const disk of places.disks) disk.onFreeze(`shadow/${backupName}`);
		return parts.active
			.filter((part) => matches(part.name.partition))
			.map((part) => {
				this.#copyFiles(part, `${backup}/${part.name}`);
				part.frozen = true;
				const path = `${places.diskOf(part).files.root ?? ""}/${backup}/`;
				return backupResult(part.name.partition, String(part.name), backupName, path);
			});
	}

	#unfreeze({ partition, name }: CommandOf<"unfreeze">): Result[] {
		const { places, folder } = this.#store;
		const backup = `shadow/${escapeFileName(name)}/${folder}`;
		const matches = this.#matcher(partition);
		return places.disks.flatMap(({ files }) =>
			files
				.list(backup)
				.filter((part) => part.includes("_") && matches(part.slice(0, part.indexOf("_"))))
				.map((part) => {
					files.remove(`${backup}/${part}`);
					return backupResult(part.slice(0, part.indexOf("_")), part, name, `${files.root ?? ""}/${backup}/`);
				}),
		);
	}
}

const backupResult = (partitionId: string, part: string, backupName: string, backupPath: string): Result => ({
	partitionId,
	part,
	backupName,
	backupPath,
	partBackupPath: `${backupPath}${part}/`,
});
