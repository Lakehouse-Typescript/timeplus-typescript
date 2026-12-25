import type { NameAndType } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import {
	backQuote,
	type ColumnsMatcher,
	type ColumnsTransformer,
	cloneNode,
	columnName,
	type Expression,
	type FunctionCall,
	type Identifier,
	type Literal,
	type SelectQuery,
} from "../../parser/index.ts";
import type { DataType } from "../../types/index.ts";
import { type Aliases, type TableAlias, type TableColumns, tablePrefix } from "../tables.ts";
import { call } from "../tree.ts";
import type { Rewritable } from "./context.ts";
import { queryParameters } from "./parameters.ts";
import { aliasOf, columnOf, deltaColumn, eventTimeColumn, nameOf, rewrite, setAlias, visitChildren } from "./walk.ts";

/** Finding out which table a column belongs to, and bringing its name into the short form. */

// How well a name fits to a table; the best one wins.
const NO_MATCH = 0;
const COLUMN_NAME = 1;
const TABLE_NAME_BUT_ALIASED = 2;
const TABLE_NAME = 3;
const DATABASE_AND_TABLE = 4;
const TABLE_ALIAS = 5;

function matchTable({ parts }: Identifier, { database, table, alias }: TableAlias): number {
	if (parts.length >= 3 && parts[0] === database && parts[1] === table) return DATABASE_AND_TABLE;
	if (parts.length < 2) return NO_MATCH;
	if (parts[0] === alias) return TABLE_ALIAS;
	if (parts[0] === table) return alias ? TABLE_NAME_BUT_ALIASED : TABLE_NAME;
	return NO_MATCH;
}

/** Position of the table that a name such as `t.x` belongs to. Throws if several fit equally well, unless `allowAmbiguous`. */
export function chooseTable(
	node: Identifier,
	tables: readonly { readonly table: TableAlias }[],
	allowAmbiguous = false,
	fallback?: (position: number) => boolean,
): number | undefined {
	let best = NO_MATCH;
	let position = 0;
	let ambiguous = false;
	tables.forEach(({ table }, i) => {
		let match = matchTable(node, table);
		if (match === NO_MATCH && fallback?.(i)) match = COLUMN_NAME;
		if (match === NO_MATCH) return;
		if (match > best) {
			best = match;
			position = i;
			ambiguous = false;
		} else if (match === best) ambiguous = true;
	});
	if (best === NO_MATCH) return undefined;
	if (!ambiguous) return position;
	if (!allowAmbiguous) throw new DbError("AMBIGUOUS_COLUMN_NAME", `Ambiguous column '${nameOf(node)}'`);
	return undefined;
}

/** All columns of a table that can be named. */
export function hasColumn(table: TableColumns, name: string): boolean {
	const named = (column: NameAndType): boolean => column.name === name;
	return table.columns.some(named) || table.hidden.some(named) || table.alias.some(named) || table.materialized.some(named);
}

/** Like {@link chooseTable}, but short names are looked up among the columns. */
export function chooseTableByColumn(node: Identifier, tables: readonly TableColumns[], allowAmbiguous = false): number | undefined {
	return chooseTable(node, tables, allowAmbiguous, (i) => node.parts.length === 1 && hasColumn(tables[i]!, node.parts[0]!));
}

/** Position of the table of a column, by what was found out before or by its name. */
export function tableOfIdentifier(node: Identifier, tables: readonly TableColumns[]): number | undefined {
	return node.membership ?? chooseTableByColumn(node, tables, true);
}

/** All identifiers in an expression, also in its subqueries. */
export function identifiersOf(root: Rewritable): Identifier[] {
	const found: Identifier[] = [];
	rewrite(
		root,
		(node) => {
			if (node.kind === "identifier") found.push(node);
			return node;
		},
		{ subqueries: true },
	);
	return found;
}

