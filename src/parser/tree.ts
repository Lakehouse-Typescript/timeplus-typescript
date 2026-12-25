import { ByteWriter } from "../common/bytes.ts";
import { sipHash128 } from "../common/hash/sip.ts";
import type { TypeArgument, TypeNode } from "../types/type-text.ts";
import type {
	AlterCommand,
	Assignment,
	ColumnDeclaration,
	ColumnsDefinition,
	ColumnsTransformer,
	ConstraintDeclaration,
	CreateQuery,
	DictionaryDefinition,
	EmitClause,
	Expression,
	FunctionCall,
	Identifier,
	IndexDeclaration,
	KeyValuePair,
	LiteralValue,
	MoveDestination,
	OrderByElement,
	QualifiedAsterisk,
	QueryParameter,
	ColumnsMatcher,
	Partition,
	PartitionOrPart,
	QueryOutput,
	SelectQuery,
	SelectUnion,
	SettingChange,
	ShowQuery,
	Statement,
	StorageDefinition,
	TableExpression,
	TableOverride,
	TablesElement,
	TtlElement,
	WithItem,
} from "./ast.ts";
import { shownEntities } from "./format-access.ts";
import { formatLiteral, quoteString } from "./quoting.ts";

/**
 * Trees with the nodes and names that Proton uses for a query, for `EXPLAIN AST` and for hashes of queries.
 * They have more levels than our own trees, for example a node for each list.
 */
export interface TreeNode {
	/** The kind of the node and what else belongs to its name. */
	id: readonly string[];
	alias?: string;
	children: readonly TreeNode[];
	/** What goes into the hash in front of the name, or in place of it if this gives `false`. */
	hash?: (out: ByteWriter) => boolean | undefined;
}

type Child = TreeNode | undefined | false;

const make = (id: string | readonly string[], children: readonly Child[] = [], more: Partial<TreeNode> = {}): TreeNode => ({
	id: typeof id === "string" ? [id] : id,
	children: children.filter((child) => typeof child === "object"),
	...more,
});

const list = (children: readonly TreeNode[]): TreeNode => make("ExpressionList", children);
const maybe = <T>(value: T | undefined, tree: (value: T) => TreeNode): Child => (value === undefined ? undefined : tree(value));
const maybeList = (nodes: readonly Expression[] | undefined): Child => maybe(nodes, (nodes) => list(nodes.map(expressionTree)));

function writeSized(out: ByteWriter, text: string): undefined {
	out.u64(BigInt(text.length));
	out.text(text);
}
const flag = (out: ByteWriter, value: boolean | undefined): void => out.u8(value ? 1 : 0);

// Names and constants

const identifier = (name: string): TreeNode => make(["Identifier", name]);
/** A name with parameters in it has no name, but the parameters inside of it. */
const parametrized = (kind: string, name: string, parameters: object | undefined, more?: Partial<TreeNode>): TreeNode =>
	parameters ? make([kind, ""], Object.values(parameters).map(expressionTree), more) : make([kind, name], [], more);
const literal = (value: LiteralValue): TreeNode => expressionTree({ kind: "literal", value });
const text = (value: string): TreeNode => literal({ type: "string", value });

/** The names of a statement on a table. */
const target = ({ database, table, parameters = {} }: { database?: string; table?: string; parameters?: TargetParameters }): Child[] => [
	maybe(database, (name) => parametrized("Identifier", name, parameters.database && [parameters.database])),
	maybe(table, (name) => parametrized("Identifier", name, parameters.table && [parameters.table])),
];
interface TargetParameters {
	database?: QueryParameter;
	table?: QueryParameter;
}

const named = (word: string, { database = "", table = "" }: { database?: string; table?: string }): string[] => [word, database, table];

function dumpLiteral(value: LiteralValue): string {
	switch (value.type) {
		case "null":
			return "NULL";
		case "string":
			return quoteString(value.value);
		case "bool":
			return `bool_${value.value ? 1 : 0}`;
		case "array":
			return `array_[${value.value.map(dumpLiteral).join(", ")}]`;
		case "tuple":
			return `tuple_(${value.value.map(dumpLiteral).join(", ")})`;
		case "map":
			return `map_(${value.value.map((entry) => dumpLiteral({ type: "tuple", value: entry })).join(", ")})`;
		default:
			// Whole numbers have no point here.
			return `${value.type}_${formatLiteral(value).replace(/\.$/, "")}`;
	}
}

