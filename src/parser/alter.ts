import type {
	AlterCommand,
	AlterQuery,
	Expression,
	FunctionCall,
	Identifier,
	MoveDestination,
	Partition,
	PartitionOrPart,
	SettingChange,
	TableName,
} from "./ast.ts";
import { assignmentRule, columnRule, constraintRule, indexRule, parseNames, ttlListRule } from "./columns.ts";
import { expressionRule } from "./expressions.ts";
import { compoundNameRule, nameOrParameterRule, nameRule, parseTableTarget } from "./identifiers.ts";
import { Token } from "./lexer.ts";
import { stringRule } from "./literals.ts";
import { type Keyword, keyword, list, type Parser, type Rule, rule } from "./parser.ts";
import { selectUnionRule } from "./select.ts";
import { settingsListRule } from "./settings.ts";

/** `ALTER` and names of partitions. */

const ID = keyword("ID");
const ALL = keyword("ALL");

/** Number of values in `(a, b)` or a constant; `undefined` for other expressions. */
function countFields(value: Expression): number | undefined {
	if (value.kind === "literal") return value.value.type === "tuple" ? value.value.value.length : 1;
	return (value as FunctionCall).name === "tuple_cast" ? (value as FunctionCall).args.length : undefined;
}

/** What stands behind the word `PARTITION`. */
export const partitionRule: Rule<Partition> = rule("partition", (parser) => {
	const start = parser.pos;
	if (parser.keyword(ID)) {
		const id = stringRule(parser);
		return id === undefined ? undefined : { kind: "partition", id };
	}
	if (parser.keyword(ALL)) return { kind: "partition", all: true };
	const value = expressionRule(parser);
	const fieldsCount = value && countFields(value);
	if (fieldsCount === undefined) return undefined;
	const isTuple = value!.kind === "function" || (value!.kind === "literal" && value!.value.type === "tuple");
	if (isTuple) {
		const types = Array.from({ length: parser.pos + 1 - start }, (_, i) => parser.tokenAt(start + i).type);
		const open = types.indexOf(Token.OpeningRoundBracket);
		if (open < 0 || types.lastIndexOf(Token.ClosingRoundBracket) < open) return undefined;
	}
	return { kind: "partition", value: value!, fieldsCount };
});

const IF_EXISTS = keyword("IF EXISTS");
const IF_NOT_EXISTS = keyword("IF NOT EXISTS");
const IN_PARTITION = keyword("IN PARTITION");
const PARTITION = keyword("PARTITION");
const FROM = keyword("FROM");
const TO = keyword("TO");
const WITH = keyword("WITH");
const NAME = keyword("NAME");
const WHERE = keyword("WHERE");
const REMOVE = keyword("REMOVE");
const WITH_CLEAR = keyword("WITH CLEAR");

type Parse = (parser: Parser) => AlterCommand | undefined;

const ifExists = (parser: Parser) => parser.keyword(IF_EXISTS) && { ifExists: true };
const ifNotExists = (parser: Parser) => parser.keyword(IF_NOT_EXISTS) && { ifNotExists: true };

/** Reads `IN PARTITION …` if it is there. */
function parseInPartition(parser: Parser): { partition?: Partition } | undefined {
	if (!parser.keyword(IN_PARTITION)) return {};
	const partition = partitionRule(parser);
	return partition && { partition };
}

/** Commands of the kind `WORD IF EXISTS name IN PARTITION …`. */
const withName =
	(
		kind: "drop_column" | "clear_column" | "materialize_column" | "drop_index" | "clear_index" | "materialize_index" | "drop_constraint",
	): Parse =>
	(parser) => {
		const flags = kind !== "materialize_column" && ifExists(parser);
		const name = compoundNameRule(parser);
		const canHavePartition = kind.startsWith("clear") || kind.startsWith("materialize");
		const partition = name && (canHavePartition ? parseInPartition(parser) : {});
		if (!partition) return undefined;
		const withClear = kind === "materialize_index" && parser.keyword(WITH_CLEAR) && { withClear: true };
		return { kind, name: name!, ...flags, ...partition, ...withClear } as AlterCommand;
	};

const partRule = (parser: Parser): PartitionOrPart | undefined => {
	const name = stringRule(parser);
	return name === undefined ? undefined : { kind: "part", name };
};

const parseTableName = (parser: Parser): TableName | undefined => {
	const first = nameRule(parser);
	if (first === undefined) return undefined;
	if (!parser.silently(() => parser.token(Token.Dot))) return { table: first };
	const second = nameRule(parser);
	return second === undefined ? undefined : { database: first, table: second };
};

/** Commands that only need a partition. */
const withPartition =
	(parse: (parser: Parser) => PartitionOrPart | undefined, rest: Pick<AlterCommand & { detach?: boolean }, "kind" | "detach">): Parse =>
	(parser) => {
		const partition = parse(parser);
		return partition && ({ ...rest, partition } as AlterCommand);
	};

const destinations = [
	[keyword("TO DISK"), "disk"],
	[keyword("TO VOLUME"), "volume"],
	[keyword("TO TABLE"), "table"],
	[keyword("TO SHARD"), "shard"],
] as const;