/** Position of the only table that an expression reads, or nothing if there are several, none, or it cannot be told. */
export function tableOfExpression(node: Expression, tables: readonly TableColumns[], aliases: Aliases): number | undefined {
	let result: number | undefined;
	for (const found of identifiersOf(node)) {
		if (found.parts.length === 1 && aliases.has(found.parts[0]!)) return undefined;
		const position = tableOfIdentifier(found, tables);
		if (position === undefined || (result !== undefined && result !== position)) return undefined;
		result = position;
	}
	return result;
}

function partsToStrip(node: Identifier, table: TableAlias): number {
	const match = matchTable(node, table);
	return match === DATABASE_AND_TABLE ? 2 : match === NO_MATCH ? 0 : 1;
}

/** The name without the table in front. */
export function nameWithoutTable(node: Identifier, table: TableAlias): string {
	return node.parts.slice(partsToStrip(node, table)).join(".");
}

/** Gives an identifier a name of one part. It is still known of which table it was. */
export function setShortName(node: Identifier, name: string): void {
	const table = node.table ?? node.parts.at(-2);
	if (table) node.table = table;
	node.parts = [name];
	delete node.membership;
}

/** `db.t.x` or `t.x` → `x` */
export function shortenName(node: Identifier, table: TableAlias): void {
	const strip = partsToStrip(node, table);
	if (!strip) return;
	node.table ??= node.parts.at(-2)!;
	node.parts = node.parts.slice(strip);
}

/** `x` → `t.x`, with the last part of the name only. */
export function lengthenName(node: Identifier, table: TableAlias): void {
	const prefix = tablePrefix(table, false);
	if (!prefix) return;
	node.parts = [prefix, node.parts.at(-1)!];
	node.table = prefix;
}

function lengthenNestedName(node: Identifier, table: TableAlias): void {
	const prefix = tablePrefix(table, false);
	if (!prefix) return;
	node.parts = [prefix, ...node.parts.slice(partsToStrip(node, table))];
	node.table = prefix;
}

/** Makes the name of a column from the name of its table and its own, which may have dots. */
export function columnOfTable(table: TableAlias, name: string): Identifier {
	const prefix = tablePrefix(table, false);
	return prefix ? { kind: "identifier", parts: [prefix, name], table: prefix } : { kind: "identifier", parts: [name] };
}

/** True if `t.*` means this table. */
export function qualifierMatches(qualifier: readonly string[], { database, table, alias }: TableAlias): boolean {
	if (qualifier.length > 2) throw new DbError("INVALID_IDENTIFIER", `Invalid identifier ${backQuote(qualifier.join("."))}`);
	if (qualifier.length === 1) {
		if (table && qualifier[0] === table) return true;
		if (alias) return qualifier[0] === alias;
		return !database && qualifier[0] === table;
	}
	return qualifier[0] === database && qualifier[1] === table;
}

/** A pattern of `COLUMNS('…')`. Names are byte strings, and so is the pattern. */
function columnPattern(pattern: string): RegExp {
	try {
		const flags = /^\(\?([imsU]+)\)/.exec(pattern);
		if (!flags) return new RegExp(pattern);
		return new RegExp(pattern.slice(flags[0].length), flags[1]!.replace("U", ""));
	} catch (error) {
		throw new DbError("CANNOT_COMPILE_REGEXP", `COLUMNS pattern ${pattern} cannot be compiled: ${(error as Error).message}`);
	}
}

/** Tells whether a column is meant by `COLUMNS('pattern')`. */
export function columnMatches(pattern: string): (name: string) => boolean {
	const regexp = columnPattern(pattern);
	return (name) => regexp.test(name);
}

/** Applies `APPLY`, `EXCEPT` and `REPLACE` to a list of columns. */
export function transformColumns(columns: Expression[], transformers: readonly ColumnsTransformer[] | undefined): Expression[] {
	for (const transformer of transformers ?? []) columns = transform(columns, transformer);
	return columns;
}

