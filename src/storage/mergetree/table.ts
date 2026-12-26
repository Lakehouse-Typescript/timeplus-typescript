import type { NameAndType } from "../../common/block.ts";
import { DbError, toDbError } from "../../common/errors.ts";
import { randomUuid } from "../../common/uuid.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { PreparedSets } from "../../interpreter/set.ts";
import type { SelectQuery } from "../../parser/ast.ts";
import type { AlterCommand, Partition } from "../../parser/index.ts";
import type { PlanStep } from "../../processors/plan.ts";
import { mutationsOf } from "../alter-commands.ts";
import { checkNoViews } from "../dependent-views.ts";
import type { StoragePolicy } from "../disks/policy.ts";
import { finishLater } from "../remote-files.ts";
import {
	type CheckResult,
	type ColumnSize,
	type MutationCommand,
	type OptimizeRequest,
	type PartitionCommand,
	type PartitionResult,
	type ReadRequest,
	type Sink,
	Table,
	type TableChange,
	type TableFeatures,
	type TableId,
} from "../table.ts";
import { checkAlter, isSettingChange } from "./alter.ts";
import { checkPart } from "./check-part.ts";
import { checksumsCompression } from "./codecs.ts";
import { countRowsOfParts } from "./count-rows.ts";
import { type MergeTreeDefinition, policyOf } from "./definition.ts";
import { ReadNoPartsStep } from "./empty-source.ts";
import { InsertSink } from "./insert-sink.ts";
import { Maintenance } from "./maintenance.ts";
import { mutatePart } from "./mutate.ts";
import { MutationPlan } from "./mutation-plan.ts";
import { MutationQueue, type PreparedMutation } from "./mutation-queue.ts";
import type { DataPart } from "./part.ts";
import type { PartProgress } from "./part-log.ts";
import { PartMoves } from "./part-moves.ts";
import type { PartName } from "./part-name.ts";
import { PartPlaces } from "./part-places.ts";
import { PartStore } from "./part-store.ts";
import { partitionIdOf } from "./partition-commands.ts";
import { PartitionWork } from "./partitions.ts";
import { poolTasks } from "./pool.ts";
import { ReadFromMergeTree } from "./read-step.ts";
import { PartSchema } from "./schema.ts";

import { virtualColumns } from "./virtuals.ts";

export interface MergeTreeTableOptions {
	readonly engine: string;
	/** Folder for the data, without a slash at the end. */
	readonly path: string;
	readonly context: QueryContext;
	readonly attach: boolean;
	readonly restore?: boolean | undefined;
	/** Number of the shard, if the table is a part of a stream. */
	readonly shard?: number | undefined;
	/** The stream has a key, and queries see only the last row for each. */
	readonly keyed?: boolean | undefined;
	/** The last record of the log that all rows are in parts for. */
	readonly committedSequence?: (() => number) | undefined;
	/** Whether the stream log can replace a part with damaged sequence metadata. */
	readonly canReplay?: ((part: DataPart) => boolean) | undefined;
}

/** An `ALTER` that waits for the new definition to be saved. */
export interface PreparedAlter {
	commit(): Promise<void>;
	/** The definition could not be saved. */
	cancel(): void;
}

/** A table of the MergeTree family: rows in the order of a key, in parts that are merged in the background. */
export class MergeTreeTable extends Table {
	readonly engine: string;
	readonly store: PartStore;
	readonly mutations: MutationQueue;
	readonly maintenance: Maintenance;
	readonly moves: PartMoves;
	readonly #shard: number | undefined;
	readonly #keyed: boolean;
	/** Ids of queries that read a lot, see {@link LargeReaders}. */
	readonly #readerIds = new Set<string>();
	readonly #sizes = new WeakMap<readonly DataPart[], ReadonlyMap<string, ColumnSize>>();