const move =
	(parse: (parser: Parser) => PartitionOrPart | undefined, canUseShard: boolean): Parse =>
	(parser) => {
		const partition = parse(parser);
		if (!partition) return undefined;
		const type = destinations.find(([word, type]) => (type !== "shard" || canUseShard) && parser.quietKeyword(word))?.[1];
		if (!type) return undefined;
		if (type === "table") {
			const table = parseTableName(parser);
			if (!table) return undefined;
			const to: MoveDestination = { type, name: table.table, ...(table.database !== undefined && { database: table.database }) };
			return { kind: "move_partition", partition, to };
		}
		const name = stringRule(parser);
		return name === undefined ? undefined : { kind: "move_partition", partition, to: { type, name } };
	};

const fetchPartition =
	(parse: (parser: Parser) => PartitionOrPart | undefined): Parse =>
	(parser) => {
		const partition = parse(parser);
		const from = partition && parser.keyword(FROM) ? stringRule(parser) : undefined;
		return from === undefined ? undefined : { kind: "fetch_partition", partition: partition!, from };
	};

const freeze =
	(kind: "freeze" | "unfreeze"): Parse =>
	(parser) => {
		const partition = parser.keyword(PARTITION) ? partitionRule(parser) : null;
		if (partition === undefined) return undefined;
		const target = partition && { partition };
		if (!parser.keyword(WITH)) return kind === "freeze" ? { kind, ...target } : undefined;
		const name = parser.keyword(NAME) ? stringRule(parser) : undefined;
		return name === undefined ? undefined : { kind, ...target, name };
	};

const removable = (["default", "materialized", "alias", "comment", "codec", "ttl"] as const).map(
	(name) => [keyword(name.toUpperCase()), name] as const,
);

const compoundText: Rule<string> = (parser) => compoundNameRule(parser)?.parts.join(".");
const newColumn = columnRule({ name: compoundText });

const changeColumn = (typeWord: boolean): Parse => {
	const column = columnRule({ name: compoundText, requireType: false, allowRemove: true, typeWord });
	return (parser) => {
		const flags = ifExists(parser);
		const found = column(parser);
		if (!found) return undefined;
		const command: AlterCommand = { kind: "modify_column", column: found, ...flags };
		if (!parser.keyword(REMOVE)) return command;
		const remove = removable.find(([word]) => parser.keyword(word))?.[1];
		return remove && { ...command, remove };
	};
};

const assignments = list(assignmentRule, undefined, false);

const withExpression =
	(kind: "modify_order_by" | "modify_sample_by"): Parse =>
	(parser) => {
		const expression = expressionRule(parser);
		return expression && { kind, expression };
	};

const withSettings =
	(kind: "modify_setting" | "modify_query_setting" | "modify_database_setting"): Parse =>
	(parser) => {
		const settings: SettingChange[] | undefined = settingsListRule(parser)?.changes;
		return settings && { kind, settings };
	};

const nameList: Rule<string[]> = rule("list of elements", (parser) => parseNames(parser));

const withSettingNames =
	(kind: "reset_setting" | "reset_query_setting"): Parse =>
	(parser) => {
		const names = nameList(parser);
		return names && { kind, names };
	};

function parseCondition(parser: Parser): Expression | undefined {
	return parser.keyword(WHERE) ? expressionRule(parser) : undefined;
}