function transform(columns: Expression[], transformer: ColumnsTransformer): Expression[] {
	switch (transformer.kind) {
		case "apply":
		case "apply_lambda":
			return columns.map((column) => {
				const name = aliasOf(column) || (column.kind === "identifier" ? column.parts.at(-1)! : columnName(column));
				let result: Expression;
				if (transformer.kind === "apply") {
					result = call(transformer.functionName, column);
					if (transformer.parameters) result.parameters = transformer.parameters;
				} else result = replaceIdentifiers(cloneNode(transformer.body), (node) => nameOf(node) === transformer.parameter, column);
				return transformer.prefix ? setAlias(result, transformer.prefix + name) : result;
			});
		case "except":
			return exceptColumns(columns, transformer);
		case "replace":
			return replaceColumns(columns, transformer);
	}
}

/** Puts copies of a column in place of names below the root. */
function replaceIdentifiers(root: Expression, matches: (node: Identifier) => boolean, column: Expression): Expression {
	const visit = (node: Expression): Expression => {
		if (node.kind === "identifier") return matches(node) ? cloneNode(column) : node;
		visitChildren(node, { expression: visit });
		return node;
	};
	visitChildren(root, { expression: visit });
	return root;
}

function exceptColumns(columns: Expression[], { names, pattern, strict }: ColumnsTransformer & { kind: "except" }): Expression[] {
	if (pattern) {
		const regexp = columnPattern(pattern);
		return columns.filter((column) => column.kind !== "identifier" || !regexp.test(column.parts.at(-1)!));
	}
	const expected = new Set(names);
	// Each name takes away one column.
	const result = columns.filter((column) => column.kind !== "identifier" || !expected.delete(column.parts.at(-1)!));
	if (strict && expected.size) {
		const missing = [...expected].sort().map((name) => ` ${name}`);
		throw new DbError("NO_SUCH_COLUMN_IN_STREAM", `Columns transformer EXCEPT expects following column(s) :${missing.join("")}`);
	}
	return result;
}

function replaceColumns(columns: Expression[], { replacements, strict }: ColumnsTransformer & { kind: "replace" }): Expression[] {
	const byName = new Map<string, Expression>();
	for (const { name, expression } of replacements) {
		if (byName.has(name)) {
			throw new DbError(
				"ILLEGAL_TYPE_OF_ARGUMENT",
				"Expressions in columns transformer REPLACE should not contain the same replacement more than once",
			);
		}
		byName.set(name, expression);
	}
	const result = columns.map((column) => {
		const name = column.kind === "identifier" ? column.parts.at(-1)! : aliasOf(column);
		const expression = byName.get(name);
		if (!expression) return column;
		byName.delete(name);
		if (column.kind === "identifier") return setAlias(cloneNode(expression), name);
		setAlias(column, "");
		return setAlias(
			replaceIdentifiers(cloneNode(expression), (node) => node.parts.at(-1) === name, column),
			name,
		);
	});
	if (strict && byName.size) {
		throw new DbError(
			"NO_SUCH_COLUMN_IN_STREAM",
			`Columns transformer REPLACE expects following column(s) : ${[...byName.keys()].sort().join(", ")}`,
		);
	}
	return result;
}

function isMatcher(node: Expression): boolean {
	return node.kind === "asterisk" || node.kind === "qualified_asterisk" || (node.kind === "columns" && !node.qualifier);
}

interface Scope {
	readonly sourceColumns: ReadonlySet<string>;
	readonly tables: readonly TableColumns[];
	readonly changelog: boolean;
	/** Columns of `USING`: `*` shows them once. */
	readonly usingColumns: Set<string>;
}

/** Puts columns in place of `*`, `t.*` and `COLUMNS(…)` in a list. */
function expandList(list: Expression[] | undefined, scope: Scope): void {
	if (!list?.some(isMatcher) || !scope.tables.length) return;
	const expanded = list.flatMap((node) => {
		switch (node.kind) {
			case "asterisk":
				return transformColumns(allColumns(scope), node.transformers);
			case "qualified_asterisk":
				return transformColumns(columnsOfQualifier(node.qualifier, scope), node.transformers);
			case "columns":
				return node.qualifier ? [node] : transformColumns(matchingColumns(node, scope), node.transformers);
			default:
				return [node];
		}
	});
	list.splice(0, list.length, ...expanded);
}