const typeNumbers: Record<LiteralValue["type"], number> = {
	null: 0,
	uint64: 1,
	int64: 2,
	float64: 3,
	uint128: 4,
	int128: 5,
	string: 16,
	array: 17,
	tuple: 18,
	uint256: 24,
	int256: 25,
	map: 26,
	bool: 28,
};

function hashLiteral(out: ByteWriter, literal: LiteralValue): void {
	out.u8(typeNumbers[literal.type]);
	switch (literal.type) {
		case "null":
			return;
		case "bool":
			flag(out, literal.value);
			return;
		case "float64":
			out.f64(literal.value);
			return;
		case "string":
			writeSized(out, literal.value);
			return;
		case "array":
		case "tuple":
			out.u64(BigInt(literal.value.length));
			for (const item of literal.value) hashLiteral(out, item);
			return;
		case "map":
			out.u64(BigInt(literal.value.length));
			for (const entry of literal.value) hashLiteral(out, { type: "tuple", value: entry });
			return;
		default: {
			const words = literal.type.endsWith("64") ? 1 : literal.type.endsWith("128") ? 2 : 4;
			for (let i = 0; i < words; i++) out.u64(BigInt.asUintN(64, literal.value >> BigInt(64 * i)));
		}
	}
}

function settingsTree(changes: readonly SettingChange[]): TreeNode {
	return make("Set", [], {
		hash: (out) => {
			for (const { name, value } of changes) {
				writeSized(out, name);
				hashLiteral(out, value);
			}
			return false;
		},
	});
}

// Expressions

function functionTree(node: FunctionCall): TreeNode {
	const hasBrackets = !node.noBrackets || node.args.length > 0 || node.emptyBrackets;
	const children = [hasBrackets && list(node.args.map(expressionTree)), maybeList(node.parameters)];
	return make(["Function", node.name], children, { alias: node.alias, hash: (out) => writeSized(out, node.name) });
}

function transformerTree(node: ColumnsTransformer): TreeNode {
	switch (node.kind) {
		case "apply":
		case "apply_lambda":
			return make("ColumnsApplyTransformer", [], {
				hash: (out) => {
					writeSized(out, node.kind === "apply" ? node.functionName : "");
					if (node.kind === "apply" && node.parameters) out.text("ExpressionList");
					if (node.kind === "apply_lambda") hashSelf(out, expressionTree(node.body));
					writeSized(out, node.kind === "apply" ? "" : node.parameter);
					writeSized(out, node.prefix ?? "");
					return undefined;
				},
			});
		case "except": {
			const nameOf = (name: string, i: number) => parametrized("Identifier", name, node.parameters?.[i] && [node.parameters[i]]);
			return make("ColumnsExceptTransformer", (node.names ?? []).map(nameOf), {
				hash: (out) => {
					flag(out, node.strict);
					writeSized(out, node.pattern ?? "");
					return undefined;
				},
			});
		}
		case "replace": {
			const replacements = node.replacements.map(({ name, expression }) =>
				make("ColumnsReplaceTransformer::Replacement", [], {
					hash: (out) => {
						writeSized(out, name);
						hashSelf(out, expressionTree(expression));
						return undefined;
					},
				}),
			);
			return make("ColumnsReplaceTransformer", replacements, {
				hash: (out) => {
					flag(out, node.strict);
					return undefined;
				},
			});
		}
	}
}

const qualifierTree = ({ qualifier = [], qualifierParameters }: QualifiedAsterisk | ColumnsMatcher): TreeNode =>
	parametrized("Identifier", qualifier.join("."), qualifierParameters);

const identifierOf = (name: string): TreeNode => identifier(name);

const transformersTree = (transformers: readonly ColumnsTransformer[] | undefined): Child =>
	maybe(transformers, (transformers) => make("ColumnsTransformerList", transformers.map(transformerTree)));

function identifierTree(node: Identifier): TreeNode {
	return parametrized("Identifier", node.parts.join("."), node.parameters, { alias: node.alias });
}