	constructor(id: TableId, { metadata, settings, rules, dateColumn }: MergeTreeDefinition, options: MergeTreeTableOptions) {
		super(id, metadata);
		const { path, context, attach, restore, committedSequence } = options;
		this.#shard = options.shard;
		this.#keyed = options.keyed ?? false;
		this.engine = options.engine;
		this.store = new PartStore({
			folder: path,
			policy: policyOf(settings, context.engine.disks),
			schema: new PartSchema(metadata, settings),
			rules,
			dateColumn,
			engine: context.engine,
			id: () => this.id,
			canReplay: options.canReplay,
			attach,
			restore,
		});
		this.mutations = new MutationQueue(this.store);
		const { store, mutations } = this;
		this.maintenance = new Maintenance({ store, mutations, mutate: (...args) => this.#mutatePart(...args), committedSequence });
		this.moves = new PartMoves(store, this.maintenance);
	}

	override get features(): TableFeatures {
		const { mode } = this.store.rules;
		return {
			final: mode !== "ordinary",
			prewhere: true,
			sampling: this.metadata.samplingKey !== undefined,
			subcolumns: true,
			partitions: true,
			ttl: true,
			mutations: true,
			trivialCount: !this.store.hasDeletedRows,
			indexForIn: true,
			lightweightDelete: true,
		};
	}

	override get dataPath(): string {
		return this.store.folder;
	}

	override get storagePolicy(): StoragePolicy {
		return this.store.places.policy;
	}

	override get virtuals(): readonly NameAndType[] {
		return virtualColumns(this.store.schema);
	}

	override columnSizes(): ReadonlyMap<string, ColumnSize> {
		const { active } = this.store.parts;
		let sizes = this.#sizes.get(active);
		if (!sizes) this.#sizes.set(active, (sizes = columnSizesOf(active)));
		return sizes;
	}

	override read(request: ReadRequest): PlanStep {
		const { name, schema, rules, parts } = this.store;
		const { columns } = this.metadata;
		// The files stay from now on, not just from the time when the first of them is opened.
		const release = parts.active.length > 0 ? request.context.hold(() => parts.hold()) : undefined;
		const renames = this.mutations.list.length > 0 ? (part: DataPart) => this.mutations.renamesFor(part) : undefined;
		const { uuid } = this.id;
		const readers = { name: `${name}.${this.#shard ?? 0}${uuid ? ` (${uuid})` : ""}`, ids: this.#readerIds };
		const source = { name, schema, columns, rules, parts: parts.active, renames, shard: this.#shard, keyed: this.#keyed, readers, release };
		return source.parts.length === 0 ? new ReadNoPartsStep(source, request) : new ReadFromMergeTree(source, request);
	}

	#checkWritable(): void {
		if (!this.store.places.isFixed) return;
		throw new DbError("STREAM_IS_READ_ONLY", "Table is in readonly mode due to static storage");
	}

	override async write(context: QueryContext): Promise<Sink> {
		this.#checkWritable();
		await this.store.checkPartCount(context);
		return new InsertSink(this.store, context, () => this.maintenance.trigger());
	}

	override totalRows(): number {
		return this.store.parts.rows;
	}

	override totalRowsByPartition(query: SelectQuery, sets: PreparedSets, context: QueryContext): Promise<number | undefined> {
		return countRowsOfParts(this.store.parts.active, this.store.schema, query, sets, context);
	}

	override totalBytes(): number {
		return this.store.parts.bytes;
	}

	override async truncate(): Promise<void> {
		const { store, maintenance } = this;
		const release = await maintenance.stopMergesAndWait();
		try {
			await store.dropParts(store.parts.active);
		} finally {
			release();
		}
		this.mutations.clearDone(0);
		store.clearOldParts();
		store.clearEmptyParts(maintenance.isBusy);
	}

	override async optimize(request: OptimizeRequest, context: QueryContext): Promise<boolean> {
		this.#checkWritable();
		const { partition, final, deduplicate, deduplicateBy } = request;
		const { store, maintenance } = this;
		const { settings } = context;
		const order = {
			final,
			aggressive: true,
			deduplicateBy: deduplicate ? deduplicateBy : undefined,
			skipsMerged: settings.bool("optimize_skip_merged_partitions"),
			context,
		};
		let partitions: (string | undefined)[] = [partition && partitionIdOf(partition, store, context)];
		if (!partition && final) partitions = [...store.parts.byPartition().keys()];
		for (const one of partitions) {
			const reason = await maintenance.merge({ ...order, partition: one });
			if (reason === undefined) continue;
			store.log("information", `Cannot OPTIMIZE table: ${reason}`);
			if (settings.bool("optimize_throw_if_noop")) throw new DbError("CANNOT_ASSIGN_OPTIMIZE", `Cannot OPTIMIZE table: ${reason}`);
			return false;
		}
		return true;
	}

	/** Applies all mutations up to the one in the name. */
	#mutatePart(source: DataPart, name: PartName, progress: PartProgress, pause: () => void | Promise<void>): Promise<DataPart> {
		const { id, store, mutations } = this;
		const { schema, rules, folder } = store;
		const waiting = mutations.waitingFor(source).filter(({ version }) => version <= name.mutation);
		const context = store.backgroundContext();
		context.begin();
		return mutatePart({
			id,
			source,
			name,
			path: `${folder}/tmp_mut_${name}`,
			commands: waiting.flatMap(({ commands }) => commands),
			renames: mutations.renamesFor(source, name.mutation),
			schema,
			rules,
			context,
			partitionId: (partition) => partitionIdOf(partition, store, context),
			time: Math.floor(Date.now() / 1000),
			uuid: schema.settings.bool("assign_part_uuids") ? randomUuid() : undefined,
			progress,
			pause,
		}).finally(() => context.finish());
	}

	/** Throws if rows cannot be changed in this way. */
	async checkMutation(commands: readonly MutationCommand[], context: QueryContext): Promise<void> {
		const { id, store } = this;
		const { schema, rules, places } = store;
		const immutable = places.disks.find(({ hasLinks }) => !hasLinks);
		if (immutable) {
			throw new DbError("SUPPORT_IS_DISABLED", `Mutations are not supported for immutable disk '${immutable.name}'`);
		}
		const partitionId = (partition: Partition): string => partitionIdOf(partition, store, context);
		const forRows = commands.filter(({ kind }) => kind !== "clear_column" && kind !== "clear_index");
		if (forRows.length === 0) return;
		const plan = await MutationPlan.create(forRows, { id, schema, rules, context, partitionId });
		await plan.check();
	}

	override async mutate(commands: readonly MutationCommand[], context: QueryContext): Promise<void> {
		await this.checkMutation(commands, context);
		await this.#startMutation(this.mutations.prepare(commands), context, context.settings.number("mutations_sync") > 0);
	}

	override checkAlter(commands: readonly AlterCommand[], context: QueryContext): Promise<void> {
		const { engine, metadata, store } = this;
		return checkAlter(commands, context, {
			engine,
			metadata,
			settings: store.schema.settings,
			policy: store.places.policy,
			rules: store.rules,
			isOld: store.dateColumn !== undefined,
			parts: store.parts.active,
			partitionId: (partition) => partitionIdOf(partition, store, context),
			checkDrop: (column) => checkNoViews(this, column, context),
		});
	}

	override async alter(change: TableChange, context: QueryContext): Promise<void> {
		const prepared = await this.prepareAlter(change, context);
		try {
			await change.save();
		} catch (error) {
			prepared.cancel();
			throw error;
		}
		await prepared.commit();
	}

	/** Does all of an `ALTER` that can fail, and what has to be on the disk before the new definition is. */
	async prepareAlter({ commands, metadata }: Omit<TableChange, "save">, context: QueryContext): Promise<PreparedAlter> {
		const { store, mutations, maintenance } = this;
		const { settings: old } = store.schema;
		const changes = commands.every(isSettingChange) ? [] : mutationsOf(commands, this.metadata, context);
		if (changes.some(({ kind }) => kind === "rename_column")) {
			// Parts must not wait for two new names of the same column.
			const last = mutations.list.at(-1);
			if (last) await maintenance.waitForMutation(last.version, context);
		}
		const settings = metadata.settings.length > 0 ? old.renew(metadata.settings) : old;
		settings.check(poolTasks(context.engine));
		const policy = policyOf(settings, context.engine.disks);
		if (policy !== store.places.policy) this.#checkPolicy(policy);
		const mutation = changes.length > 0 ? mutations.prepare(changes, metadata) : undefined;
		const commit = async (): Promise<void> => {
			if (policy !== store.places.policy) this.#usePolicy(policy);
			this.metadata = metadata;
			store.schema = new PartSchema(metadata, settings);
			if (mutation) await this.#startMutation(mutation, context, context.settings.number("alter_sync") > 0);
			const window = settings.number("non_replicated_deduplication_window");
			if (window === old.number("non_replicated_deduplication_window")) return;
			if (window !== 0 && store.dateColumn) {
				throw new DbError("BAD_ARGUMENTS", "Deduplication for the current engine in old syntax is not supported");
			}
			store.deduplication.setWindow(window);
		};
		return { commit, cancel: () => mutation && mutations.cancel(mutation) };
	}

	/** Throws if the table cannot go on with other disks. */
	#checkPolicy(policy: StoragePolicy): void {
		const { places, folder } = this.store;
		if (policy.disks.some((disk) => !places.disks.includes(disk) && disk.files.exists(folder))) {
			const message = "New storage policy contain disks which already contain data of a stream with the same name";
			throw new DbError("LOGICAL_ERROR", message);
		}
	}

	#usePolicy(policy: StoragePolicy): void {
		const { store } = this;
		store.places = new PartPlaces(policy, store.folder, (message) => store.log("warning", message));
		for (const { files } of store.places.writable) files.makeFolder(`${store.folder}/detached`);
		this.moves.trigger();
	}