function allColumns({ tables, usingColumns, changelog }: Scope): Expression[] {
	const result: Expression[] = [];
	tables.forEach(({ table, columns, alias, materialized }, position) => {
		for (const { name } of [...columns, ...alias, ...materialized]) {
			// Joined rows have a `_tp_delta` of their own.
			if (name === deltaColumn && tables.length > 1) continue;
			if (position === 0 || !usingColumns.has(name)) result.push(columnOfTable(table, name));
		}
	});
	if (changelog) result.push({ kind: "identifier", parts: [deltaColumn] });
	return result;
}

function columnsOfQualifier(qualifier: readonly string[], { tables }: Scope): Expression[] {
	const found = tables.find(({ table }) => qualifierMatches(qualifier, table));
	if (!found) throw new DbError("UNKNOWN_IDENTIFIER", `Unknown qualified identifier: ${qualifier.join(".")}`);
	return found.columns
		.filter(({ name }) => name !== deltaColumn || tables.length === 1)
		.map(({ name }) => columnOfTable(found.table, name));
}

function matchingColumns({ list, pattern = "" }: ColumnsMatcher, { tables, usingColumns }: Scope): Expression[] {
	if (list) return list.map(cloneNode);
	const regexp = columnPattern(pattern);
	return tables.flatMap(({ table, columns }, position) =>
		columns
			.filter(({ name }) => regexp.test(name) && (position === 0 || !usingColumns.has(name)))
			.map(({ name }) => columnOfTable(table, name)),
	);
}

/** True if `name` is a column or an element of a tuple with names. */
function matchesColumn(name: string, column: string, type: DataType): boolean {
	if (!name.startsWith(column)) return false;
	if (name.length === column.length) return true;
	if (type.id !== "tuple" || name[column.length] !== ".") return false;
	const { hasNames, names, elements } = type as DataType & { hasNames: boolean; names: readonly string[]; elements: readonly DataType[] };
	const rest = name.slice(column.length + 1);
	return hasNames && names.some((element, i) => matchesColumn(rest, element, elements[i]!));
}

function isUnknown(node: Identifier, { table, columns, hidden }: TableColumns, { sourceColumns }: Scope): boolean {
	const name = nameWithoutTable(node, table);
	const matches = (column: NameAndType): boolean => matchesColumn(name, column.name, column.type);
	if (columns.some(matches) || hidden.some(matches) || sourceColumns.has(name)) return false;
	return columns.length > 0;
}

function translateIdentifier(node: Identifier, scope: Scope): void {
	if (node.isTable) return;
	const shortName = node.parts.at(-1)!;
	const position = chooseTable(node, scope.tables, scope.usingColumns.has(shortName));
	if (position === undefined) return;
	const found = scope.tables[position]!;
	if (isUnknown(node, found, scope)) {
		throw new DbError("UNKNOWN_IDENTIFIER", `There's no column '${nameOf(node)}' in stream '${tablePrefix(found.table, false)}'`);
	}
	node.membership = position;
	// Names of joined tables stay long if the first table has a column with the same name.
	if (position && scope.sourceColumns.has(shortName)) lengthenName(node, found.table);
	else if (position && scope.sourceColumns.has(nameWithoutTable(node, found.table))) lengthenNestedName(node, found.table);
	else shortenName(node, found.table);
}

