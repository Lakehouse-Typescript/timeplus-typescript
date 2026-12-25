import type { NameAndType } from "../../common/block.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { PlanStep } from "../../processors/plan.ts";
import { type ColumnSize, type ReadRequest, type Sink, Table, type TableFeatures, type TableId } from "../table.ts";
import type { MergeTreeDefinition } from "./definition.ts";
import { InsertSink } from "./insert-sink.ts";
import type { DataPart } from "./part.ts";
import { PartStore } from "./part-store.ts";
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

/** How many merges and mutations can run at once. */
export const poolTasks = 32;

/** A table of the MergeTree family: rows in the order of a key, in parts that are merged in the background. */
export class MergeTreeTable extends Table {
	readonly engine: string;
	readonly store: PartStore;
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
		return new InsertSink(this.store, context, () => {});
	}

	override totalRows(): number {
		return this.store.parts.rows;
	}

	override totalBytes(): number {
		return this.store.parts.bytes;
	}

	override truncate(): void {
		const { store } = this;
		store.dropParts(store.parts.active);
		store.clearOldParts();
		store.clearEmptyParts(() => false);
	}

	override shutdown(): void {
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