	override alterPartitions(commands: readonly PartitionCommand[], context: QueryContext): Promise<readonly PartitionResult[]> {
		return new PartitionWork(this, context, (id) => {
			const other = context.catalog.get(id);
			context.use(other);
			return other instanceof MergeTreeTable ? other : { engine: other.engine, id: other.id };
		}).run(commands);
	}

	override async check(partition: Partition | undefined, context: QueryContext): Promise<CheckResult[]> {
		const { parts } = this.store;
		const id = partition && partitionIdOf(partition, this.store, context);
		const results: CheckResult[] = [];
		const { active } = parts;
		const release = parts.hold();
		try {
			for (const part of active) if (id === undefined || part.name.partition === id) results.push(await checkOne(part));
		} finally {
			release();
		}
		return results;
	}

	async #startMutation(prepared: PreparedMutation, context: QueryContext, waits: boolean): Promise<void> {
		const { version } = await this.mutations.commit(prepared);
		this.maintenance.trigger();
		if (waits) await this.maintenance.waitForMutation(version, context);
	}

	override startup(): void {
		const { store, maintenance, moves } = this;
		if (store.places.isFixed) return;
		store.clearOldLogs();
		store.clearEmptyParts(() => false);
		store.clearTemporary(0, ["tmp_", "delete_tmp_", "tmp-fetch_"]);
		store.restoreDetached();
		maintenance.start();
		moves.start();
	}

	override async shutdown(): Promise<void> {
		await Promise.all([this.maintenance.stop(), this.moves.stop()]);
		// What was replaced while somebody was reading must not come back with the next start.
		this.store.clearOldParts();
		this.store.close();
	}

	override get isRead(): boolean {
		return this.store.parts.isRead;
	}

	override drop(): void {
		const { places, folder } = this.store;
		for (const { files } of places.writable) files.remove(folder);
	}
}

