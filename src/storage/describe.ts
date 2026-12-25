import type { Header, NameAndType } from "../common/block.ts";
import { checkCodec } from "../common/compression/index.ts";
import { DbError } from "../common/errors.ts";
import { ActionsDag } from "../interpreter/actions.ts";
import { describeAggregates } from "../interpreter/aggregate-calls.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { buildExpressions, type ExpressionOptions } from "../interpreter/expression.ts";
import {
	applyWithAlias,
	assertNoAggregates,
	collectAggregates,
	collectRequiredColumns,
	expandColumnList,
	markLegacyTuples,
	missingColumns,
	normalizeFunctionNames,
	normalizeQuery,
	orderForErrors,
	type RequiredColumns,
	type Rewritable,
} from "../interpreter/rewrite/index.ts";
import { QueryRewriteContext } from "../interpreter/rewrite-context.ts";
import { PreparedSets } from "../interpreter/set.ts";
import { call, identifier } from "../interpreter/tree.ts";
import {
	backQuote,
	type ConstraintDeclaration,
	cloneNode,
	columnName,
	type Expression,
	type FunctionCall,
	formatNode,
	type IndexDeclaration,
	type LiteralValue,
	type ProjectionDeclaration,
	type SelectQuery,
	type TtlElement,
} from "../parser/index.ts";
import { stateType } from "../processors/aggregation-params.ts";
import type { AggregateDescription } from "../processors/descriptions.ts";
import type { DataType } from "../types/index.ts";
import { findSubcolumn, hasDynamicSubcolumns } from "../types/subcolumns.ts";
import { ColumnsDescription } from "./columns.ts";
import type {
	ConstraintDescription,
	IndexDescription,
	KeyDescription,
	ProjectionDescription,
	TableMetadata,
	TableTtl,
	TtlAssignment,
	TtlDescription,
} from "./table.ts";

/** Name of the projection that every table with a partition key has without being asked. */
export const MINMAX_COUNT_PROJECTION = "_minmax_count_projection";

/** The elements of a key: `(a, b)` has two, and `tuple()` none. */
export function keyExpressions(definition: Expression | undefined): Expression[] {
	if (!definition) return [];
	if (definition.kind === "function" && definition.name === "tuple_cast") return definition.args.map(cloneNode);
	return [cloneNode(definition)];
}

/** Old and new parts have to have the same partition: `modulo` once worked in another way for negative numbers. */
export function useLegacyModulo(node: Expression): Expression {
	if (node.kind !== "function") return node;
	return { ...node, name: node.name === "modulo" ? "modulo_legacy" : node.name, args: node.args.map(useLegacyModulo) };
}

/** An expression that was made ready, with what is known about it. */
interface Analyzed {
	readonly expression: Expression;
	readonly required: RequiredColumns;
	readonly aggregates: readonly FunctionCall[];
}

/** Turns the expressions in the definition of a table into graphs over its columns. */
export class TableDescriber {
	readonly columns: ColumnsDescription;
	readonly context: QueryContext;
	readonly #rewriting: QueryRewriteContext;
	readonly #physical: Header;
	readonly #names: ReadonlySet<string>;

	constructor(columns: ColumnsDescription, context: QueryContext) {
		this.columns = columns;
		this.context = context;
		this.#rewriting = new QueryRewriteContext(context);
		this.#physical = columns.physical.map(({ name, type }) => ({ name, type }));
		this.#names = new Set(this.#physical.map(({ name }) => name));
	}