/** `*` as an argument means nothing at all for some functions. */
function translateCall({ name, args }: FunctionCall, { tables }: Scope): void {
	const lower = name.toLowerCase();
	const isAsterisk = (position: number): boolean => args[position]?.kind === "asterisk";
	if ((lower === "count" || lower === "countstate" || lower === "__count_retract") && args.length === 1 && isAsterisk(0)) args.pop();
	else if (lower === "count_if" && args.length === 2 && isAsterisk(0)) args.shift();
	else if (lower === "array_element" && args.length === 2 && isAsterisk(1)) args.pop();
	else if (lower === "date_diff_within" && args.length === 1) {
		if (tables.length !== 2) throw new DbError("NOT_IMPLEMENTED", "Multiple stream to stream join is not supported");
		if (!tables.every((table) => hasColumn(table, eventTimeColumn))) {
			const text = columnName(call(name, ...args));
			throw new DbError("SYNTAX_ERROR", `Function ${lower} takes 3 arguments, but got '${text}' instead`);
		}
		for (const { table } of tables) args.push({ kind: "identifier", parts: [table.alias || table.table, eventTimeColumn] });
	}
}

function usingColumnName(key: Expression): string {
	if (key.kind === "identifier") return nameOf(key);
	if (key.kind === "literal") return columnName(key as Literal);
	const alias = aliasOf(key);
	if (!alias) {
		throw new DbError("UNSUPPORTED_JOIN_KEYS", `Wrong key in USING. Expected identifier or alias, got: ${describeNode(key)}`);
	}
	return alias;
}

function describeNode(node: Expression): string {
	return node.kind === "function" ? `Function_${node.name}` : node.kind === "subquery" ? "Subquery" : node.kind;
}

function translate(root: Rewritable, scope: Scope): void {
	const visit = (node: Expression): Expression => {
		if (node.kind === "identifier") translateIdentifier(node, scope);
		else if (node.kind === "function") {
			translateCall(node, scope);
			expandList(node.args, scope);
			expandList(node.parameters, scope);
			expandList(node.window?.partitionBy, scope);
		} else if (node.kind === "union") return node;
		visitChildren(node, { expression: visit });
		return node;
	};
	if (root.kind !== "select") {
		visit(root);
		return;
	}
	for (const list of [root.select, root.partitionBy, root.shuffleBy, root.groupBy, ...(root.groupingSets ?? [])]) expandList(list, scope);
	expandList(root.distinctOn, scope);
	expandList(root.limitBy?.by, scope);
	for (const { definition } of root.windows ?? []) expandList(definition.partitionBy, scope);
	for (const element of root.from ?? []) expandList(element.kind === "array_join" ? element.expressions : element.join?.using, scope);
	visitChildren(root, { expression: visit });
}

/**
 * Brings names such as `db.table.column` and `alias.column` into their short form and puts the columns in place of `*`, `t.*` and `COLUMNS(…)`.
 * `sourceColumns` are the names of all columns of the first table. `changelog`: the rows of the join have `_tp_delta`.
 */
export function translateQualifiedNames(
	select: SelectQuery,
	sourceColumns: ReadonlySet<string>,
	tables: readonly TableColumns[],
	changelog = false,
): void {
	const usingColumns = new Set<string>();
	const join = select.from?.findLast((element) => element.kind === "table" && element.join);
	if (join?.kind === "table") for (const key of join.join?.using ?? []) usingColumns.add(usingColumnName(key));
	translate(select, { sourceColumns, tables, changelog, usingColumns });
	if (select.select.length) return;
	const parameters = queryParameters(select);
	if (parameters.size) {
		const names = Array.from(parameters.keys(), backQuote).join(", ");
		throw new DbError("UNKNOWN_QUERY_PARAMETER", `Query parameter(s) are not set: ${names}`);
	}
	throw new DbError("EMPTY_LIST_OF_COLUMNS_QUERIED", "Empty list of columns in SELECT query");
}

/** Puts the columns of a table in place of `*` and the like in the list of columns of an `INSERT`. */
export function expandColumnList(columns: Expression[], table: TableColumns): void {
	const scope: Scope = { sourceColumns: new Set(), tables: [table], changelog: false, usingColumns: new Set() };
	expandList(columns, scope);
	for (const node of columns) if (columnOf(node) !== undefined) translateIdentifier(node as Identifier, scope);
}