export function expressionTree(node: Expression): TreeNode {
	const { alias } = node as { alias?: string };
	switch (node.kind) {
		case "identifier":
			return identifierTree(node);
		case "literal":
			return make(["Literal", dumpLiteral(node.value)], [], {
				alias,
				hash: (out) => {
					out.text("Literal_");
					hashLiteral(out, node.value);
					return false;
				},
			});
		case "function":
			return functionTree(node);
		// What stands before the dot of `f(x).*` is not among the children.
		case "asterisk":
			return make("Asterisk", [transformersTree(node.transformers)]);
		case "qualified_asterisk":
			return make("QualifiedAsterisk", [qualifierTree(node), transformersTree(node.transformers)]);
		case "columns": {
			const qualifier = node.qualifier && qualifierTree(node);
			const columns = node.list && list(node.list.map(expressionTree));
			const word = `${qualifier ? "Qualified" : ""}Columns${columns ? "List" : "Regexp"}Matcher`;
			// The list is a child only behind a table name.
			return make(word, [qualifier, qualifier && columns, transformersTree(node.transformers)], {
				alias,
				hash: (out) => {
					if (columns) hashInto(out, columns);
					else writeSized(out, node.pattern ?? "");
					return undefined;
				},
			});
		}
		case "subquery":
			return make("Subquery", [unionTree(node.query)], {
				alias,
				hash: (out) => {
					if (node.cteName) out.text(node.cteName);
					return undefined;
				},
			});
		case "parameter":
			return make(["QueryParameter", `${node.name}:${node.type}`], [], { alias });
		case "union":
			return unionTree(node);
		case "settings":
			return settingsTree(node.changes);
		case "session_range": {
			const children = [expressionTree(node.start), expressionTree(node.end)];
			return make("SessionBoundary", children, {
				hash: (out) => {
					for (const child of children) hashSelf(out, child);
					flag(out, node.includeStart);
					flag(out, node.includeEnd);
					return undefined;
				},
			});
		}
		case "explain":
			return statementTree(node);
	}
}

// Types

function typeArgumentTree(argument: TypeArgument): TreeNode {
	switch (argument.kind) {
		case "type":
			return typeTree(argument.type);
		case "named":
			return make(["NameTypePair", argument.name], [typeTree(argument.type)]);
		case "number":
			return numberTree(argument.text);
		case "string":
			return text(argument.value);
		case "array":
			return expressionTree({ kind: "function", name: "array", args: [] });
		case "equals": {
			const key = argument.quoted ? text(argument.key) : identifier(argument.key);
			return make(["Function", "equals"], [list([key, numberTree(String(argument.value))])], { hash: (out) => writeSized(out, "equals") });
		}
		case "skip":
			return argument.pattern === undefined ? identifier(argument.path!) : text(argument.pattern);
		case "expression":
			return expressionTree(argument.expression);
	}
}

const numberTree = (text: string): TreeNode =>
	literal(
		/^\d+$/.test(text)
			? { type: "uint64", value: BigInt(text) }
			: /^-\d+$/.test(text)
				? { type: "int64", value: BigInt(text) }
				: { type: "float64", value: Number(text) },
	);

function typeTree({ name, args }: TypeNode): TreeNode {
	const isAggregate = name === "aggregate_function" || name === "simple_aggregate_function";
	const isJson = name === "json";
	const children = args?.map((argument, i) => {
		// The first type of an aggregate function is the name of the function, maybe behind a version.
		if (isAggregate && argument.kind === "type" && args.slice(0, i).every(({ kind }) => kind === "number")) {
			const call = argument.type;
			if (!call.args) return identifier(call.name);
			return make(["Function", call.name], [list(call.args.map((argument) => typeArgumentTree(argument)))], {
				hash: (out) => writeSized(out, call.name),
			});
		}
		const child = typeArgumentTree(argument);
		return isJson ? make("ASTObjectTypeArgument", [child]) : child;
	});
	return make(["DataType", name], [children && list(children)], {
		hash: (out) => {
			writeSized(out, name);
			return false;
		},
	});
}

// SELECT