/** Checks a part against `checksums.txt`, which is written if it is gone. */
async function checkOne(part: DataPart): Promise<CheckResult> {
	const path = String(part.name);
	if (part.inMemory) return { path, passed: true, message: "" };
	const file = `${part.path}/checksums.txt`;
	const isThere = part.files.exists(file);
	try {
		if (!isThere) part.files.write(file, part.content.checksums.write(checksumsCompression));
		part.readers++;
		await finishLater(checkPart(part)).finally(() => part.readers--);
		return { path, passed: true, message: isThere ? "" : "Checksums recounted and written to disk." };
	} catch (error) {
		if (!isThere) part.files.remove(file);
		const { message } = toDbError(error);
		return { path, passed: false, message: isThere ? message : `Check of part finished with error: '${message}'` };
	}
}

function columnSizesOf(parts: readonly DataPart[]): Map<string, ColumnSize> {
	const sizes = new Map<string, { compressed: number; uncompressed: number }>();
	for (const part of parts) {
		for (const { name } of part.columns) {
			// Of compact parts it is not known.
			const { compressed, uncompressed } = part.columnSizes.get(name) ?? { compressed: 0, uncompressed: 0 };
			const sum = sizes.get(name);
			if (!sum) sizes.set(name, { compressed, uncompressed });
			else {
				sum.compressed += compressed;
				sum.uncompressed += uncompressed;
			}
		}
	}
	return sizes;
}
