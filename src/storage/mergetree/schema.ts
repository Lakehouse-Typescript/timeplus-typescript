import type { Header } from "../../common/block.ts";
import type { ActionsDag } from "../../interpreter/actions.ts";
import type { DataType } from "../../types/index.ts";
import type { KeyDescription, ProjectionDescription, TableMetadata } from "../table.ts";
import { makeSkipIndex, type SkipIndex } from "./indexes/index.ts";
import type { StorageSettings } from "./settings.ts";

const headerOf = (key: KeyDescription | undefined): Header => key?.names.map((name, i) => ({ name, type: key.types[i]! })) ?? [];

/** What parts need to know about the table that they belong to. Made anew for each change of its definition. */
export class PartSchema {
	readonly metadata: TableMetadata;
	readonly settings: StorageSettings;
	readonly primaryKey: Header;
	readonly sortingKey: Header;
	/** Columns that the partition key is made of. Their ranges are kept for each part. */
	readonly partitionColumns: Header;
	readonly partitionTypes: readonly DataType[];
	readonly indexes: readonly SkipIndex[];
	readonly #projections = new Map<string, PartSchema>();

	constructor(metadata: TableMetadata, settings: StorageSettings) {
		this.metadata = metadata;
		this.settings = settings;
		this.primaryKey = headerOf(metadata.primaryKey ?? metadata.sortingKey);
		this.sortingKey = headerOf(metadata.sortingKey);
		this.partitionTypes = metadata.partitionKey?.types ?? [];
		this.partitionColumns = this.partitionTypes.length === 0 ? [] : metadata.partitionKey!.actions.required;
		this.indexes = (metadata.indexes ?? []).map(makeSkipIndex);
	}

	/** Projections with files of their own. */
	get projections(): readonly ProjectionDescription[] {
		return this.metadata.projections?.filter(({ implicit }) => !implicit) ?? [];
	}

	/** The definition of the part inside of a part that has a projection. */
	projection(projection: ProjectionDescription): PartSchema {
		let schema = this.#projections.get(projection.name);
		if (!schema) {
			schema = new PartSchema(projection.metadata, this.settings);
			this.#projections.set(projection.name, schema);
		}
		return schema;
	}

	/**
	 * Which of the keys is the version of a row, or -1. Proton takes the place of the version among all columns for one among the keys.
	 * The columns that the keys, and `indexes`, are made of come first there, in the order of the table.
	 */
	versionKey(version: string | undefined, indexes: readonly SkipIndex[] = []): number {
		const { sortingKey, columns } = this.metadata;
		const graphs = [sortingKey?.actions, ...indexes.map(({ description }) => description.actions)];
		const needed = new Set(graphs.flatMap((graph) => graph?.requiredNames ?? []));
		return columns.physical.filter(({ name }) => needed.has(name)).findIndex(({ name }) => name === version);
	}

	/** Graphs for the columns that blocks need besides those of the table: keys and what indexes are about. */
	keyActions(indexes: readonly SkipIndex[] = this.indexes): ActionsDag[] {
		const { sortingKey, primaryKey } = this.metadata;
		const graphs = [sortingKey?.actions, primaryKey?.actions, ...indexes.map(({ description }) => description.actions)];
		return [...new Set(graphs.filter((graph) => graph !== undefined))];
	}
}