function withTree(item: WithItem): TreeNode {
	return item.kind === "with_expression" ? expressionTree(item.expression) : make("WithElement", [expressionTree(item.query)]);
}

function orderByTree(node: OrderByElement): TreeNode {
	const { withFill, collation, descending, nullsLast, nullsExplicit } = node;
	const { from, to, step, staleness } = withFill ?? {};
	const children = [node.expression, collation === undefined ? undefined : literalOf(collation), from, to, step, staleness];
	const direction = descending ? -1 : 1;
	return make(
		"OrderByElement",
		children.map((child) => maybe(child, expressionTree)),
		{
			hash: (out) => {
				out.i32(direction);
				out.i32(nullsLast === false ? -1 : 1);
				flag(out, nullsExplicit);
				flag(out, withFill !== undefined);
				return undefined;
			},
		},
	);
}
const literalOf = (value: string): Expression => ({ kind: "literal", value: { type: "string", value } });

const joinTypes = ["inner", "left", "right", "full", "cross", "comma"];
const joinStrictness = ["unspecified", "right_any", "any", "all", "asof", "semi", "anti", "latest"];

function hashNoUuid(out: ByteWriter): undefined {
	out.u64(0n);
	out.u64(0n);
}

function tableTree({ table, func, subquery, alias, final, sample, sampleOffset }: TableExpression): TreeNode {
	const ratio = ({ numerator, denominator }: { numerator: bigint; denominator: bigint }): TreeNode =>
		make(["SampleRatio", denominator === 1n ? String(numerator) : `${numerator} / ${denominator}`]);
	const tableName = table && parametrized("TableIdentifier", table.parts.join("."), table.parameters, { alias, hash: hashNoUuid });
	const children = [
		tableName,
		maybe(subquery, (node) => expressionTree({ ...node, alias })),
		maybe(func, (node) => expressionTree({ ...node, alias })),
		maybe(sample, ratio),
		maybe(sampleOffset, ratio),
	];
	return make("TableExpression", children, {
		hash: (out) => {
			flag(out, final);
			return undefined;
		},
	});
}

function tablesElementTree(element: TablesElement): TreeNode {
	if (element.kind === "array_join") {
		const arrayJoin = make("ArrayJoin", [list(element.expressions.map(expressionTree))], {
			hash: (out) => {
				out.i32(element.left ? 1 : 0);
				return undefined;
			},
		});
		return make("TablesInSelectQueryElement", [arrayJoin]);
	}
	const { join } = element;
	const joinTree =
		join &&
		make("TableJoin", [maybeList(join.using), maybe(join.on, expressionTree)], {
			hash: (out) => {
				out.i32(join.locality === "local" ? 1 : join.locality === "global" || join.global ? 2 : 0);
				out.i32(joinStrictness.indexOf(join.strictness));
				out.i32(joinTypes.indexOf(join.type));
				return undefined;
			},
		});
	return make("TablesInSelectQueryElement", [tableTree(element.table), joinTree]);
}

function emitTree(node: EmitClause): TreeNode {
	return make("Emit", [], {
		hash: (out) => {
			const part = (node: Expression | undefined) => {
				if (node) hashSelf(out, expressionTree(node));
			};
			if (node.mode) out.i32(["stream", "changelog", "delta"].indexOf(node.mode));
			flag(out, node.afterWindowClose);
			part(node.delay);
			part(node.periodic);
			flag(out, node.repeat);
			flag(out, node.onUpdate);
			flag(out, node.perEvent);
			part(node.batch);
			part(node.timeout);
			part(node.last);
			flag(out, node.onProcessingTime);
			part(node.session?.timeColumn);
			part(node.session?.maxSpan);
			flag(out, node.session?.onlyMaxSpan);
			return undefined;
		},
	});
}

