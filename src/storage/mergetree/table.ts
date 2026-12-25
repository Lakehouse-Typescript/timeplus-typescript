import type { NameAndType } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { PlanStep } from "../../processors/plan.ts";
import { type ColumnSize, type OptimizeRequest, type ReadRequest, type Sink, Table, type TableFeatures, type TableId } from "../table.ts";
import type { MergeTreeDefinition } from "./definition.ts";
import { InsertSink } from "./insert-sink.ts";
import { Maintenance } from "./maintenance.ts";
import { MutationQueue } from "./mutation-queue.ts";
import type { DataPart } from "./part.ts";
import { PartStore } from "./part-store.ts";
import { partitionIdOf } from "./partition-commands.ts";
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
}

/** A table of the MergeTree family: rows in the order of a key, in parts that are merged in the background. */
export class MergeTreeTable extends Table {
	readonly engine: string;
	readonly store: PartStore;
	readonly mutations: MutationQueue;
	readonly maintenance: Maintenance;
	readonly #sizes = new WeakMap<readonly DataPart[], ReadonlyMap<string, ColumnSize>>();

	constructor(id: TableId, { metadata, settings, rules, dateColumn }: MergeTreeDefinition, options: MergeTreeTableOptions) {
		super(id, metadata);
		const { path, context, attach, restore } = options;
		this.engine = options.engine;
		this.store = new PartStore({
			folder: path,
			schema: new PartSchema(metadata, settings),
			rules,
			dateColumn,
			engine: context.engine,
			name: () => `${this.id.database}.${this.id.name}`,
			attach,
			restore,
		});
		this.mutations = new MutationQueue(this.store);
		this.maintenance = new Maintenance({
			store: this.store,
			mutations: this.mutations,
			mutate: () => Promise.reject(new DbError("NOT_IMPLEMENTED", "Mutations")),
		});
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
		return new ReadFromMergeTree({ name, schema, columns: this.metadata.columns, rules, parts: parts.active }, request);
	}

	override async write(context: QueryContext): Promise<Sink> {
		await this.store.checkPartCount(context);
		return new InsertSink(this.store, context, () => this.maintenance.trigger());
	}

	override totalRows(): number {
		return this.store.parts.rows;
	}

	override totalBytes(): number {
		return this.store.parts.bytes;
	}

	override async truncate(): Promise<void> {
		const { store, maintenance } = this;
		const release = await maintenance.stopMergesAndWait();
		try {
			store.dropParts(store.parts.active);
		} finally {
			release();
		}
		this.mutations.clearDone(0);
		store.clearOldParts();
		store.clearEmptyParts(maintenance.isBusy);
	}

	override async optimize(request: OptimizeRequest, context: QueryContext): Promise<boolean> {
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

	override startup(): void {
		const { store, maintenance } = this;
		store.clearEmptyParts(() => false);
		store.clearTemporary(0, ["tmp_", "delete_tmp_", "tmp-fetch_"]);
		maintenance.start();
	}

	override async shutdown(): Promise<void> {
		await this.maintenance.stop();
		this.store.deduplication.close();
	}

	override drop(): void {
		this.store.files.remove(this.store.folder);
	}
}

function columnSizesOf(parts: readonly DataPart[]): Map<string, ColumnSize> {
	const sizes = new Map<string, { compressed: number; uncompressed: number }>();
	for (const part of parts) {
		for (const [name, { compressed, uncompressed }] of part.columnSizes) {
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
