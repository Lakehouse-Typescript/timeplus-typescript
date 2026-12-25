import { DbError, toDbError } from "../../common/errors.ts";
import { evaluateLiteral } from "../../interpreter/constant.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { call } from "../../interpreter/tree.ts";
import { type ColumnsDefinition, cloneNode, type Expression, type SettingChange, type StorageDefinition } from "../../parser/index.ts";
import { isFloat } from "../../types/index.ts";
import type { ColumnsDescription } from "../columns.ts";
import { TableDescriber } from "../describe.ts";
import type { Disks } from "../disks/disks.ts";
import type { StoragePolicy } from "../disks/policy.ts";
import type { ConstraintDescription, KeyDescription, TableMetadata, TtlDescription } from "../table.ts";
import { type MergingMode, type MergingRules, ordinaryMerging } from "./merging-rules.ts";
import { StorageSettings } from "./settings.ts";

const help = `

Syntax for the MergeTree table engine:

CREATE STREAM [IF NOT EXISTS] [db.]table_name [ON CLUSTER cluster]
(
    name1 [type1] [DEFAULT|MATERIALIZED|ALIAS expr1] [TTL expr1],
    name2 [type2] [DEFAULT|MATERIALIZED|ALIAS expr2] [TTL expr2],
    ...
    INDEX index_name1 expr1 TYPE type1(...) GRANULARITY value1,
    INDEX index_name2 expr2 TYPE type2(...) GRANULARITY value2
) ENGINE = MergeTree()
ORDER BY expr
[PARTITION BY expr]
[PRIMARY KEY expr]
[SAMPLE BY expr]
[TTL expr [DELETE|TO DISK 'xxx'|TO VOLUME 'xxx'], ...]
[SETTINGS name=value, ...]
`;

const wrongArguments = (text: string): DbError => new DbError("BAD_ARGUMENTS", text);

/** What the engines of the family have besides keys: their mode and the arguments that they take at the end. */
export const mergeTreeEngines: Record<string, { mode: MergingMode; parameters: readonly { name: string; optional?: boolean }[] }> = {
	MergeTree: { mode: "ordinary", parameters: [] },
	CollapsingMergeTree: { mode: "collapsing", parameters: [{ name: "sign column" }] },
	ReplacingMergeTree: { mode: "replacing", parameters: [{ name: "version", optional: true }] },
	VersionedCollapsingMergeTree: { mode: "versioned_collapsing", parameters: [{ name: "sign column" }, { name: "version" }] },
};

const oldParameters = [
	{ name: "name of column with date" },
	{ name: "sampling element of primary key", optional: true },
	{ name: "primary key expression" },
	{ name: "index granularity" },
];

function checkCount(engine: string, count: number, extended: boolean): void {
	const parameters = [...(extended ? [] : oldParameters), ...mergeTreeEngines[engine]!.parameters];
	const least = parameters.filter(({ optional }) => !optional).length;
	const most = parameters.length;
	if (count >= least && count <= most) return;
	let needed = "";
	for (const { name, optional } of parameters) {
		const separator = needed === "" ? "\n" : optional ? ",\n[" : ",\n";
		needed += separator + name + (optional ? "]" : "");
	}
	const wanted = most === 0 ? "no parameters" : `${least === most ? least : `${least} to ${most}`} parameters: ${needed}`;
	const start = extended
		? "With extended storage definition syntax"
		: "ORDER BY or PRIMARY KEY clause is missing. Consider using extended storage definition syntax with ORDER BY or PRIMARY KEY clause. With deprecated old syntax (highly not recommended)";
	throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `${start} storage ${engine} requires ${wanted}${help}`);
}

const nameOf = (node: Expression | undefined): string | undefined => (node?.kind === "identifier" ? node.parts.join(".") : undefined);

/** Puts the values of constant expressions in their place. */
function evaluateArguments(args: Expression[], context: QueryContext): void {
	for (const [i, node] of args.entries()) {
		if (node.kind !== "function" || node.name === "array_cast" || node.name === "tuple_cast") continue;
		try {
			args[i] = { kind: "literal", value: evaluateLiteral(node, context) };
		} catch (error) {
			throw wrongArguments(`Cannot evaluate engine argument ${i}: ${toDbError(error).message} ${help}`);
		}
	}
}

