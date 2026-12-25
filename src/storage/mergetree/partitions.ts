import { DbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { backQuoteIfNeeded, type Expression, formatNode, type Partition, type PartitionOrPart } from "../../parser/index.ts";
import { partitionCommandName } from "../alter-commands.ts";
import { checkDropSize } from "../drop-limit.ts";
import { escapeFileName } from "../file-name.ts";
import type { PartitionCommand, PartitionResult, TableId, TableMetadata } from "../table.ts";
import type { Maintenance } from "./maintenance.ts";
import { flushPart } from "./memory-parts.ts";
import type { MutationQueue } from "./mutation-queue.ts";
import { type DataPart, loadPart } from "./part.ts";
import { PartName, parseDetachedName } from "./part-name.ts";
import { DETACHED, type PartStore } from "./part-store.ts";
import { partitionIdOf } from "./partition-commands.ts";

type CommandOf<Kind extends PartitionCommand["kind"]> = Extract<PartitionCommand, { kind: Kind }>;
type Result = Omit<PartitionResult, "command">;

/** A table as far as its parts are concerned. */
export interface PartOwner {
	readonly id: TableId;
	readonly engine: string;
	readonly metadata: TableMetadata;
	readonly store: PartStore;
	readonly maintenance: Maintenance;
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

/** Folders of detached parts that have another name while they are worked on. Those that were not used get their name back. */
class DetachedFolders {
	readonly #store: PartStore;
	readonly #folder: string;
	readonly #renamed = new Map<string, string>();

	constructor(store: PartStore) {
		this.#store = store;
		this.#folder = `${store.folder}/${DETACHED}`;
	}

	rename(names: readonly string[], prefix: string): void {
		for (const name of names) {
			this.#store.files.rename(`${this.#folder}/${name}`, `${this.#folder}/${prefix}${name}`);
			this.#renamed.set(name, `${this.#folder}/${prefix}${name}`);
		}
	}

	get renamed(): [name: string, path: string][] {
		return [...this.#renamed];
	}

	done(name: string): void {
		this.#renamed.delete(name);
	}

	restore(): void {
		for (const [name, path] of this.#renamed) this.#store.files.rename(path, `${this.#folder}/${name}`);
		this.#renamed.clear();
	}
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
		for (const command of commands) this.#check(command);
		const results: PartitionResult[] = [];
		for (const command of commands) {
			const name = partitionCommandName(command);
			for (const result of await this.#runOne(command)) results.push({ ...result, command: name });
		}
		return results;
	}

	#check(command: PartitionCommand): void {
		const { partition } = command;
		if (command.kind === "drop_detached_partition") {
			if (this.#context.settings.bool("allow_drop_detached")) return;
			throw new DbError("SUPPORT_IS_DISABLED", "Cannot execute query: DROP DETACHED PART is disabled (see allow_drop_detached setting)");
		}
		if (partition?.kind === "part") PartName.parse(partition.name, this.#withDays);
		else if (partition) this.#idOf(partition);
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

	/** Puts the files of a part into another folder, too. A part in memory gets files. */
	#copyFiles(part: DataPart, folder: string): void {
		if (part.inMemory) flushPart(part, this.#store.files, folder, this.#context);
		else linkPart(part, folder);
	}

	/** Runs something while no merge is running. */
	async #withoutMerges(work: () => void, { maintenance } = this.#owner): Promise<void> {
		const release = await maintenance.stopMergesAndWait();
		try {
			work();
		} finally {
			release();
		}
	}

	async #drop({ partition, detach = false }: CommandOf<"drop_partition">): Promise<Result[]> {
		const store = this.#store;
		const { id, maintenance, mutations } = this.#owner;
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
		checkDropSize(
			id,
			find().reduce((sum, { bytes }) => sum + bytes, 0),
			this.#context,
		);
		await this.#withoutMerges(() => {
			const parts = find();
			for (const part of detach ? parts : []) {
				store.log("information", `Detaching ${part.name}`);
				this.#copyFiles(part, `${store.folder}/${DETACHED}/${store.freeDetachedName(String(part.name))}`);
			}
			store.dropParts(parts);
		});
		mutations.clearDone(0);
		store.clearOldParts();
		store.clearEmptyParts(maintenance.isBusy);
		return [];
	}

	#detachedFolder(name: string): string {
		checkDetachedName(name);
		if (this.#store.files.exists(`${this.#store.folder}/${DETACHED}/${name}`)) return name;
		throw new DbError("BAD_DATA_PART_NAME", `Detached part "${name}" not found`);
	}

	#detachedParts(partition: Partition) {
		const id = this.#idOf(partition);
		const { files, folder } = this.#store;
		return files
			.list(`${folder}/${DETACHED}`)
			.map((name) => parseDetachedName(name, this.#withDays))
			.filter(({ name }) => name?.partition === id);
	}

	#dropDetached(partition: PartitionOrPart): Result[] {
		const folders = new DetachedFolders(this.#store);
		const names =
			partition.kind === "part"
				? [this.#detachedFolder(partition.name)]
				: this.#detachedParts(partition)
						.filter(({ reason }) => reason !== "attaching" && reason !== "deleting")
						.map(({ folder }) => folder);
		try {
			folders.rename(names, "deleting_");
			for (const [name, path] of folders.renamed) {
				this.#store.files.remove(path);
				folders.done(name);
			}
		} finally {
			folders.restore();
		}
		return [];
	}

	/** Detached parts to attach. Those whose rows are in others of them too are marked, so that nobody attaches them later. */
	#attachable(partition: PartitionOrPart): string[] {
		if (partition.kind === "part") return [this.#detachedFolder(partition.name)];
		const { files, folder } = this.#store;
		const parts = this.#detachedParts(partition).filter(({ reason }) => reason === "");
		return parts
			.filter((part) => {
				if (!parts.some((other) => other !== part && other.name!.contains(part.name!))) return true;
				files.rename(`${folder}/${DETACHED}/${part.folder}`, `${folder}/${DETACHED}/inactive_${part.folder}`);
				return false;
			})
			.map((part) => part.folder);
	}

	#attach(partition: PartitionOrPart): Result[] {
		const store = this.#store;
		const { files, schema } = store;
		const folders = new DetachedFolders(store);
		try {
			folders.rename(this.#attachable(partition), "attaching_");
			const parts = folders.renamed.map(([name, path]): [string, DataPart] => {
				files.remove(`${path}/txn_version.txt`);
				files.write(`${path}/metadata_version.txt`, new TextEncoder().encode(String(schema.metadata.version)));
				return [name, loadPart(files, path, PartName.parse(name, this.#withDays), schema)];
			});
			const results = parts.map(([name, part]): Result => {
				store.log("information", `Attaching part ${name}`);
				store.assignBlock(part, part.name.level);
				store.commit(part);
				folders.done(name);
				return { partitionId: part.name.partition, part: String(part.name), oldPart: name };
			});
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
		const { files, folder, schema } = store;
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
			files.remove(path);
			this.#copyFiles(part, path);
			return loadPart(files, path, copyName, schema);
		});
	}

	#commit(parts: readonly DataPart[], { store, maintenance }: PartOwner, started: number): void {
		for (const part of parts) {
			store.assignBlock(part, part.name.level);
			store.commit(part);
		}
		store.recordNew(parts, started);
		maintenance.trigger();
	}

	async #replace({ partition, from, replace }: CommandOf<"replace_partition">): Promise<Result[]> {
		const owner = this.#owner;
		const store = this.#store;
		const id = { database: from.database ?? this.#context.currentDatabase, name: from.table };
		const source = this.#other(
			id,
			(other) => `Cannot replace partition from table ${nameOf(other.id)} with storage ${other.engine} to table ${nameOf(owner.id)}`,
		);
		const started = performance.now();
		await this.#withoutMerges(() => {
			this.#checkSame(owner, source);
			const partitionId = this.#idOf(partition);
			const old = replace ? this.#partsOf(partitionId) : [];
			const added = this.#copy(this.#partsOf(partitionId, source), owner, "tmp_replace_from_", ({ name }) => {
				const message = `Cannot replace partition '${partitionId}' because part '${name}' has inconsistent granularity with table`;
				return new DbError("BAD_ARGUMENTS", message);
			});
			if (!replace && added.length === 0) return;
			if (replace) {
				checkDropSize(
					owner.id,
					old.reduce((sum, { bytes }) => sum + bytes, 0),
					this.#context,
				);
				// Numbers of old parts that may still come are lower than those of the new ones.
				store.nextBlock();
			}
			this.#commit(added, owner, started);
			store.retire(old);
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
		this.#moveToSpace(partition, to.type, to.name);
		return [];
	}

	/** All data is in one place, so there is nowhere to move it. */
	#moveToSpace(partition: PartitionOrPart, type: "disk" | "volume", name: string): never {
		const isPart = partition.kind === "part";
		const id = isPart ? partition.name : this.#idOf(partition);
		const isThere = isPart ? this.#active(id) !== undefined : this.#partsOf(id).length > 0;
		if (isPart && !isThere) throw new DbError("NO_SUCH_DATA_PART", `Part ${id} is not exists or not active`);
		if (name !== "default") {
			throw new DbError(type === "disk" ? "UNKNOWN_DISK" : "UNKNOWN_VOLUME", `No such ${type} \`${name}\` in storage policy \`default\``);
		}
		if (type === "volume" && !isThere) {
			throw new DbError("NO_SUCH_DATA_PART", "Nothing to move (check that the partition exists).");
		}
		const what = isPart ? `Part '${id}' is` : `All parts of partition '${id}' are`;
		throw new DbError("UNKNOWN_DISK", `${what} already on ${type} '${name}'`);
	}

	async #moveToTable(partition: Partition, id: TableId): Promise<void> {
		const owner = this.#owner;
		const store = this.#store;
		const target = this.#other(
			id,
			(other) => `Cannot move partition from table ${nameOf(owner.id)} to table ${nameOf(other.id)} with storage ${other.engine}`,
		);
		const started = performance.now();
		await this.#withoutMerges(() => {
			this.#checkSame(target, owner);
			const partitionId = this.#idOf(partition);
			const parts = this.#partsOf(partitionId);
			const added = this.#copy(parts, target, "tmp_move_from_", ({ name }) => {
				const message = `Cannot move partition '${partitionId}' because part '${name}' has inconsistent granularity with table`;
				return new DbError("LOGICAL_ERROR", message);
			});
			if (added.length === 0) return;
			this.#commit(added, target, started);
			store.retire(parts, 0);
		});
		store.clearOldParts();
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
		const { files } = this.#store;
		const path = "shadow/increment.txt";
		const last = files.exists(path) ? Number(new TextDecoder().decode(files.read(path))) : 0;
		files.makeFolder("shadow");
		files.write(path, new TextEncoder().encode(`${last + 1}\n`));
		return String(last + 1);
	}

	#freeze({ partition, name }: CommandOf<"freeze">): Result[] {
		const { files, folder, parts } = this.#store;
		const next = this.#nextBackup();
		const backupName = name ? escapeFileName(name) : next;
		const backup = `shadow/${backupName}/${folder}`;
		const matches = this.#matcher(partition);
		return parts.active
			.filter((part) => matches(part.name.partition))
			.map((part) => {
				this.#copyFiles(part, `${backup}/${part.name}`);
				part.frozen = true;
				return backupResult(part.name.partition, String(part.name), backupName, `${files.root ?? ""}/${backup}/`);
			});
	}

	#unfreeze({ partition, name }: CommandOf<"unfreeze">): Result[] {
		const { files, folder } = this.#store;
		const backup = `shadow/${escapeFileName(name)}/${folder}`;
		const matches = this.#matcher(partition);
		return files
			.list(backup)
			.filter((part) => part.includes("_") && matches(part.slice(0, part.indexOf("_"))))
			.map((part) => {
				files.remove(`${backup}/${part}`);
				return backupResult(part.slice(0, part.indexOf("_")), part, name, `${files.root ?? ""}/${backup}/`);
			});
	}
}

const backupResult = (partitionId: string, part: string, backupName: string, backupPath: string): Result => ({
	partitionId,
	part,
	backupName,
	backupPath,
	partBackupPath: `${backupPath}${part}/`,
});