function selectTree(node: SelectQuery): TreeNode {
	const groupBy = node.groupingSets ? list(node.groupingSets.map((set) => list(set.map(expressionTree)))) : maybeList(node.groupBy);
	const interpolate = node.interpolate?.map(({ column, expression }) =>
		make(["InterpolateElement", `(column ${column})`], [expressionTree(expression)]),
	);
	const withList = maybe(node.with, (items) => list(items.map(withTree)));
	// What was added to a query later stands last.
	const keys = Object.keys(node);
	const isAdded = withList && keys.indexOf("with") > keys.indexOf("select");
	const children = [
		!isAdded && withList,
		list(node.select.map(expressionTree)),
		maybe(node.from, (elements) => make("TablesInSelectQuery", elements.map(tablesElementTree))),
		maybe(node.prewhere, expressionTree),
		maybe(node.where, expressionTree),
		maybeList(node.partitionBy),
		maybeList(node.shuffleBy),
		groupBy,
		maybe(node.having, expressionTree),
		maybe(node.windows, (windows) => list(windows.map(() => make("WindowListElement")))),
		maybe(node.orderBy, (elements) => list(elements.map(orderByTree))),
		maybe(node.limitBy?.offset, expressionTree),
		maybe(node.limitBy?.limit, expressionTree),
		maybeList(node.limitBy?.by),
		maybe(node.offset, expressionTree),
		maybe(node.limit, expressionTree),
		maybe(node.emit, emitTree),
		maybe(node.settings, settingsTree),
		maybe(interpolate, list),
		isAdded && withList,
	];
	return make("SelectQuery", children, {
		hash: (out) => {
			flag(out, node.distinct);
			flag(out, node.withTotals);
			flag(out, node.withRollup);
			flag(out, node.withCube);
			flag(out, node.limitWithTies);
			return undefined;
		},
	});
}

const queryTree = (node: SelectQuery | SelectUnion): TreeNode => (node.kind === "select" ? selectTree(node) : unionTree(node));

function unionTree(node: SelectUnion): TreeNode {
	if (node.separated) return make("SelectIntersectExceptQuery", node.queries.map(queryTree));
	return make("SelectWithUnionQuery", [list(node.queries.map(queryTree)), ...outputTree(node.output)]);
}

/** What stands behind a query. */
function outputTree(output: QueryOutput | undefined): Child[] {
	// The parts are in the order in which they were written.
	return Object.keys(output ?? {}).map((key) => {
		if (key === "outfile") return text(output!.outfile!);
		if (key === "format") return identifier(output!.format!);
		return key === "settings" && settingsTree(output!.settings!);
	});
}

// Columns and storage

function columnTree(node: ColumnDeclaration): TreeNode {
	const isEphemeral = node.default?.type === "ephemeral" && !node.default.expression && node.type;
	const defaultTree = isEphemeral ? make(["Function", "defaultValueOfTypeName"]) : maybe(node.default?.expression, expressionTree);
	return make(
		["ColumnDeclaration", node.name],
		[
			maybe(node.type, typeTree),
			defaultTree,
			maybe(node.comment, text),
			maybe(node.codec, expressionTree),
			maybe(node.ttl, expressionTree),
		],
	);
}

function columnsTree(node: ColumnsDefinition): TreeNode {
	const nonEmpty = <T>(items: readonly T[] | undefined, tree: (item: T) => TreeNode): Child =>
		items !== undefined && items.length > 0 && list(items.map(tree));
	const children = [
		nonEmpty(node.columns, columnTree),
		nonEmpty(node.indices, indexTree),
		nonEmpty(node.constraints, constraintTree),
		maybe(node.primaryKey, expressionTree),
	];
	return make("Columns definition", children);
}

function ttlTree(ttl: readonly TtlElement[]): TreeNode {
	return list(ttl.map(({ expression, where }) => make("TTLElement", [expressionTree(expression), maybe(where, expressionTree)])));
}

function storageTree(node: StorageDefinition): TreeNode {
	const { engine, settings } = node;
	const children = [
		maybe(node.partitionBy, expressionTree),
		maybe(node.primaryKey, expressionTree),
		maybe(node.orderBy, expressionTree),
		maybe(node.sampleBy, expressionTree),
		maybe(node.ttl, ttlTree),
	];
	const parts = [maybe(engine, functionTree), ...children, maybe(settings, settingsTree)];
	return make("Storage definition", engine?.name === "ExternalTable" ? [...parts.slice(1), parts[0]] : parts);
}

function overrideTree({ name = "", storage, columns }: TableOverride): TreeNode {
	return make(`TableOverride ${name}`, [storageTree(storage), maybe(columns, columnsTree)]);
}