/** Takes the arguments that are about merging from the end of the list. */
function takeRules(engine: string, args: Expression[]): MergingRules {
	const { mode } = mergeTreeEngines[engine]!;
	const take = (what: string): string => {
		const name = nameOf(args.pop());
		if (name === undefined) throw wrongArguments(`${what} column name must be an unquoted string${help}`);
		return name;
	};
	switch (mode) {
		case "ordinary":
			return ordinaryMerging;
		case "collapsing":
			return { mode, sign: take("Sign") };
		case "replacing":
			// A literal would be the granularity of the old syntax.
			return args.length > 0 && args.at(-1)!.kind !== "literal" ? { mode, version: take("Version") } : { mode };
		case "versioned_collapsing": {
			const version = take("Version");
			return { mode, sign: take("Sign"), version };
		}
	}
}

export interface MergeTreeDefinitionInput {
	readonly engine: string;
	readonly args: Expression[];
	readonly storage: StorageDefinition;
	readonly definition?: ColumnsDefinition | undefined;
	readonly columns: ColumnsDescription;
	readonly comment: string;
	readonly attach: boolean;
	readonly context: QueryContext;
	/** Settings that all tables start with, from the configuration of the server. */
	readonly defaults?: readonly SettingChange[] | undefined;
}

export interface MergeTreeDefinition {
	readonly metadata: TableMetadata;
	readonly settings: StorageSettings;
	readonly rules: MergingRules;
	/** Column of the old syntax that rows are partitioned by month of. */
	readonly dateColumn?: string | undefined;
}

export function constraintsOf(definition: ColumnsDefinition | undefined, describer: TableDescriber): ConstraintDescription[] {
	return (definition?.constraints ?? []).map((constraint) => describer.constraint(constraint));
}

/** `TTL` of columns, by name. */
export function columnTtls(columns: ColumnsDescription, describer: TableDescriber): Map<string, TtlDescription> {
	const list = columns.all.filter(({ ttl }) => ttl);
	return new Map(list.map(({ name, ttl }) => [name, describer.columnTtl(ttl!)]));
}

/** Expressions of the clauses about keys. */
export interface TableKeys {
	readonly partition: Expression | undefined;
	readonly order: Expression;
	readonly primary: Expression;
	readonly sample: Expression | undefined;
}

/** The keys that `ORDER BY` and the other clauses of a definition give. */
export function keysOf(storage: StorageDefinition, describer: TableDescriber): TableKeys {
	if (!storage.orderBy && storage.primaryKey) storage.orderBy = cloneNode(storage.primaryKey);
	if (!storage.orderBy) {
		// Mistakes in the partition key come first.
		describer.partitionKey(storage.partitionBy);
		throw wrongArguments(
			"You must provide an ORDER BY or PRIMARY KEY expression in the stream definition. If you don't want this stream to be sorted, use ORDER BY/PRIMARY KEY tuple()",
		);
	}
	return {
		partition: storage.partitionBy,
		order: storage.orderBy,
		primary: storage.primaryKey ?? storage.orderBy,
		sample: storage.sampleBy,
	};
}

export interface TableDescription {
	readonly keys: TableKeys;
	/** A column that rows with the same key are ordered by. */
	readonly additional?: string | undefined;
	readonly storage: StorageDefinition;
	readonly definition: ColumnsDefinition | undefined;
	readonly columns: ColumnsDescription;
	readonly comment: string;
	readonly describer: TableDescriber;
	/** Leave out indexes, projections and `TTL`, which the old syntax does not have. */
	readonly onlyKeys?: boolean;
	readonly version?: number;
}

/** Works out the keys, indexes and all else of a table whose rows are kept in parts. */
export function describeTable(input: TableDescription): TableMetadata {
	const { keys, additional, storage, definition, columns, comment, describer, onlyKeys = false, version = 0 } = input;
	const partitionKey = describer.partitionKey(keys.partition);
	const sortingKey = describer.key(keys.order, additional)!;
	const primaryKey = describer.key(keys.primary)!;
	const minMax = describer.minMaxCount(rangeColumns(partitionKey), partitionKey, primaryKey);
	const { indices = [], projections = [] } = (!onlyKeys && definition) || {};
	return {
		columns,
		comment,
		settings: storage.settings ?? [],
		partitionKey,
		sortingKey,
		primaryKey,
		samplingKey: describer.key(keys.sample),
		ttl: storage.ttl && !onlyKeys ? describer.ttl(storage.ttl, primaryKey) : undefined,
		indexes: indices.map((index) => describer.index(index)),
		projections: [...projections.map((projection) => describer.projection(projection)), minMax],
		constraints: constraintsOf(definition, describer),
		columnTtl: onlyKeys ? new Map() : columnTtls(columns, describer),
		version,
	};
}

