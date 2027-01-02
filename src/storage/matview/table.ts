import type { NameAndType } from "../../common/block.ts";
import { DbError, toDbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { fetchTables } from "../../interpreter/fetch-tables.ts";
import type { Stage } from "../../interpreter/query.ts";
import type { PreparedSets } from "../../interpreter/set.ts";
import type { AlterCommand, SelectQuery, SelectUnion, TableExpression } from "../../parser/ast.ts";
import { walk } from "../../parser/index.ts";
import type { PlanStep } from "../../processors/plan.ts";
import { viewQueryId } from "../../streaming/checkpoints/index.ts";
import type { Activity } from "../activity.ts";
import { ColumnsDescription } from "../columns.ts";
import type { StoragePolicy } from "../disks/policy.ts";
import type { StreamTable } from "../stream/table.ts";
import {
	alterTypeOf,
	type CheckViews,
	type ColumnSize,
	type ControlAction,
	nameOf,
	type OptimizeRequest,
	type ReadRequest,
	type Sink,
	type StorageSemantic,
	type StreamFacts,
	Table,
	type TableChange,
	type TableFeatures,
	type TableId,
	type TableMetadata,
} from "../table.ts";
import { type PipelineOwner, ViewPipeline } from "./pipeline.ts";

const unsupported = (message: string): DbError => new DbError("UNSUPPORTED", message);
const notImplemented = (message: string): DbError => new DbError("NOT_IMPLEMENTED", message);

/** Settings of the query that can be changed while the view is there. */
const changeable = ["checkpoint_interval", "dlq_consecutive_failures_limit", "dlq_max_message_batch_size", "enable_dlq", "pause_on_start"];
const resettable = ["checkpoint_interval", "pause_on_start"];

export interface MaterializedViewOptions {
	readonly context: QueryContext;
	readonly attach: boolean;
	/** The table that takes the rows: a stream of its own, or the name of another one. */
	readonly target: StreamTable | { readonly database: string; readonly name: string };
}

/** A query that never ends, and whose rows are written into a table. Reading the view means reading that table. */
export class MaterializedViewTable extends Table implements PipelineOwner {
	readonly engine = "MaterializedView";
	/** The stream that belongs to the view, unless the rows go into another table. */
	readonly inner: StreamTable | undefined;
	readonly pipeline: ViewPipeline;
	override readonly activity: Activity;
	readonly #targetName: { readonly database: string; readonly name: string } | undefined;
	readonly #context: QueryContext;
	readonly #isNew: boolean;
	#isStarted = false;

	constructor(id: TableId, metadata: TableMetadata, { context, attach, target }: MaterializedViewOptions) {
		super(id, metadata);
		if (target instanceof Table) this.inner = target;
		else this.#targetName = target;
		this.#context = context;
		this.#isNew = !attach;
		this.pipeline = new ViewPipeline(context.engine, this);
		this.activity = { since: Date.now(), all: this.pipeline.traffic };
	}

	get select(): SelectUnion {
		return this.metadata.select!;
	}

	get hasInner(): boolean {
		return this.inner !== undefined;
	}

	/** True once the view can be read. */
	override get isReady(): boolean {
		return this.#isStarted && this.#found !== undefined;
	}

	get #found(): Table | undefined {
		return this.inner ?? this.#context.engine.catalog.find(this.#targetName!);
	}

	target(): Table {
		const { id } = this;
		const found = this.#found;
		if (found) return found;
		throw new DbError("RESOURCE_NOT_INITED", `The target stream of '${nameOf(id)}' is not ready`);
	}

	async checkSources(context: QueryContext): Promise<void> {
		const { catalog } = context;
		const [target, database] = [this.#targetName?.name, this.#targetName?.database];
		await fetchTables([this.select, { table: target, database }], context);
		const missing = new Set<string>();
		walk(this.select, (node) => {
			if (node.kind !== "table_expression") return undefined;
			const [name, database] = (node as TableExpression).table?.parts.toReversed() ?? [];
			if (name === undefined || database === undefined) return undefined;
			const table = catalog.find({ database, name });
			if (!table?.isReady) missing.add(`${database}.${name}`);
			return undefined;
		});
		if (!this.#found?.isReady) missing.add(`${this.#targetName!.database}.${this.#targetName!.name}`);
		if (missing.size === 0) return;
		throw new DbError("RESOURCE_NOT_INITED", `The dependencies '${[...missing].join(", ")}' are not ready yet`);
	}

	// Reading means reading the target.

	override get features(): TableFeatures {
		return { ...(this.#found?.features ?? { streaming: true }), partitions: false, lightweightDelete: false, deletes: false };
	}

	override get virtuals(): readonly NameAndType[] {
		return this.#found?.virtuals ?? [];
	}

	override get historicalVirtuals(): readonly NameAndType[] {
		return this.#found?.historicalVirtuals ?? [];
	}

	override get semantic(): StorageSemantic {
		return this.#found?.semantic ?? "append";
	}

	override get dataPath(): string | undefined {
		return this.inner?.dataPath;
	}

	override get storagePolicy(): StoragePolicy | undefined {
		return this.inner?.storagePolicy;
	}

	override get queryMetadata(): TableMetadata {
		return this.target().queryMetadata;
	}

	override facts(context: QueryContext): StreamFacts | Promise<StreamFacts> {
		return this.target().facts(context);
	}

	override get lastSequences(): readonly number[] | undefined {
		return this.target().lastSequences;
	}

	override get origin(): Table | SelectUnion {
		return this.target().origin;
	}

	override needsFinal(columns: readonly string[]): boolean {
		return this.target().needsFinal(columns);
	}

	override get prewhereColumns(): ReadonlySet<string> | undefined {
		return this.#found?.prewhereColumns;
	}

	override columnSizes(): ReadonlyMap<string, ColumnSize> {
		return this.#found?.columnSizes() ?? new Map();
	}

	override get preferredColumn(): string | undefined {
		return this.#found?.preferredColumn;
	}

	override read(request: ReadRequest): PlanStep | Promise<PlanStep> {
		const target = this.target();
		request.context.use(target);
		return target.read(request);
	}

	override totalRows(settings: QueryContext["settings"]): number | undefined {
		return this.#found?.totalRows(settings);
	}

	override async totalRowsByPartition(query: SelectQuery, sets: PreparedSets, context: QueryContext): Promise<number | undefined> {
		return this.target().totalRowsByPartition(query, sets, context);
	}

	override stage(wanted: Stage, query: SelectQuery, context: QueryContext): Stage {
		return this.target().stage(wanted, query, context);
	}

	override totalBytes(settings: QueryContext["settings"]): number | undefined {
		return this.#found?.totalBytes(settings);
	}

	// Changes of the rows.

	override leavesOutColumns(settings: QueryContext["settings"]): boolean {
		return this.inner?.leavesOutColumns(settings) ?? false;
	}

	override write(context: QueryContext, columns?: readonly string[]): Sink {
		const start = `INSERT INTO materialized view ${nameOf(this.id)}`;
		if (!context.settings.bool("allow_insert_into_materialized_view")) throw unsupported(`${start} is not supported`);
		if (!this.inner) throw unsupported(`${start} with target stream is not supported`);
		return this.inner.write(context, columns);
	}

	override optimize(request: OptimizeRequest): Promise<boolean> {
		if (this.inner) return this.inner.optimize(request);
		throw unsupported("Invoke optimize command on target stream / table of the Materialized View");
	}

	// Changes of the definition.

	override async checkAlter(commands: readonly AlterCommand[], context: QueryContext, checkViews: CheckViews): Promise<void> {
		if (commands.length > 1) {
			const names = commands.map(alterTypeOf).join(", ");
			throw notImplemented(`Multi alter commands are not supported for ${this.engine} storage engine. Alter commands=${names}`);
		}
		const command = commands[0]!;
		switch (command.kind) {
			case "modify_comment":
				return;
			case "modify_query":
				return this.#checkQuery(command.select);
			case "modify_query_setting": {
				const wrong = command.settings.find(({ name }) => !changeable.includes(name));
				if (!wrong) return;
				throw notImplemented(`Modify setting ${wrong.name} is not supported, only ${changeable.join(", ")} settings can be modified`);
			}
			case "reset_query_setting": {
				const wrong = command.names.find((name) => !resettable.includes(name));
				if (wrong === undefined) return;
				throw notImplemented(`Reset setting ${wrong} is not supported`);
			}
			case "modify_setting":
			case "reset_setting":
			case "modify_ttl":
			case "remove_ttl":
				if (this.inner) return this.inner.checkAlter(commands, context, checkViews);
				throw notImplemented(
					"Materialized view with provided target stream can't be altered its settings or TTL. Update the settings or TTL on target stream directly",
				);
			default:
				throw notImplemented("Only Materialized View's settings, table TTL, query settings and comment can be altered.");
		}
	}

	/** The states of the query must fit the new one, unless that can do without them. */
	async #checkQuery(select: SelectUnion): Promise<void> {
		const next = await this.pipeline.describe(select);
		if (next.isConsistentWithoutCheckpoint) return;
		const { statefulNames } = await this.pipeline.describe(this.select);
		if (next.statefulNames.join() === statefulNames.join()) return;
		throw unsupported("The new query of the Materialized View changed the stateful processors which is incompatible with existing query");
	}

	/** Without a stream of its own the view has the columns that its query gives. */
	async #withColumnsOf(metadata: TableMetadata): Promise<TableMetadata> {
		const { header } = await this.pipeline.describe(metadata.select!);
		const given = ColumnsDescription.of(header);
		const reserved = metadata.columns.all.filter(({ name }) => name.startsWith("_tp_") && !given.has(name));
		return { ...metadata, columns: new ColumnsDescription([...given, ...reserved]) };
	}

	override async alter(change: TableChange, context: QueryContext): Promise<void> {
		const { commands, metadata, save } = change;
		const [{ kind }] = commands as [AlterCommand];
		const isInner = kind === "modify_setting" || kind === "reset_setting" || kind === "modify_ttl" || kind === "remove_ttl";
		if (isInner) {
			const { select: _, ...own } = metadata;
			await this.inner!.alter({ commands, metadata: own, save }, context);
			this.metadata = metadata;
			return;
		}
		await save();
		this.metadata = kind === "modify_query" && !this.inner ? await this.#withColumnsOf(metadata) : metadata;
		this.inner?.schemas.change(
			metadata.version,
			metadata.columns.physical.map(({ name, type }) => ({ name, type })),
		);
		if (kind === "modify_query") {
			try {
				await this.pipeline.restart();
			} catch (error) {
				// The definition has changed already: the new query runs from the next start on.
				this.#context.engine.log("error", nameOf(this.id), `Cannot restart after a change of the query: ${toDbError(error).message}`);
			}
		} else if (kind === "modify_query_setting" || kind === "reset_query_setting") this.pipeline.configure();
	}

	override async control(action: ControlAction, { permanent = false }: { readonly permanent?: boolean }): Promise<void> {
		const { pipeline } = this;
		const name = nameOf(this.id);
		try {
			if (action === "pause") await pipeline.pause();
			else if (action === "resume") pipeline.resume();
			else if (action === "abort") await pipeline.abort();
			else if (action === "recover") await pipeline.recover();
		} catch (error) {
			const { codeName } = toDbError(error);
			const verb = action.toUpperCase();
			throw new DbError(
				codeName,
				`Failed to ${verb} MATERIALIZED VIEW '${name}' ${permanent ? " PERMANENT" : ""} : Failed to ${action} materialized view ${name}`,
			);
		}
	}

	override async startup(): Promise<void> {
		await this.inner?.startup();
		this.#isStarted = true;
		if (!this.#isNew) {
			this.pipeline.attach();
			return;
		}
		try {
			await this.pipeline.create();
		} catch (error) {
			await this.shutdown(true);
			const { codeName } = toDbError(error);
			throw new DbError(codeName, `Failed to create stream '${nameOf(this.id)}', error= ${toDbError(error).display()},`);
		}
	}

	override async shutdown(isDropped = false): Promise<void> {
		await this.pipeline.stop();
		await this.inner?.shutdown(isDropped);
	}

	override get isRead(): boolean {
		return this.inner?.isRead ?? false;
	}

	override drop(): void {
		this.#context.engine.checkpoints.remove(viewQueryId(this.id));
		this.inner?.drop();
	}

	override rename(id: TableId): void {
		super.rename(id);
		this.inner?.rename(id);
	}
}

/** Throws if a new view cannot write into a table. */
export function checkTarget(id: TableId, target: { readonly database: string; readonly name: string }, { engine }: QueryContext): void {
	if (target.database === id.database && target.name === id.name) {
		throw new DbError("BAD_ARGUMENTS", `Materialized view ${nameOf(id)} cannot point to itself`);
	}
	if (!engine.catalog.find(target)) throw new DbError("UNKNOWN_STREAM", `Target stream is not found ${nameOf(target)}`);
}