// Dictionaries

function pairsTree(pairs: readonly KeyValuePair[]): TreeNode {
	return list(pairs.map(({ value }) => make("pair", [Array.isArray(value) ? pairsTree(value) : expressionTree(value)])));
}

function dictionaryTree(node: DictionaryDefinition): TreeNode {
	return make("Dictionary definition", [
		maybeList(node.primaryKey),
		maybe(node.source, ({ name, pairs }) => make(["FunctionWithKeyValueArguments ", name], [pairsTree(pairs)])),
		node.lifetime && make("Dictionary lifetime"),
		maybe(node.layout, ({ parameters }) => make("Dictionary layout", [maybe(parameters, pairsTree)])),
		node.range && make("Dictionary range"),
		node.settings && make("Dictionary settings"),
	]);
}

function createTree(node: CreateQuery): TreeNode {
	const attributes = node.attributes?.map(({ name, type, default: value, expression }) =>
		make(["DictionaryAttributeDeclaration", name], [typeTree(type), maybe(value, expressionTree), maybe(expression, expressionTree)]),
	);
	const comment = maybe(node.comment, text);
	const parts = [
		maybe(node.columns, columnsTree),
		// A primary key among the columns is not part of the storage here.
		maybe(node.storage, (storage) => storageTree(node.columns?.primaryKey ? { ...storage, primaryKey: undefined } : storage)),
		maybe(node.storageSettings, settingsTree),
		comment,
		maybe(attributes, list),
		maybe(node.dictionary, dictionaryTree),
		maybe(node.select, unionTree),
		maybe(node.overrides, (overrides) => make("TableOverrideList", overrides.map(overrideTree))),
	];
	return make(named(node.attach ? "AttachQuery" : "CreateQuery", node), [...target(node), ...parts]);
}

// ALTER

function partitionTree({ value, id = "" }: Partition): TreeNode {
	return value ? make("Partition", [expressionTree(value)]) : make(["Partition_ID", id]);
}

const partTree = (node: PartitionOrPart): TreeNode => (node.kind === "part" ? text(node.name) : partitionTree(node));

/** What commands can consist of. */
interface CommandParts {
	column?: ColumnDeclaration;
	name?: Identifier | string;
	partition?: PartitionOrPart;
	expression?: Expression;
	index?: IndexDeclaration;
	constraint?: ConstraintDeclaration;
	where?: Expression;
	assignments?: Assignment[];
	comment?: string;
	ttl?: TtlElement[];
	settings?: SettingChange[];
	select?: SelectUnion;
	to?: Identifier | MoveDestination;
}

const indexTree = ({ expression, type }: IndexDeclaration): TreeNode =>
	make("Index", [expressionTree(expression), functionTree({ ...type, noBrackets: false })]);
const constraintTree = ({ expression }: ConstraintDeclaration): TreeNode => make("Constraint", [expressionTree(expression)]);

function commandTree(command: AlterCommand): TreeNode {
	const { kind } = command;
	const { name, partition, to, assignments, ...parts } = command as CommandParts;
	const type = kind === "freeze" || kind === "unfreeze" ? `${kind}_${partition ? "partition" : "all"}` : kind.replace("clear_", "drop_");
	const nameTree = typeof name === "object" && identifierTree(name);
	const partitionPart = maybe(partition, partTree);
	const children = [
		maybe(parts.column, columnTree),
		...(kind.endsWith("_index") ? [partitionPart, nameTree] : [nameTree, partitionPart]),
		maybe(parts.expression, expressionTree),
		maybe(parts.index, indexTree),
		maybe(parts.constraint, constraintTree),
		maybe(parts.where, expressionTree),
		maybe(assignments, (items) => list(items.map(({ column, expression }) => make(["Assignment", column], [expressionTree(expression)])))),
		maybe(parts.comment, text),
		maybe(parts.ttl, ttlTree),
		maybe(parts.settings, settingsTree),
		maybe(parts.select, unionTree),
		to !== undefined && "kind" in to && identifierTree(to),
	];
	return make(["AlterCommand", type.toUpperCase()], children);
}

// Other statements