	/** Makes expressions that belong together ready to be computed over the physical columns. */
	#analyze(sources: readonly Expression[], aggregation = false): Analyzed[] {
		const list = sources.map((source) => {
			const { query } = normalizeQuery<Expression>(cloneNode(source), this.#names, this.#rewriting);
			if (this.context.settings.bool("legacy_column_name_of_tuple_literal")) markLegacyTuples(query);
			const aggregates = aggregation ? collectAggregates(query, this.#rewriting) : [];
			if (!aggregation) assertNoAggregates(query, "in wrong place", this.#rewriting);
			return { expression: query, required: collectRequiredColumns(query), aggregates };
		});
		this.#require(list);
		return list;
	}

	/** Throws if a column that is needed is not there. */
	#require(list: readonly { readonly expression: Rewritable; readonly required: RequiredColumns }[]): void {
		const isMissing = (name: string): boolean => !this.#names.has(name) && !this.#subcolumn(name);
		const names = list.flatMap(({ required }) => [...required.names]);
		if (!names.some(isMissing)) return;
		const text = list.map(({ expression }) => formatNode(expression)).join(", ");
		throw missingColumns(orderForErrors(names, isMissing), text, undefined, this.#physical.length > 0);
	}

	#subcolumn(name: string): NameAndType | undefined {
		return dynamicSubcolumn(this.#physical, name);
	}

	/** The columns of the table that are used, in the order of the table. */
	#inputs(required: readonly RequiredColumns[]): Header {
		const names = new Set(required.flatMap((one) => [...one.names]));
		const inputs = this.#physical.filter(({ name }) => names.has(name));
		for (const name of names) {
			const subcolumn = this.#names.has(name) ? undefined : this.#subcolumn(name);
			if (subcolumn) inputs.push(subcolumn);
		}
		return inputs;
	}

	#options(): ExpressionOptions {
		return { sets: new PreparedSets() };
	}