export function checkFloatPartitions(partitionKey: KeyDescription | undefined, settings: StorageSettings): void {
	if (settings.bool("allow_floating_point_partition_key")) return;
	for (const [i, type] of (partitionKey?.types ?? []).entries()) {
		if (!isFloat(type)) continue;
		const name = partitionKey!.names[i]!.replaceAll("modulo_legacy(", "modulo(");
		throw wrongArguments(`Floating point partition key is not supported: ${name}`);
	}
}

/** Reads what `CREATE … ENGINE = MergeTree` says. */
export function defineMergeTree(input: MergeTreeDefinitionInput): MergeTreeDefinition {
	const { engine, args, storage, definition, columns, comment, attach, context } = input;
	const extended = Boolean(
		storage.partitionBy ||
			storage.primaryKey ||
			storage.orderBy ||
			storage.sampleBy ||
			storage.settings ||
			definition?.indices?.length ||
			definition?.projections?.length,
	);
	checkCount(engine, args.length, extended);
	if (extended) evaluateArguments(args, context);
	const rest = [...args];
	const rules = takeRules(engine, rest);
	const settings = new StorageSettings(input.defaults);
	const describer = new TableDescriber(columns, context);
	const additional = rules.mode === "versioned_collapsing" ? rules.version : undefined;

	let dateColumn: string | undefined;
	let keys: TableKeys;
	if (extended) {
		keys = keysOf(storage, describer);
	} else {
		dateColumn = nameOf(rest[0]);
		if (dateColumn === undefined) throw wrongArguments(`Date column name must be an unquoted string${help}`);
		const sample = rest.length === 4 ? rest[1] : undefined;
		const order = rest.at(-2)!;
		keys = { partition: call("to_YYYYMM", rest[0]!), order, primary: order, sample };
	}

	if (extended) applySettings(settings, storage);
	const metadata = describeTable({ keys, additional, storage, definition, columns, comment, describer, onlyKeys: !extended });

	if (!extended) {
		const granularity = rest.at(-1)!;
		if (granularity.kind !== "literal" || granularity.value.type !== "uint64") {
			throw wrongArguments(`Index granularity must be a positive integer${help}`);
		}
		settings.set("index_granularity", Number(granularity.value.value));
		if (storage.ttl && !attach) throw wrongArguments("TTL is not allowed for the current engine in old syntax");
	}
	if (!attach) checkFloatPartitions(metadata.partitionKey, settings);
	if (extended && rest.length > 0) throw wrongArguments("Wrong number of engine arguments.");
	return { metadata, settings, rules, dateColumn };
}

/** Names of the columns whose ranges are kept for each part. */
export function rangeColumns(partitionKey: KeyDescription | undefined): string[] {
	return partitionKey && partitionKey.names.length > 0 ? partitionKey.actions.requiredNames : [];
}

/** The disks that a table is kept on, as its settings say. */
export const policyOf = (settings: StorageSettings, disks: Disks): StoragePolicy =>
	settings.isChanged("disk") ? disks.policyOfDisk(settings.string("disk")) : disks.policy(settings.string("storage_policy"));

/** Makes something of settings, after the disk that they describe: `disk = disk(…)`. Waits only if there is one. */
export function withOwnDisk<Result>(
	settings: readonly SettingChange[] | undefined,
	disks: Disks,
	make: () => Result,
): Result | Promise<Awaited<Result>> {
	const definition = settings?.find(({ functionValue }) => functionValue)?.functionValue;
	if (!definition) return make();
	return disks.ownDisk(definition).then(async (): Promise<Awaited<Result>> => await make());
}

/** Takes the settings of a definition, and writes the granularity into it so that a change of the default does no harm. */
export function applySettings(settings: StorageSettings, storage: StorageDefinition): void {
	if (storage.settings) {
		try {
			settings.apply(storage.settings);
		} catch (error) {
			const { codeName, message } = toDbError(error);
			if (codeName !== "UNKNOWN_SETTING") throw error;
			throw new DbError(codeName, `${message}: for storage ${storage.engine?.name ?? "MergeTree"}`);
		}
	}
	if (settings.isChanged("disk") && settings.isChanged("storage_policy")) {
		throw wrongArguments("MergeTree settings `storage_policy` and `disk` cannot be specified at the same time");
	}
	if (storage.settings?.some(({ name }) => name === "index_granularity")) return;
	const granularity: SettingChange = { name: "index_granularity", value: { type: "uint64", value: 8192n } };
	storage.settings = [...(storage.settings ?? []), granularity];
}