type StatementOf<K, S = Statement> = S extends { kind: infer Kinds } ? (K extends Kinds ? S : never) : never;
type Trees = { [K in Statement["kind"]]: string | ((node: StatementOf<K>) => TreeNode) };

const explainNames = {
	ast: "EXPLAIN AST",
	syntax: "EXPLAIN SYNTAX",
	plan: "EXPLAIN",
	pipeline: "EXPLAIN PIPELINE",
	estimate: "EXPLAIN ESTIMATE",
	table_override: "EXPLAIN TABLE OVERRIDE",
	current_transaction: "EXPLAIN CURRENT TRANSACTION",
};
const showNames: Partial<Record<ShowQuery["what"], string>> = {
	processlist: "ShowProcesslistQuery",
	functions: "ShowFunctionsQuery",
	format_schemas: "ShowFormatSchemasQuery",
	disks: "ShowDisks",
	storage_policies: "ShowStoragePolicies",
	alerts: "ShowAlertsQuery",
	tasks: "ShowTasks",
	access: "ShowAccessQuery",
	privileges: "ShowPrivilegesQuery",
};
const objectNames = { stream: "Table", view: "View", dictionary: "Dictionary", database: "Database" };
const showCreateNames = {
	function: "SHOW CREATE FUNCTION",
	alert: "SHOW CREATE ALERT",
	task: "SHOW CREATE TASK",
	disk: "ShowCreateDiskQuery",
	format_schema: "SHOW CREATE FORMAT SCHEMA",
};
const pascalCase = (words: string): string => words.replace(/(?:^|_)(.)/g, (_, letter: string) => letter.toUpperCase());

/** The nodes of all statements; a text is the name of a node without children, apart from those for the output. */
const trees: Trees = {
	union: unionTree,
	create: createTree,
	create_function: ({ name, source, body, remote }) =>
		make(["CreateFunctionQuery", name], [identifier(name), maybe(source, text), maybe(body, expressionTree), maybe(remote, pairsTree)]),
	create_alert: ({ database, name, select }) =>
		make(["CreateAlertQuery", name], [maybe(database, identifierOf), identifier(name), selectTree(select)]),
	create_task: ({ database, name }) => make(["CreateTaskQuery", name], [maybe(database, identifierOf), identifier(name)]),
	create_named_collection: "CreateNamedCollectionQuery",
	alter_named_collection: "AlterNamedCollectionQuery",
	create_disk: ({ name, definition }) => make(["CreateDiskQuery", name], [functionTree(definition)]),
	create_storage_policy: ({ name }) => make(["CreateStoragePolicyQuery", name]),
	create_format_schema: ({ name, body }) => make(["CreateFormatSchemaQuery", name], [identifier(name), text(body)]),
	alter: (node) => make(named("AlterQuery", node), [list(node.commands.map(commandTree)), ...target(node)]),
	drop: (node) => make(named(`${pascalCase(node.action)}Query`, node), target(node)),
	drop_object: ({ object, database, name }) => {
		const hasNames = object === "alert" || object === "task";
		return make(`Drop${pascalCase(object)}Query`, hasNames ? [maybe(database, identifierOf), identifier(name)] : []);
	},
	rename: "Rename",
	optimize: (node) => {
		const { partition, final, deduplicate, database = "", table = "" } = node;
		const name = `${table}${final ? "_final" : ""}${deduplicate ? "_deduplicate" : ""}`;
		return make(["OptimizeQuery", database, name], [maybe(partition, partitionTree), ...target(node)]);
	},
	check: (node) => make(named("CheckQuery", node), target(node)),
	delete: (node) => make(named("DeleteQuery", node), [expressionTree(node.where), ...target(node)]),
	watch: (node) => make(`WatchQuery_${node.database ?? ""}_${node.table ?? ""}`, target(node)),
	insert: (node) => {
		const { columns, select, watch, settings } = node;
		const children = [maybeList(columns), maybe(select, unionTree), maybe(watch, statementTree), maybe(settings, settingsTree)];
		return make(named("InsertQuery", {}), [...target(node), ...children]);
	},
	set: ({ changes }) => settingsTree(changes),
	use: ({ database }) => make(["UseQuery", database]),
	transaction: "ASTTransactionControl",
	show: ({ what, where }) => make(showNames[what] ?? "ShowTables", what === "functions" ? [maybe(where, expressionTree)] : []),
	show_create: (node) => make(named(`ShowCreate${objectNames[node.object]}Query`, node), target(node)),
	exists: (node) => make(named(`Exists${objectNames[node.object]}Query`, node), target(node)),
	show_create_object: ({ object, database, name, parameters }) => {
		const names = target({ database, table: name, parameters: { database: parameters?.database, table: parameters?.name } });
		const hasName = object === "function" || object === "format_schema";
		return make(hasName ? `${showCreateNames[object]} ${name}` : showCreateNames[object], names);
	},
	describe: "DescribeQuery",
	describe_cache: "DescribeCacheQuery",
	explain: ({ type, settings, query, tableFunction, override }) =>
		make(
			["Explain", explainNames[type]],
			[maybe(settings, settingsTree), maybe(query, statementTree), maybe(tableFunction, functionTree), maybe(override, overrideTree)],
		),
	system: (node) => {
		// Reading the name of a dictionary adds it twice.
		const names = target(node);
		return make("SYSTEM query", node.command === "RELOAD DICTIONARY" ? [...names, ...names] : names);
	},
	kill: ({ where, sync }) => {
		const condition = expressionTree(where);
		return make(["KillQueryQuery", condition.id.join("_"), sync ? "SYNC" : "ASYNC"], [condition]);
	},
	unsubscribe: "UnsubscribeQuery",
	recover: "RecoverQuery",
	backup: "BackupQuery",
	restore: "RestoreQuery",
	create_user: "CreateUserQuery",
	create_role: "CreateRoleQuery",
	create_quota: "CreateQuotaQuery",
	create_row_policy: "CREATE ROW POLICY or ALTER ROW POLICY query",
	create_settings_profile: "CreateSettingsProfileQuery",
	drop_access_entity: ({ entity }) => make(`DROP ${entity.toUpperCase().replace("_", " ")} query`),
	grant: "GrantQuery",
	revoke: "GrantQuery",
	set_role: "SetRoleQuery",
	show_grants: "ShowGrantsQuery",
	show_access_entities: (node) => make(`SHOW ${shownEntities(node)} query`),
	show_create_access_entity: (node) => make(`SHOW CREATE ${shownEntities(node)} query`),
};

