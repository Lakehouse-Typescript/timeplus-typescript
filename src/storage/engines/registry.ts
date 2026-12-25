import { DbError } from "../../common/errors.ts";
import { findHints, hintsSuffix } from "../../common/hints.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { CreateQuery, Expression, StorageDefinition } from "../../parser/ast.ts";
import { type DataType, isArray, isLowCardinality, isNullable } from "../../types/index.ts";
import type { ColumnsDescription } from "../columns.ts";
import type { Table, TableId } from "../table.ts";
import { isMaterializedView } from "../view-kinds.ts";

/** What an engine is made with. */
export interface EngineArguments {
	readonly engine: string;
	/** Arguments of the engine. The engine may put values in the place of expressions, and the table is saved with them. */
	readonly args: Expression[];
	/** `ORDER BY`, `SETTINGS` and so on. The engine may fill in what was left out. */
	readonly storage: StorageDefinition | undefined;
	readonly query: CreateQuery;
	readonly id: TableId;
	/** Folder for the data, without a slash at the end. */
	readonly path: string;
	readonly columns: ColumnsDescription;
	/** Of the query that creates the table, or of the engine itself while it starts. */
	readonly context: QueryContext;
	/** The table was there before. */
	readonly attach: boolean;
	/** Load the table even if some of its data is broken. */
	readonly restore?: boolean;
}

/** What an engine can do, as in `system.table_engines`. */
export interface EngineFeatures {
	readonly settings?: boolean;
	readonly skippingIndices?: boolean;
	readonly projections?: boolean;
	readonly sortOrder?: boolean;
	readonly ttl?: boolean;
	readonly replication?: boolean;
	readonly deduplication?: boolean;
	readonly parallelInsert?: boolean;
	/** Can find out the columns from the data. */
	readonly schemaInference?: boolean;
	/** The engine has a setting of this name, so that it does not belong to the query. */
	hasSetting?(name: string): boolean;
}

export interface TableEngine {
	readonly name: string;
	readonly features: EngineFeatures;
	create(args: EngineArguments): Table | Promise<Table>;
}

/** Proton's order of names, for lists. */
const order = [
	"GenerateRandom",
	"ExternalStream",
	"ExternalTable",
	"Stream",
	"Join",
	"Set",
	"File",
	"Memory",
	"Executable",
	"Dictionary",
	"ReplacingMergeTree",
	"Distributed",
	"Buffer",
	"ExecutablePool",
	"View",
	"URL",
	"MongoDB",
	"Null",
	"CollapsingMergeTree",
	"MaterializedView",
	"VersionedCollapsingMergeTree",
	"Random",
	"MergeTree",
];

const engines = new Map<string, TableEngine>();

export function registerTableEngine(name: string, engine: Omit<TableEngine, "name">): void {
	engines.set(name, { name, ...engine });
}

export function findTableEngine(name: string): TableEngine | undefined {
	return engines.get(name);
}

/** All engines, in the order of `system.table_engines`. */
export function tableEngines(): TableEngine[] {
	const place = (name: string): number => (order.indexOf(name) + order.length + 1) % (order.length + 1);
	return [...engines.values()].sort((a, b) => place(a.name) - place(b.name));
}

type Feature = Exclude<keyof EngineFeatures, "hasSetting">;

function checkFeature(engine: TableEngine, feature: Feature, description: string): void {
	if (engine.features[feature]) return;
	const others = tableEngines().filter(({ features }) => features[feature]);
	throw new DbError(
		"BAD_ARGUMENTS",
		`Engine ${engine.name} doesn't support ${description}. Currently only the following engines have support for the feature: [${others.map(({ name }) => name).join(", ")}]`,
	);
}

/** Name of the engine that a statement asks for. */
function engineNameOf({ object, storage }: CreateQuery): string {
	const forbidEngine = (what: string): void => {
		if (storage?.engine) throw new DbError("INCORRECT_QUERY", `Specifying ENGINE is not allowed for a ${what}`);
	};
	switch (object) {
		case "view":
			forbidEngine("View");
			return "View";
		case "dictionary":
			forbidEngine("Dictionary");
			return "Dictionary";
		case "random_stream":
			return "Random";
		case "null_stream":
			return "Null";
		case "materialized_view":
		case "scheduled_materialized_view":
			return "MaterializedView";
	}
	const engine = storage?.engine;
	if (!engine) throw new DbError("ENGINE_REQUIRED", "Incorrect CREATE query: ENGINE required");
	if (engine.parameters) {
		throw new DbError("FUNCTION_CANNOT_HAVE_PARAMETERS", "Engine definition cannot take the form of a parametric function");
	}
	if (engine.name === "View") {
		const message = "Direct creation of tables with ENGINE View is not supported, use CREATE VIEW statement";
		throw new DbError("INCORRECT_QUERY", message);
	}
	return engine.name;
}

/** Some types are only for values in the middle of a query. */
function canBeStored(type: DataType): boolean {
	if (isArray(type) || isNullable(type) || isLowCardinality(type)) return canBeStored(type.nested);
	return !["nothing", "interval", "function", "set"].includes(type.id);
}

/** What is no plain stream has an engine of its own, and what is written behind `ENGINE` does not matter. */
const ownEngines = new Set<CreateQuery["object"]>(["view", "dictionary", "random_stream", "null_stream"]);

/** Makes the table that a `CREATE` or `ATTACH` describes. */
export function createTable(args: Omit<EngineArguments, "engine" | "args" | "storage">): Table | Promise<Table> {
	const { query, columns } = args;
	const { storage, columns: definition } = query;
	const name = engineNameOf(query);
	const isView = isMaterializedView(query.object);
	const isPlain = !isView && !ownEngines.has(query.object);
	if (isPlain || isView) {
		for (const { type } of columns) {
			if (canBeStored(type)) continue;
			throw new DbError("DATA_TYPE_CANNOT_BE_USED_IN_STREAMS", `Data type ${type.name} cannot be used in streams`);
		}
	}
	const engine = engines.get(name);
	if (!engine) {
		const names = tableEngines().map((one) => one.name);
		throw new DbError("UNKNOWN_STORAGE", `Unknown engine ${name}${hintsSuffix(findHints(name, names, 1))}`);
	}
	if (isPlain) {
		if (storage?.settings) checkFeature(engine, "settings", "SETTINGS clause");
		if (storage?.partitionBy || storage?.primaryKey || storage?.orderBy || storage?.sampleBy) {
			checkFeature(engine, "sortOrder", "PARTITION_BY, PRIMARY_KEY, ORDER_BY or SAMPLE_BY clauses");
		}
		if (storage?.ttl || columns.all.some(({ ttl }) => ttl)) checkFeature(engine, "ttl", "TTL clause");
		if (definition?.indices?.length) checkFeature(engine, "skippingIndices", "skipping indices");
		if (definition?.projections?.length) checkFeature(engine, "projections", "projections");
	}
	return engine.create({ ...args, engine: name, args: (isPlain && storage?.engine?.args) || [], storage });
}
