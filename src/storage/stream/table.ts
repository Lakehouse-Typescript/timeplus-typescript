import type { Header, NameAndType } from "../../common/block.ts";
import { stringToBytes } from "../../common/bstr.ts";
import { type CompressionCodec, codecByName } from "../../common/compression/index.ts";
import { DbError } from "../../common/errors.ts";
import { digest, md5 } from "../../common/hash/digest.ts";
import type { Settings } from "../../common/settings.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { PreparedSets } from "../../interpreter/set.ts";
import type { AlterCommand, Partition, SelectQuery } from "../../parser/index.ts";
import type { PlanStep } from "../../processors/plan.ts";
import { ReadFromPreparedSourceStep } from "../../processors/steps/index.ts";
import { types } from "../../types/index.ts";
import { type Activity, noTraffic, trafficFor } from "../activity.ts";
import { alterName } from "../alter-commands.ts";
import { checkNoDependents } from "../dependent-views.ts";
import type { StoragePolicy } from "../disks/policy.ts";
import { checkFlatDefaults } from "../make-columns.ts";
import { checkPartitionCommands } from "../mergetree/partition-commands.ts";
import type { StorageSettings } from "../mergetree/settings.ts";
import type { MergeTreeTable, PreparedAlter } from "../mergetree/table.ts";
import { ROW_EXISTS } from "../mergetree/virtuals.ts";
import {
	alterTypeOf,
	type CheckResult,
	type CheckViews,
	type MutationCommand,
	type OptimizeRequest,
	type PartitionCommand,
	type PartitionResult,
	type ReadRequest,
	type Sink,
	type StorageSemantic,
	Table,
	type TableChange,
	type TableFeatures,
	type TableId,
	type TableMetadata,
} from "../table.ts";
import { alterRecord, optimizeRecord, truncateRecord } from "./commands.ts";
import type { StreamDefinition } from "./definition.ts";
import { shardsToRead } from "./prune.ts";
import { isKeyed, readStream } from "./read.ts";
import type { SchemaHistory } from "./schemas.ts";
import { type StorageKind, StreamShard } from "./shard.ts";
import type { Sharding } from "./sharding.ts";
import { StreamSink } from "./sink.ts";
import { LogColumns } from "./source.ts";

const reservedColumns = new Set(["_tp_time", "_tp_sn", "_tp_index_time"]);

/** Names the log of a stream in a database that gives its tables no uuid. It has to be the same after a restart. */
function uuidOf(path: string): string {
	const text = Array.from(digest(md5, stringToBytes(path)), (byte) => byte.toString(16).padStart(2, "0")).join("");
	return text.replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
}

/** What `ALTER STREAM` can change. */
const changeable: ReadonlySet<AlterCommand["kind"]> = new Set([
	"add_column",
	"rename_column",
	"modify_setting",
	"modify_ttl",
	"remove_ttl",
	"add_index",
	"drop_index",
	"clear_index",
	"modify_comment",
]);

const changeableSettings = ["logstore_flush_messages", "logstore_flush_ms", "logstore_retention_bytes", "logstore_retention_ms"];

const unsupported = (message: string): DbError => new DbError("NOT_IMPLEMENTED", message);

export interface StreamTableOptions {
	/** Folder of the stream, without a slash at the end. */
	readonly path: string;
	readonly schemas: SchemaHistory;
	readonly context: QueryContext;
	readonly attach: boolean;
	readonly restore?: boolean | undefined;
}

/**
 * A stream: new rows go into the log of a shard, where queries that do not end see them at once. A little later they are moved to
 * parts, which queries over old rows read.
 */
export class StreamTable extends Table {
	readonly engine = "Stream";
	readonly kind: StorageKind;
	readonly shards: readonly StreamShard[];
	readonly schemas: SchemaHistory;
	override readonly activity: Required<Activity> = { since: Date.now(), all: noTraffic(), direct: noTraffic() };
	readonly #semantic: StorageSemantic;
	readonly #sharding: Sharding;
	readonly #version: string | undefined;
	readonly #path: string;
	readonly #context: QueryContext;
	#settings: StorageSettings;