export function statementTree(node: Statement): TreeNode {
	const tree = trees[node.kind] as string | ((node: Statement) => TreeNode);
	const made = typeof tree === "string" ? make(tree) : tree(node);
	const output = "output" in node && node.kind !== "union" && node.kind !== "drop_object" ? outputTree(node.output) : [];
	return output.length > 0 ? make(made.id, [...made.children, ...output], { hash: made.hash }) : made;
}

// Text and hash

/** The answer of `EXPLAIN AST`: a line for each node, with one more space for each level. */
export function dumpTree(node: TreeNode): string {
	const lines: string[] = [];
	const write = ({ id, alias, children }: TreeNode, level: number) => {
		const count = children.length > 0 ? ` (children ${children.length})` : "";
		lines.push(`${" ".repeat(level)}${id.join(" ")}${alias ? ` (alias ${alias})` : ""}${count}\n`);
		for (const child of children) write(child, level + 1);
	};
	write(node, 0);
	return lines.join("");
}

function hashSelf(out: ByteWriter, { id, hash }: TreeNode): void {
	if (hash?.(out) !== false) out.text(id.join("_"));
}

function hashInto(out: ByteWriter, node: TreeNode): void {
	hashSelf(out, node);
	out.u64(BigInt(node.children.length));
	for (const child of node.children) hashInto(out, child);
}

/** Puts the first 8 bytes of a hash into the upper half of the number. */
export const swapHalves = (hash: bigint): bigint => (BigInt.asUintN(64, hash) << 64n) | BigInt.asUintN(64, hash >> 64n);

/** A hash that is equal for equal expressions; aliases do not count. The first 8 bytes are the upper half. */
export function treeHash(node: Expression | Statement): bigint {
	const out = new ByteWriter();
	hashInto(out, node.kind in trees ? statementTree(node as Statement) : expressionTree(node as Expression));
	return swapHalves(sipHash128(out.view()));
}