	/** A graph that adds the values of some expressions to the columns that they need. */
	#actions(list: readonly Analyzed[], project = false): ActionsDag {
		const expressions = list.map(({ expression }) => expression);
		const inputs = this.#inputs(list.map(({ required }) => required));
		return buildExpressions(expressions, inputs, this.context, { ...this.#options(), project });
	}

	/** Computes any expressions over the table's columns. Gives the graph and the names of the results. */
	expressions(list: readonly Expression[], project = false): { actions: ActionsDag; names: string[] } {
		const analyzed = this.#analyze(list);
		return { actions: this.#actions(analyzed, project), names: analyzed.map(({ expression }) => columnName(expression)) };
	}

	/** `additional` is a column that the engine puts behind the key by itself. */
	key(definition: Expression | undefined, additional?: string): KeyDescription | undefined {
		if (!definition) return undefined;
		const expressions = keyExpressions(definition);
		if (additional) expressions.push(identifierOf(additional));
		const { actions, names } = this.expressions(expressions);
		const types = names.map((name) => actions.get(name).type);
		for (const [i, type] of types.entries()) {
			if (type.isComparable) continue;
			const message = `Column ${backQuote(names[i]!)} with type ${type.name} is not allowed in key expression, it's not comparable`;
			throw new DbError("DATA_TYPE_CANNOT_BE_USED_IN_KEY", message);
		}
		return { definition, expressions, names, types, actions };
	}

	partitionKey(definition: Expression | undefined): KeyDescription | undefined {
		const key = definition && this.key(useLegacyModulo(definition));
		return key && { ...key, definition: definition! };
	}

	index(definition: IndexDeclaration): IndexDescription {
		const { name, type, granularity } = definition;
		if (name === "") throw new DbError("INCORRECT_QUERY", "Skip index must have name in definition.");
		if (!type) throw new DbError("INCORRECT_QUERY", "TYPE is required for index");
		if (type.parameters && type.parameters.length > 0) throw new DbError("INCORRECT_QUERY", "Index type cannot have parameters");
		const expressions = keyExpressions(definition.expression);
		const { actions } = this.expressions(expressions, true);
		const literals = type.args.map((argument): LiteralValue => {
			if (argument.kind !== "literal") throw new DbError("INCORRECT_QUERY", "Only literals can be skip index arguments");
			return argument.value;
		});
		return {
			definition,
			name,
			type: type.name.toLowerCase(),
			arguments: literals,
			expressions,
			names: actions.outputs.map((output) => output.name),
			types: actions.outputs.map((output) => output.type),
			actions,
			granularity: Number(granularity),
		};
	}

	/** What the constraint computes is looked at when it is needed: Proton only then says what is wrong with it. */
	constraint(definition: ConstraintDeclaration): ConstraintDescription {
		const { name, type, expression } = definition;
		let computed: { actions: ActionsDag; names: readonly string[] } | undefined;
		const compute = () => {
			computed ??= this.expressions([expression]);
			return computed;
		};
		return {
			definition,
			name,
			mode: type,
			expression,
			get actions() {
				return compute().actions;
			},
			get column() {
				return compute().names[0]!;
			},
		};
	}

	/** `TTL` of a column. */
	columnTtl(expression: Expression): TtlDescription {
		return { mode: "delete", ...this.#expiry(expression) };
	}

	#expiry(expression: Expression): Pick<TtlDescription, "expression" | "actions" | "column"> {
		const { actions, names } = this.expressions([expression]);
		const column = names[0]!;
		for (const node of actions.nodes) {
			if (node.function?.deterministic !== false) continue;
			const message = `TTL expression cannot contain non-deterministic functions, but contains function ${node.function.name}`;
			throw new DbError("BAD_ARGUMENTS", message);
		}
		const { type } = actions.get(column);
		if (type.id !== "datetime" && type.id !== "date") {
			throw new DbError("BAD_TTL_EXPRESSION", `TTL expression result column should have DateTime or Date type, but has ${type.name}`);
		}
		return { expression, actions, column };
	}

	#rowTtl(element: TtlElement, primaryKey: KeyDescription | undefined): TtlDescription {
		const { mode, destination, where, codec } = element;
		const rest: { -readonly [K in keyof TtlDescription]?: TtlDescription[K] } = {};
		if (mode === "delete" && where) {
			const { actions, names } = this.expressions([where]);
			rest.where = { actions, column: names[0]! };
		} else if (mode === "group_by") {
			rest.groupBy = this.#ttlGroups(element, primaryKey);
		} else if (mode === "recompress") {
			const { settings } = this.context;
			rest.codec = checkCodec(codec!, undefined, {
				allowSuspicious: settings.bool("allow_suspicious_codecs"),
				allowExperimental: settings.bool("allow_experimental_codecs"),
			});
		}
		return { mode, destination, ...this.#expiry(element.expression), ...rest };
	}

	#ttlGroups({ groupBy = [], set = [] }: TtlElement, primaryKey: KeyDescription | undefined): NonNullable<TtlDescription["groupBy"]> {
		const keyNames = primaryKey?.names ?? [];
		if (groupBy.length > keyNames.length || groupBy.some((node, i) => columnName(node) !== keyNames[i])) {
			throw new DbError("BAD_TTL_EXPRESSION", "TTL Expression GROUP BY key should be a prefix of primary key");
		}
		const keys = keyNames.slice(0, groupBy.length);
		const wanted: [column: string, value: Expression][] = [];
		const assigned = new Set<string>();
		for (const { column, expression } of set) {
			const value = cloneNode(expression);
			if (collectAggregates(value, this.#rewriting).length === 0) {
				const message = `Invalid expression for assignment of column ${column}. Should contain an aggregate function`;
				throw new DbError("BAD_TTL_EXPRESSION", message);
			}
			const type = this.#physical.find(({ name }) => name === column)?.type;
			if (!type) throw new DbError("NO_SUCH_COLUMN_IN_STREAM", `There is no physical column ${column} in stream`);
			wanted.push([column, call("_cast", value, { kind: "literal", value: { type: "string", value: type.name } })]);
			assigned.add(column);
		}
		if (assigned.size !== set.length) throw new DbError("BAD_TTL_EXPRESSION", "Multiple aggregations set for one column in TTL Expression");
		// All other columns take the value of any row, first those of the primary key, since they can be expressions.
		for (const [i, expression] of (primaryKey?.expressions ?? []).entries()) {
			if (i < keys.length || assigned.has(keyNames[i]!)) continue;
			wanted.push([keyNames[i]!, call("any", cloneNode(expression))]);
			assigned.add(keyNames[i]!);
		}
		for (const { name } of this.columns.ordinary) {
			if (!assigned.has(name) && !keys.includes(name)) wanted.push([name, call("any", identifier(name))]);
		}

		const aggregates: AggregateDescription[] = [];
		const assignments = wanted.map(([column, value]): TtlAssignment => {
			const [analyzed] = this.#analyze([value], true) as [Analyzed];
			const { found, results } = this.#aggregates([analyzed]);
			aggregates.push(...found);
			const actions = buildExpressions([analyzed.expression], results, this.context, this.#options());
			return { column, result: columnName(analyzed.expression), actions };
		});
		return { keys, aggregates, assignments };
	}

	/** The aggregate functions in some expressions, with columns for their results. */
	#aggregates(list: readonly Analyzed[]): { found: AggregateDescription[]; results: Header; arguments: ActionsDag } {
		const calls = new Map(list.flatMap(({ aggregates }) => aggregates.map((node) => [columnName(node), node] as const)));
		const dag = new ActionsDag(this.context, this.#inputs(list.map(({ required }) => required)));
		const found = describeAggregates([...calls.values()], dag, this.#options(), false);
		return { found, results: found.map(({ name, function: { resultType } }) => ({ name, type: resultType })), arguments: dag };
	}

	ttl(elements: readonly TtlElement[], primaryKey: KeyDescription | undefined): TableTtl {
		const list = elements.map((element) => this.#rowTtl(element, primaryKey));
		const plain = list.filter(({ mode, where }) => mode === "delete" && !where);
		if (plain.length > 1) {
			throw new DbError("BAD_TTL_EXPRESSION", "More than one DELETE TTL expression without WHERE expression is not allowed");
		}
		return {
			definition: elements,
			rows: plain[0],
			rowsWhere: list.filter(({ mode, where }) => mode === "delete" && where),
			moves: list.filter(({ mode }) => mode === "move"),
			recompression: list.filter(({ mode }) => mode === "recompress"),
			groupBy: list.filter(({ mode }) => mode === "group_by"),
		};
	}

	projection(definition: ProjectionDeclaration): ProjectionDescription {
		const { name, query } = definition;
		if (name === "") throw new DbError("INCORRECT_QUERY", "Projection must have name in definition.");
		if (!query) throw new DbError("INCORRECT_QUERY", "QUERY is required for projection");
		const { orderBy } = query;
		const made = this.#project({ kind: "select", ...cloneNode({ with: query.with, select: query.select, groupBy: query.groupBy }) });
		let sortingKey: KeyDescription | undefined;
		let columns = made.columns;
		if (made.kind === "aggregate") {
			if (orderBy) throw new DbError("ILLEGAL_PROJECTION", "When aggregation is used in projection, ORDER BY cannot be specified");
			const keys = made.keys.map((key) => identifierOf(key));
			const order = keys.length === 1 ? keys[0]! : call("tuple_cast", ...keys);
			if (keys.length > 0) sortingKey = new TableDescriber(ColumnsDescription.of(columns), this.context).key(order);
		} else {
			sortingKey = this.key(orderBy);
			// The key may need columns that the query does not have.
			const more = (sortingKey?.actions.required ?? []).filter((input) => !columns.some((column) => column.name === input.name));
			for (const column of more) made.actions.setOutput(made.actions.find(column.name) ?? made.actions.addInput(column.name, column.type));
			columns = [...columns, ...more];
		}
		for (const output of made.actions.outputs) {
			if (output.kind !== "constant") continue;
			throw new DbError("NOT_IMPLEMENTED", `Projections cannot contain constant columns: ${output.name}`);
		}
		return { definition, name, ...made, metadata: projectionMetadata(columns, sortingKey) };
	}

	/** The least and greatest values of the partition key's columns and of the first column of the primary key, and the number of rows. */
	minMaxCount(
		ranges: readonly string[],
		partitionKey: KeyDescription | undefined,
		primaryKey: KeyDescription | undefined,
	): ProjectionDescription {
		const measured: Expression[] = ranges.map((name) => identifierOf(name));
		if (primaryKey && primaryKey.expressions.length > 0) measured.push(cloneNode(primaryKey.expressions[0]!));
		const select = measured.flatMap((node) => [call("min", cloneNode(node)), call("max", cloneNode(node))]);
		select.push(call("count"));
		const groupBy = partitionKey?.expressions.map((node) => useLegacyModulo(node));
		const query: SelectQuery = { kind: "select", select, ...(groupBy && groupBy.length > 0 ? { groupBy } : {}) };
		const made = this.#project(query);
		const definition: ProjectionDeclaration = {
			kind: "projection",
			name: MINMAX_COUNT_PROJECTION,
			query: { kind: "projection_select", select, ...(groupBy && groupBy.length > 0 ? { groupBy } : {}) },
		};
		return { definition, name: definition.name, ...made, metadata: projectionMetadata(made.columns, undefined), implicit: true };
	}

	/** Works out what the query of a projection keeps. */
	#project(
		select: SelectQuery,
	): Pick<ProjectionDescription, "kind" | "required" | "actions" | "keys" | "aggregates"> & { columns: Header } {
		for (const key of ["with", "groupBy"] as const) if (select[key] === undefined) delete select[key];
		applyWithAlias(select);
		const none: Header = [];
		const table = {
			table: { database: "", table: "", alias: "" },
			columns: this.columns.ordinary,
			hidden: none,
			alias: none,
			materialized: none,
		};
		expandColumnList(select.select, table);
		const { query } = normalizeQuery(select, this.#names, this.#rewriting, { ignoreAlias: true });
		const required = collectRequiredColumns(query);
		this.#require([{ expression: query, required }]);
		const calls = collectAggregates(query, this.#rewriting);
		const inputs = this.#inputs([required]);
		const names = inputs.map(({ name }) => name);
		if (calls.length === 0 && !query.groupBy) {
			const actions = buildExpressions(query.select, inputs, this.context, { ...this.#options(), project: true });
			return { kind: "normal", required: names, actions, keys: [], aggregates: [], columns: uniqueOutputs(actions) };
		}
		const keys = (query.groupBy ?? []).map((node) => columnName(node)).filter((key, i, all) => all.indexOf(key) === i);
		const actions = buildExpressions(query.groupBy ?? [], inputs, this.context, this.#options());
		const aggregates = describeAggregates(calls, actions, this.#options(), false);
		const columns = [
			...keys.map((key) => ({ name: key, type: actions.get(key).type })),
			...aggregates.map((aggregate) => ({ name: aggregate.name, type: stateType(aggregate) })),
		];
		return { kind: "aggregate", required: names, actions, keys, aggregates, columns };
	}

	/** Brings names of functions to the ones that are kept in definitions. */
	normalizeNames<T extends Rewritable>(node: T): T {
		normalizeFunctionNames(node, this.#rewriting);
		return node;
	}
}

/** A column whose name has dots or anything else in it. */
export function identifierOf(name: string): Expression {
	return { kind: "identifier", parts: [name] };
}

function uniqueOutputs(actions: ActionsDag): Header {
	const seen = new Map<string, DataType>();
	for (const { name, type } of actions.outputs) if (!seen.has(name)) seen.set(name, type);
	actions.outputs = actions.outputs.filter(({ name }, i, all) => all.findIndex((output) => output.name === name) === i);
	return Array.from(seen, ([name, type]) => ({ name, type }));
}

function projectionMetadata(columns: Header, sortingKey: KeyDescription | undefined): TableMetadata {
	return { columns: ColumnsDescription.of(columns), comment: "", settings: [], sortingKey, primaryKey: sortingKey, version: 0 };
}

/** `column.path` of a column of type `json` or `dynamic`. Other subcolumns are found by the graph itself. */
function dynamicSubcolumn(columns: Header, name: string): NameAndType | undefined {
	const dot = name.indexOf(".");
	if (dot <= 0) return undefined;
	const column = columns.find((candidate) => candidate.name === name.slice(0, dot));
	const part = column && hasDynamicSubcolumns(column.type) ? findSubcolumn(column.type, name.slice(dot + 1)) : undefined;
	return part && { name, type: part.type };
}
