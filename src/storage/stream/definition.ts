import { DbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { ColumnsDefinition, Expression, StorageDefinition } from "../../parser/index.ts";
import { type DataType, isDateOrDateTime, isInteger, isLowCardinality } from "../../types/index.ts";
import type { ColumnsDescription } from "../columns.ts";
import { TableDescriber } from "../describe.ts";
import { checkDefinition } from "../mergetree/check-definition.ts";
import { applySettings, checkFloatPartitions, describeTable, keysOf, type MergeTreeDefinition, policyOf } from "../mergetree/definition.ts";
import { type MergingRules, ordinaryMerging } from "../mergetree/merging-rules.ts";
import { poolTasks } from "../mergetree/pool.ts";
import { StorageSettings } from "../mergetree/settings.ts";
import type { StorageSemantic } from "../table.ts";
import { Sharding } from "./sharding.ts";

const help = `

Syntax for the Stream table engine:

CREATE STREAM [IF NOT EXISTS] [db.]table_name
(
    name1 [type1] [DEFAULT|MATERIALIZED|ALIAS expr1] [TTL expr1],
    name2 [type2] [DEFAULT|MATERIALIZED|ALIAS expr2] [TTL expr2],
    ...
    INDEX index_name1 expr1 TYPE type1(...) GRANULARITY value1,
    INDEX index_name2 expr2 TYPE type2(...) GRANULARITY value2
) ENGINE = Stream(shards, shard_by_expr)
ORDER BY expr
[PARTITION BY expr]
[PRIMARY KEY expr]
[SAMPLE BY expr]
[TTL expr [DELETE|TO DISK 'xxx'|TO VOLUME 'xxx'], ...]
[SETTINGS name=value, ...]
`;

export interface StreamDefinitionInput {
	readonly args: readonly Expression[];
	/** Gets the clauses and settings that were left out. */
	readonly storage: StorageDefinition;
	readonly definition: ColumnsDefinition | undefined;
	readonly columns: ColumnsDescription;
	readonly comment: string;
	readonly attach: boolean;
	readonly context: QueryContext;
	/** Counts the definitions that the stream has had. */
	readonly version: number;
}

export interface StreamDefinition extends MergeTreeDefinition {
	readonly semantic: StorageSemantic;
	readonly sharding: Sharding;
}

/** Each mode has a second name, which other engines use for the same thing. */
const modes: Readonly<Record<string, StorageSemantic>> = {
	append: "append",
	changelog: "changelog",
	changelog_kv: "changelog_kv",
	versioned_collapsing: "changelog_kv",
	versioned_kv: "versioned_kv",
	replacing: "versioned_kv",
};

function rulesOf(semantic: StorageSemantic, settings: StorageSettings): MergingRules {
	const version = settings.string("version_column");
	if (semantic === "changelog_kv") return { mode: "versioned_collapsing", sign: "_tp_delta", version };
	if (semantic === "versioned_kv") return { mode: "replacing", version };
	return ordinaryMerging;
}

/** Whether values of the type are kept as whole numbers, so that they can say which shard a row belongs to. */
const isLikeInteger = (type: DataType): boolean =>
	isLowCardinality(type)
		? isLikeInteger(type.nested)
		: isInteger(type) || isDateOrDateTime(type) || ["bool", "enum8", "enum16", "ipv4"].includes(type.id);

function shardingOf(input: StreamDefinitionInput, describer: TableDescriber): Sharding {
	const [shards, expression] = input.args;
	if (!shards || !expression || input.args.length !== 2) {
		const message = input.attach
			? "The current Storage requires 2 parameters "
			: "With extended storage definition syntax storage Stream requires 2 parameters: \nshards,\nsharding key expression";
		throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", message + help);
	}
	if (shards.kind !== "literal" || shards.value.type !== "uint64") {
		throw new DbError("BAD_ARGUMENTS", `Shards must be an unsigned integer ${help}`);
	}
	const { actions, names } = describer.expressions([expression], true);
	if (names.length !== 1) throw new DbError("INCORRECT_NUMBER_OF_COLUMNS", "Sharding expression must return exactly one column");
	const { type } = actions.get(names[0]!);
	if (!isLikeInteger(type)) {
		throw new DbError("TYPE_MISMATCH", `Sharding expression has type ${type.name}, but should be one of integer type`);
	}
	return new Sharding(Number(shards.value.value), expression, actions, names[0]!);
}

/** Reads what `CREATE STREAM … ENGINE = Stream(shards, expression)` says. */
export function defineStream(input: StreamDefinitionInput): StreamDefinition {
	const { storage, definition, columns, comment, attach, context, version } = input;
	const describer = new TableDescriber(columns, context);
	const keys = keysOf(storage, describer);
	const sharding = shardingOf(input, describer);
	const settings = new StorageSettings(context.engine.streamSettings);
	applySettings(settings, storage);

	const mode = settings.string("mode");
	const semantic = modes[mode];
	if (!semantic) throw new DbError("SYNTAX_ERROR", `Invalid storage mode='${mode}'`);
	const rules = rulesOf(semantic, settings);
	const metadata = describeTable({ keys, additional: rules.version, storage, definition, columns, comment, describer, version });
	if (!attach) {
		if (rules.version && metadata.primaryKey?.names.includes(rules.version)) {
			const message = "Version column as primary key is not supported in Changelog KV or Versioned KV stream";
			throw new DbError("SYNTAX_ERROR", message);
		}
		checkFloatPartitions(metadata.partitionKey, settings);
	}
	settings.check(poolTasks(context.engine));
	checkDefinition(metadata, settings, rules, { attach, policy: policyOf(settings, context.engine.disks) });
	return { metadata, settings, rules, semantic, sharding };
}