	constructor(id: TableId, definition: StreamDefinition, { path, schemas, context, attach, restore }: StreamTableOptions) {
		super(id, definition.metadata);
		const { settings, semantic, sharding, rules } = definition;
		this.#semantic = semantic;
		this.kind = settings.string("storage_type") as StorageKind;
		this.schemas = schemas;
		this.#settings = settings;
		this.#sharding = sharding;
		this.#version = rules.version;
		this.#path = path;
		this.#context = context;
		const { logs } = context.engine;
		const { kind } = this;
		const uuid = id.uuid ?? uuidOf(path);
		this.shards = Array.from(
			{ length: sharding.count },
			(_, shard) => new StreamShard({ id, shard, path, uuid, definition, kind, schemas, logs, context, attach, restore }),
		);
	}

	/** The parts of all shards. */
	get #storages(): readonly MergeTreeTable[] {
		return this.shards.flatMap(({ storage }) => storage ?? []);
	}

	override get features(): TableFeatures {
		return {
			streaming: true,
			subcolumns: true,
			final: isKeyed(this.semantic),
			prewhere: true,
			partitions: true,
			ttl: true,
			mutations: true,
			settings: true,
			indexForIn: true,
			lightweightDelete: true,
			trivialCount: this.#storages.every(({ features }) => features.trivialCount),
			insertBlocks: "as they come",
		};
	}

	override get semantic(): StorageSemantic {
		return this.#semantic;
	}

	override get lastSequences(): readonly number[] | undefined {
		return this.#semantic === "append" ? this.shards.map(({ committedSn }) => committedSn) : undefined;
	}

	override get dataPath(): string {
		return this.#path;
	}

	override get storagePolicy(): StoragePolicy | undefined {
		return this.#storages[0]?.storagePolicy;
	}

	override get virtuals(): readonly NameAndType[] {
		const { columns } = this.metadata;
		return [
			{ name: "_tp_append_time", type: types.int64 },
			{ name: "_tp_ingest_time", type: types.int64 },
			{ name: "_tp_process_time", type: types.int64 },
			...(columns.has("_tp_sn") ? [] : [{ name: "_tp_sn", type: types.int64 }]),
			{ name: "_tp_shard", type: types.int32 },
			{ name: "_tp_schema_version", type: types.uint16 },
			...(isKeyed(this.semantic) && !columns.has("_tp_delta") ? [{ name: "_tp_delta", type: types.int8 }] : []),
			{ name: ROW_EXISTS, type: types.uint8 },
		];
	}

	override get historicalVirtuals(): readonly NameAndType[] {
		return this.#storages[0]?.virtuals ?? this.virtuals;
	}

	override async read(request: ReadRequest): Promise<PlanStep> {
		const { id, metadata, semantic, schemas, shards, activity } = this;
		const wanted = await shardsToRead(this.#sharding, request);
		const step = readStream({ id, metadata, semantic, version: this.#version, schemas, shards, wanted, activity }, request);
		if (step) return step;
		const { header } = this.#storages[0]?.read(request) ?? new LogColumns(request.columns, metadata.columns);
		return new ReadFromPreparedSourceStep(header, [], { processor: "NullSource", description: "Read from NullSource" });
	}

	/** Only the columns of an `INSERT` are written down. The others get their defaults when they are read. */
	override leavesOutColumns(settings: Settings): boolean {
		return settings.bool("enable_light_ingest");
	}

	get #codec(): CompressionCodec | undefined {
		const name = this.#settings.string("logstore_codec");
		return name === "none" || name === "" ? undefined : codecByName(name);
	}

	override write(context: QueryContext, given?: readonly string[]): Sink {
		const { shards, schemas } = this;
		const { physical } = this.metadata.columns;
		const names = new Set(given);
		if (!given || !this.leavesOutColumns(context.settings)) {
			for (const { name } of physical) if (name !== "_tp_sn") names.add(name);
			names.delete("_tp_sn");
		} else if (!context.settings.bool("insert_allow_materialized_columns")) {
			const computed = physical.find(({ name, defaultKind }) => names.has(name) && defaultKind === "materialized");
			if (computed) {
				throw new DbError("ILLEGAL_COLUMN", `Cannot insert column ${computed.name}, because it is MATERIALIZED column.`);
			}
		}
		if (shards.length > 1 && !this.#sharding.isRandom) for (const { name } of this.#sharding.required) names.add(name);
		return new StreamSink({
			context,
			traffic: trafficFor(this.activity, context),
			shards,
			sharding: this.#sharding,
			schema: this.#physicalHeader(this.metadata),
			version: schemas.version,
			header: physical.filter(({ name }) => names.has(name)).map(({ name, type }) => ({ name, type })),
			codec: this.#codec,
			mostEntryBytes: shards[0]!.log.options.maxEntrySize,
		});
	}

	#physicalHeader({ columns }: TableMetadata): Header {
		return columns.physical.map(({ name, type }) => ({ name, type }));
	}

	/** Rows that a query may not see, since a newer one has the same key, are not told apart. */
	#hidesRows(settings: Settings): boolean {
		return this.semantic !== "append" && settings.bool("compact_kv_stream");
	}

	/** Rows that are in parts already. */
	override totalRows(settings: Settings): number | undefined {
		if (this.#hidesRows(settings)) return undefined;
		return this.#storages.reduce((sum, storage) => sum + storage.totalRows(), 0);
	}

	override async totalRowsByPartition(query: SelectQuery, sets: PreparedSets, context: QueryContext): Promise<number | undefined> {
		if (this.#hidesRows(context.settings)) return undefined;
		let total = 0;
		for (const storage of this.#storages) {
			const rows = await storage.totalRowsByPartition(query, sets, context);
			if (rows === undefined) return undefined;
			total += rows;
		}
		return total;
	}

	override totalBytes(): number {
		return this.#storages.reduce((sum, storage) => sum + storage.totalBytes(), 0);
	}

	/** True if `table(…)` does not give all rows yet. */
	get isBehind(): boolean {
		return this.shards.some((shard) => shard.isBehind);
	}

	/** Moves all rows that are in the log now to the parts. */
	async flush(): Promise<void> {
		await Promise.all(this.shards.map((shard) => shard.flush()));
	}

	/** Lets each shard carry out a statement after the rows that it has now. */
	async #command(record: Uint8Array, waits: boolean): Promise<void> {
		for (const shard of this.shards) shard.append(record, 0);
		const done = this.flush();
		if (waits) await done;
		else done.catch((error) => this.#context.engine.log("error", "Stream", String(error)));
	}

	override truncate(): Promise<void> {
		return this.#command(truncateRecord(this.id), true);
	}

	override async optimize(request: OptimizeRequest): Promise<boolean> {
		await this.#command(optimizeRecord(this.id, request), true);
		return true;
	}

	override async mutate(commands: readonly MutationCommand[], context: QueryContext): Promise<void> {
		const { engine } = this;
		const names = commands.map(alterTypeOf);
		if (commands.length !== 1) {
			throw unsupported(`Multi alter commands are not supported for ${engine} storage engine. Alter commands=${names.join(", ")}`);
		}
		const [command] = commands;
		if (command!.kind !== "update" && command!.kind !== "materialize_index") {
			throw unsupported(`Mutation command=${names[0]} is not supported by ${engine} storage engine.`);
		}
		await this.#storages[0]?.checkMutation(commands, context);
		await this.#command(alterRecord(this.id, command!), context.settings.number("mutations_sync") > 0);
	}

	override async alterPartitions(commands: readonly PartitionCommand[], context: QueryContext): Promise<readonly PartitionResult[]> {
		const store = this.shards[0]?.storage?.store;
		if (store) checkPartitionCommands(commands, store, context);
		for (const command of commands) {
			if (command.kind === "drop_partition") continue;
			throw unsupported(`Unsupported ${command.kind.toUpperCase()} type`);
		}
		for (const command of commands) await this.#command(alterRecord(this.id, command), true);
		return [];
	}

	override async checkAlter(commands: readonly AlterCommand[], context: QueryContext, checkViews: CheckViews): Promise<void> {
		const { engine } = this;
		const [{ kind }] = commands as [AlterCommand];
		if (commands.some((command) => command.kind !== kind)) {
			const names = commands.map(alterTypeOf).join(", ");
			throw unsupported(`Multi different alter commands are not supported for ${engine} storage engine. Alter commands=[${names}]`);
		}
		if (commands.length > 1 && kind !== "add_column") {
			throw unsupported(`Multi ${alterTypeOf(commands[0]!)} alter commands are not supported for ${engine} storage engine`);
		}
		for (const command of commands) {
			if (command.kind === "rename_column") {
				checkNoDependents(this, context);
				const name = alterName(command.name);
				if (reservedColumns.has(name)) throw unsupported(`Cannot rename reserved column '${name}' in ${engine} storage engine`);
			}
			if (!changeable.has(command.kind)) {
				throw unsupported(`Alter command of type '${alterTypeOf(command)}' is not supported by storage ${engine}`);
			}
			for (const { name } of command.kind === "modify_setting" ? command.settings : []) {
				if (changeableSettings.includes(name)) continue;
				throw unsupported(`Modify setting ${name} is not supported, only ${changeableSettings.join(", ")} settings can be modified`);
			}
		}
		await this.#storages[0]?.checkAlter(commands, context, checkViews);
	}

	/** Does something to the parts of all shards while none of them gets new rows. */
	#changeAll(work: () => Promise<void>, from = 0): Promise<void> {
		const shard = this.shards[from];
		return shard ? shard.change(() => this.#changeAll(work, from + 1)) : work();
	}

	override async alter({ commands, metadata, save }: TableChange, context: QueryContext): Promise<void> {
		if (commands.some(({ kind }) => kind !== "clear_index")) {
			const failed = (error: unknown): unknown => {
				if (!(error instanceof DbError)) return error;
				const { code } = error;
				const { database, name, uuid } = this.id;
				const what = `Failed to update stream: stream={ns=${database} name=${name} id=${uuid}}`;
				return new DbError(code, `Failed to update ${name}, error=error_code=${code} error_message='${what}'`);
			};
			try {
				await checkFlatDefaults(metadata.columns, context);
			} catch (error) {
				throw failed(error);
			}
			await this.#changeAll(async () => {
				const prepared: PreparedAlter[] = [];
				try {
					for (const storage of this.#storages) {
						prepared.push(await storage.prepareAlter({ commands, metadata: { ...metadata, version: 0 } }, context));
					}
					await save();
				} catch (error) {
					for (const { cancel } of prepared) cancel();
					throw failed(error);
				}
				for (const { commit } of prepared) {
					await commit().catch((error) => {
						throw failed(error);
					});
				}
				const renames = commands.flatMap((command) =>
					command.kind === "rename_column" ? [{ from: alterName(command.name), to: alterName(command.to) }] : [],
				);
				this.schemas.change(metadata.version, this.#physicalHeader(metadata), renames);
				this.metadata = metadata;
				this.#settings = this.#settings.renew(metadata.settings);
				for (const shard of this.shards) shard.configure(this.#settings);
			});
		}
		for (const command of commands) {
			if (command.kind === "drop_index" || command.kind === "clear_index") await this.#command(alterRecord(this.id, command), true);
		}
	}

	override async startup(): Promise<void> {
		for (const shard of this.shards) await shard.startup();
	}

	override async shutdown(isDropped = false): Promise<void> {
		for (const shard of this.shards) await shard.shutdown(isDropped);
	}

	override get isRead(): boolean {
		return this.#storages.some((storage) => storage.isRead);
	}

	override drop(): void {
		for (const shard of this.shards) shard.drop();
		this.#context.engine.files.remove(this.#path);
		for (const { files, isFixed } of this.storagePolicy?.disks ?? []) if (!isFixed) files.remove(this.#path);
	}

	override async check(partition: Partition | undefined, context: QueryContext): Promise<CheckResult[]> {
		const results: CheckResult[] = [];
		for (const storage of this.#storages) results.push(...(await storage.check(partition, context)));
		return results;
	}

	override rename(id: TableId): void {
		super.rename(id);
		for (const shard of this.shards) shard.rename(id);
	}
}