/** The commands for streams in the order in which they are tried. */
const streamCommands: readonly (readonly [Keyword, Parse])[] = (
	[
		[
			"ADD COLUMN",
			(parser) => {
				const flags = ifNotExists(parser);
				const column = newColumn(parser);
				return column && { kind: "add_column", column, ...flags };
			},
		],
		[
			"RENAME COLUMN",
			(parser) => {
				const flags = ifExists(parser);
				const name = compoundNameRule(parser);
				const to: Identifier | undefined = name && parser.keyword(TO) ? compoundNameRule(parser) : undefined;
				return to && { kind: "rename_column", name: name!, to, ...flags };
			},
		],
		["MATERIALIZE COLUMN", withName("materialize_column")],
		["DROP PARTITION", withPartition(partitionRule, { kind: "drop_partition" })],
		["DROP PART", withPartition(partRule, { kind: "drop_partition" })],
		["DROP DETACHED PARTITION", withPartition(partitionRule, { kind: "drop_detached_partition" })],
		["DROP DETACHED PART", withPartition(partRule, { kind: "drop_detached_partition" })],
		["DROP COLUMN", withName("drop_column")],
		["CLEAR COLUMN", withName("clear_column")],
		[
			"ADD INDEX",
			(parser) => {
				const flags = ifNotExists(parser);
				const index = indexRule(parser);
				return index && { kind: "add_index", index, ...flags };
			},
		],
		["DROP INDEX", withName("drop_index")],
		["CLEAR INDEX", withName("clear_index")],
		["MATERIALIZE INDEX", withName("materialize_index")],
		["MOVE PART", move(partRule, true)],
		["MOVE PARTITION", move(partitionRule, false)],
		[
			"ADD CONSTRAINT",
			(parser) => {
				const flags = ifNotExists(parser);
				const constraint = constraintRule(parser);
				return constraint && { kind: "add_constraint", constraint, ...flags };
			},
		],
		["DROP CONSTRAINT", withName("drop_constraint")],
		["DETACH PARTITION", withPartition(partitionRule, { kind: "drop_partition", detach: true })],
		["DETACH PART", withPartition(partRule, { kind: "drop_partition", detach: true })],
		[
			"ATTACH PARTITION",
			(parser) => {
				const partition = partitionRule(parser);
				if (!partition || !parser.quietKeyword(FROM)) return partition && { kind: "attach_partition", partition };
				const from = parseTableName(parser);
				return from && { kind: "replace_partition", partition, from, replace: false };
			},
		],
		[
			"REPLACE PARTITION",
			(parser) => {
				const partition = partitionRule(parser);
				const from = partition && parser.keyword(FROM) ? parseTableName(parser) : undefined;
				return from && { kind: "replace_partition", partition: partition!, from, replace: true };
			},
		],
		["ATTACH PART", withPartition(partRule, { kind: "attach_partition" })],
		["FETCH PARTITION", fetchPartition(partitionRule)],
		["FETCH PART", fetchPartition(partRule)],
		["FREEZE", freeze("freeze")],
		["UNFREEZE", freeze("unfreeze")],
		["MODIFY COLUMN", changeColumn(false)],
		["ALTER COLUMN", changeColumn(true)],
		["MODIFY ORDER BY", withExpression("modify_order_by")],
		["MODIFY SAMPLE BY", withExpression("modify_sample_by")],
		["REMOVE SAMPLE BY", () => ({ kind: "remove_sample_by" })],
		[
			"DELETE",
			(parser) => {
				const partition = parseInPartition(parser);
				const where = partition && parseCondition(parser);
				return where && { kind: "delete", where, ...partition };
			},
		],
		[
			"UPDATE",
			(parser) => {
				const changes = assignments(parser);
				const partition = changes && parseInPartition(parser);
				const where = partition && parseCondition(parser);
				return where && { kind: "update", assignments: changes!, where, ...partition };
			},
		],
		[
			"COMMENT COLUMN",
			(parser) => {
				const flags = ifExists(parser);
				const name = compoundNameRule(parser);
				const comment = name && stringRule(parser);
				return comment === undefined ? undefined : { kind: "comment_column", name: name!, comment, ...flags };
			},
		],
		[
			"MODIFY TTL",
			(parser) => {
				const ttl = ttlListRule(parser);
				return ttl && { kind: "modify_ttl", ttl };
			},
		],
		["REMOVE TTL", () => ({ kind: "remove_ttl" })],
		[
			"MATERIALIZE TTL",
			(parser) => {
				const partition = parseInPartition(parser);
				return partition && { kind: "materialize_ttl", ...partition };
			},
		],
		["MODIFY SETTING", withSettings("modify_setting")],
		["RESET SETTING", withSettingNames("reset_setting")],
		["MODIFY QUERY SETTING", withSettings("modify_query_setting")],
		["RESET QUERY SETTING", withSettingNames("reset_query_setting")],
		[
			"MODIFY QUERY",
			(parser) => {
				const select = selectUnionRule(parser);
				return select && { kind: "modify_query", select };
			},
		],
		[
			"MODIFY COMMENT",
			(parser) => {
				const comment = stringRule(parser);
				return comment === undefined ? undefined : { kind: "modify_comment", comment };
			},
		],
	] satisfies [string, Parse][]
).map(([word, parse]) => [keyword(word), parse]);

const databaseCommands: typeof streamCommands = [[keyword("MODIFY SETTING"), withSettings("modify_database_setting")]];

const commandRule = (commands: typeof streamCommands): Rule<AlterCommand> =>
	rule("ALTER command", (parser) => commands.find(([word]) => parser.keyword(word))?.[1](parser));

const commandsRule = (commands: typeof streamCommands): Rule<AlterCommand[]> => {
	const command = commandRule(commands);
	return rule("a list of ALTER commands", (parser) => {
		const found: AlterCommand[] = [];
		do {
			const next = command(parser);
			if (!next) return undefined;
			found.push(next);
		} while (parser.token(Token.Comma, false));
		return found;
	});
};
const streamCommandsRule = commandsRule(streamCommands);
const databaseCommandsRule = commandsRule(databaseCommands);

const objects = (["stream", "input", "view", "database"] as const).map((name) => [keyword(`ALTER ${name.toUpperCase()}`), name] as const);

export const alterRule: Rule<AlterQuery> = rule("ALTER query", (parser) => {
	const object = objects.find(([word]) => parser.keyword(word))?.[1];
	if (object === "database") {
		const name = nameOrParameterRule(parser);
		const commands = name && databaseCommandsRule(parser);
		if (!commands) return undefined;
		const parameter = name!.parameters?.[0];
		return { kind: "alter", object, database: name!.parts[0]!, ...(parameter && { parameters: { database: parameter } }), commands };
	}
	const target = object && parseTableTarget(parser, true);
	const commands = target && streamCommandsRule(parser);
	return commands && { kind: "alter", object: object!, ...target!, commands };
});
