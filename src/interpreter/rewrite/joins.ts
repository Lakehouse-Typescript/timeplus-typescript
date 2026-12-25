import { LibcxxMap } from "../../aggregates/hash-map-order.ts";
import { DbError } from "../../common/errors.ts";
import {
	cloneNode,
	type Expression,
	type Identifier,
	type JoinKind,
	type JoinStrictness,
	type SelectQuery,
	type TablesElement,
} from "../../parser/ast.ts";
import { type Aliases, type TableAlias, type TableColumns, tablePrefix } from "../tables.ts";
import { call } from "../tree.ts";
import { collectAliases, lambdaParameterNames } from "./aliases.ts";
import type { RewriteContext } from "./context.ts";
import {
	chooseTableByColumn,
	columnMatches,
	columnOfTable,
	hasColumn,
	identifiersOf,
	lengthenName,
	tableOfExpression,
	transformColumns,
} from "./names.ts";
import { formatNode } from "./text.ts";
import { aliasOf, deltaColumn, nameOf, rewrite, visitChildren } from "./walk.ts";

/** Joins: which kind they are, and queries with more than one. */

type TableElement = TablesElement & { kind: "table" };
type Join = NonNullable<TableElement["join"]>;

export interface RewriteJoinsOptions {
	/** The query is to emit a changelog, so `*` has `_tp_delta`. */
	readonly changelog?: boolean;
	readonly isSubquery?: boolean;
}

/**
 * Turns `a CROSS JOIN b WHERE a.x = b.x` into an inner join, and `a JOIN b JOIN c` into `(SELECT … FROM a JOIN b) JOIN c`.
 * `tables` are all tables of the query in order. To be called if there is more than one.
 */
export function rewriteJoins(
	select: SelectQuery,
	tables: readonly TableColumns[],
	{ changelog = false, isSubquery = false }: RewriteJoinsOptions,
	context: RewriteContext,
): void {
	const aliases: Aliases = new Map();
	collectAliases({ kind: "select", with: select.with ?? [], select: select.select }, aliases, context.counters, false);
	crossToInner(select, tables, aliases, context.settings.number("cross_to_inner_join_rewrite"));
	if (hasSeveralJoins(select)) new JoinSplitter(select, tables, aliases, changelog, isSubquery).run();
}

/** Takes the parts of `a AND b AND c`. Nested ones come last, as in Proton. */
export function splitConjunction(node: Expression): Expression[] {
	const result = [node];
	for (let i = 0; i < result.length; ) {
		const part = result[i]!;
		if (part.kind === "function" && part.name === "and") {
			result.splice(i, 1);
			result.push(...part.args);
		} else i++;
	}
	return result;
}

function joinsOf(select: SelectQuery): (Join | undefined)[] {
	return (select.from ?? []).map((element) => (element.kind === "table" ? element.join : undefined));
}

function crossToInner(select: SelectQuery, tables: readonly TableColumns[], aliases: Aliases, level: number): void {
	const elements = select.from ?? [];
	if (elements.length < 2) return;
	const joins = joinsOf(select);
	const commas = new Set<number>();
	let hasUsing = false;
	for (const [i, join] of joins.entries()) {
		if (join?.type === "comma") {
			join.type = "cross";
			commas.add(i);
		}
		if (elements[i]!.kind === "array_join") return;
		if (!join?.using) continue;
		if (hasUsing) throw new DbError("NOT_IMPLEMENTED", "Multuple USING statements are not supported");
		hasUsing = true;
	}
	if (!level || !select.where) return;
	const conditions = conditionsForJoins(select.where, joins, tables, aliases);
	joins.forEach((join, i) => {
		if (join?.type !== "cross") return;
		const found = conditions.get(i);
		if (found) {
			join.type = "inner";
			join.strictness = "all";
			join.on = found.length === 1 ? cloneNode(found[0]!) : call("and", ...found.map(cloneNode));
		} else if (commas.has(i) && level > 1) {
			throw new DbError(
				"INCORRECT_QUERY",
				"Failed to rewrite comma join to INNER. Please, try to simplify WHERE section " +
					"or set the setting `cross_to_inner_join_rewrite` to 1 to allow slow CROSS JOIN for this case " +
					`(cannot rewrite '\nCROSS JOIN ...  WHERE ${formatNode(select.where!, true)}' to INNER JOIN)`,
			);
		}
	});
}

/** Finds the equalities of columns of two tables. The result is empty if there is anything that cannot be understood. */
function conditionsForJoins(
	where: Expression,
	joins: readonly (Join | undefined)[],
	tables: readonly TableColumns[],
	aliases: Aliases,
): Map<number, Expression[]> {
	const conditions = new Map<number, Expression[]>();
	const nothing = new Map<number, Expression[]>();
	for (const node of splitConjunction(where)) {
		if (node.kind === "function" && node.name === "equals") {
			if (node.args.length !== 2) return nothing;
			const [left, right] = node.args.map((argument) => tableOfExpression(argument, tables, aliases));
			if (left !== undefined && right !== undefined && left !== right) {
				const position = Math.max(left, right);
				if (!joins[position] || joins[position].on) return nothing;
				const list = conditions.get(position);
				if (list) list.push(node);
				else conditions.set(position, [node]);
			}
		}
		if (node.kind === "function") {
			if (identifiersOf(node).some(({ parts }) => parts.length === 1 && aliases.has(parts[0]!))) return nothing;
		} else if (node.kind !== "identifier" && node.kind !== "literal") return nothing;
	}
	return conditions;
}

/** Throws if there are several joins that cannot be split. */
function hasSeveralJoins(select: SelectQuery): boolean {
	const elements = select.from ?? [];
	const arrayJoins = elements.filter(({ kind }) => kind === "array_join").length;
	if (elements.length <= 2) return false;
	if (joinsOf(select).some((join) => join?.type === "comma")) {
		throw new DbError("NOT_IMPLEMENTED", "COMMA to CROSS JOIN rewriter is not enabled or cannot rewrite query");
	}
	if (elements.length - arrayJoins <= 2) return false;
	if (arrayJoins) throw new DbError("NOT_IMPLEMENTED", "Multiple JOIN does not support mix with ARRAY JOINs");
	return true;
}

/** Columns that a subquery has to hand on. */
class NeededColumns {
	readonly table: TableAlias;
	readonly plain = new LibcxxMap<true>();
	readonly likeAliases = new LibcxxMap<true>();
	/** Columns that are in several tables, with their new names. */
	readonly renamed = new LibcxxMap<string>();

	constructor(table: TableAlias) {
		this.table = table;
	}

	list(): Expression[] {
		const list: Expression[] = [];
		for (const names of [this.plain, this.likeAliases]) {
			for (const [name] of names.entries()) list.push({ kind: "identifier", parts: [name as string] });
		}
		const table = tablePrefix(this.table, false);
		for (const [name, alias] of this.renamed.entries()) list.push({ kind: "identifier", parts: [table, name as string], alias });
		return list;
	}
}

function addTo<V>(map: LibcxxMap<V>, key: string, value: V): void {
	if (map.get(key) === undefined) map.add(key, value);
}

/** The name becomes one part, and what is known about its table is forgotten. */
function setShortName(node: Identifier, name: string): void {
	const table = node.table ?? node.parts.at(-2);
	if (table) node.table = table;
	node.parts = [name];
	delete node.membership;
}

const subqueryAlias = "--.s";

/** Turns a query with several joins into subqueries with one join each. Columns that are in several tables get names such as `--t.x`. */
class JoinSplitter {
	readonly #select: SelectQuery;
	readonly #elements: TableElement[];
	readonly #tables: readonly TableColumns[];
	readonly #aliases: Aliases;
	readonly #changelog: boolean;
	readonly #isSubquery: boolean;

	constructor(select: SelectQuery, tables: readonly TableColumns[], aliases: Aliases, changelog: boolean, isSubquery: boolean) {
		this.#select = select;
		this.#elements = select.from as TableElement[];
		this.#tables = tables;
		this.#aliases = aliases;
		this.#changelog = changelog;
		this.#isSubquery = isSubquery;
	}

	run(): void {
		const elements = this.#elements;
		this.#expandAsterisks();
		const identifiers = columnsIn(this.#select);
		const pushedDown = this.#collectJoinColumns(identifiers);
		const needed = this.#shortenNames(identifiers);

		let left = elements[0]!;
		for (let i = 1; i < elements.length - 1; i++) {
			const first: Expression[] = i === 1 ? needed[0]!.list() : [{ kind: "qualified_asterisk", qualifier: [subqueryAlias] }];
			const query: SelectQuery = {
				kind: "select",
				select: [...first, ...needed[i]!.list(), ...pushedDown[i]!],
				from: [left, elements[i]!],
			};
			left = {
				kind: "table",
				table: {
					kind: "table_expression",
					subquery: { kind: "subquery", query: { kind: "union", queries: [query], modes: [] } },
					alias: subqueryAlias,
				},
			};
		}
		this.#select.from = [left, elements.at(-1)!];
	}

	#columnsOf(name: string, matches: (column: string) => boolean): Expression[] {
		const table = this.#tables.find((candidate) => tablePrefix(candidate.table, false) === name);
		if (!table) throw new DbError("UNKNOWN_IDENTIFIER", `Unknown qualified identifier: ${name}`);
		return table.columns.filter((column) => matches(column.name)).map((column) => columnOfTable(table.table, column.name));
	}

	#expandAsterisks(): void {
		const names = this.#tables.map(({ table }) => tablePrefix(table, false));
		const isShown = (column: string): boolean => column !== deltaColumn;
		this.#select.select = this.#select.select.flatMap((node) => {
			if (node.kind === "asterisk") {
				const columns = names.flatMap((name) => this.#columnsOf(name, isShown));
				if (this.#changelog) columns.push({ kind: "identifier", parts: [deltaColumn] });
				return transformColumns(columns, node.transformers);
			}
			if (node.kind === "qualified_asterisk")
				return transformColumns(this.#columnsOf(node.qualifier.join("."), isShown), node.transformers);
			if (node.kind !== "columns" || node.qualifier) return [node];
			const columns = node.list
				? node.list.map(cloneNode)
				: names.flatMap((name) => this.#columnsOf(name, columnMatches(node.pattern ?? "")));
			return transformColumns(columns, node.transformers);
		});
	}

	/** Adds the columns in `ON` to `identifiers`. Gives back, for each table, the expressions whose aliases are used in `ON`. */
	#collectJoinColumns(identifiers: Identifier[]): Expression[][] {
		const pushedDown: Expression[][] = this.#elements.map(() => []);
		const used = new LibcxxMap<Expression>();
		const usingNames = new Set<string>();
		this.#elements.forEach(({ join }, position) => {
			for (const key of join?.using ?? []) for (const node of columnsIn(key)) usingNames.add(nameOf(node));
			if (!join?.on) return;
			const columns = columnsIn(join.on);
			identifiers.push(...columns);
			if (position === this.#elements.length - 1) return;
			for (const column of columns) {
				const name = nameOf(column);
				const expression = this.#aliases.get(name);
				if (!expression || used.get(name)) continue;
				pushedDown[position]!.push(expression);
				used.add(name, expression);
			}
		});
		const names = new Map<string, Expression>();
		for (const [key, expression] of used.entries()) {
			const name = key as string;
			names.set(name, expression);
			const other = identifiersOf(expression).find((node) => this.#aliases.has(nameOf(node)));
			if (!other) continue;
			throw new DbError(
				"NOT_IMPLEMENTED",
				`Cannot rewrite JOINs. Alias '${name}' used in ON section depends on another alias '${nameOf(other)}'`,
			);
		}
		for (const name of usingNames) {
			if (names.has(name)) throw new DbError("NOT_IMPLEMENTED", `Cannot rewrite JOINs. Alias '${name}' appears both in ON and USING`);
		}
		// What the subqueries compute is only named here.
		rewrite(this.#select, (node) => {
			const alias = aliasOf(node);
			return alias && names.get(alias) === node ? { kind: "identifier", parts: [alias] } : node;
		});
		return pushedDown;
	}

	/** Takes the tables away from the names of columns where they are not needed, and renames columns that are in several tables. */
	#shortenNames(identifiers: readonly Identifier[]): NeededColumns[] {
		const tables = this.#tables;
		const aliases = this.#aliases;
		const needed = tables.map(({ table }) => new NeededColumns(table));
		/** These keep their name in the result. */
		const selected = new Set<Expression>(this.#select.select);
		const restored = new Set<string>();
		for (const node of identifiers) {
			const name = nameOf(node);
			const alias = aliases.get(name);
			const position = chooseTableByColumn(node, tables, alias !== undefined || name === deltaColumn);
			if (position === undefined) continue;
			const { table } = tables[position]!;
			const shortName = node.parts.at(-1)!;
			if (node.parts.length === 1) {
				addTo(alias ? needed[position]!.likeAliases : needed[position]!.plain, shortName, true);
				continue;
			}
			if (alias?.kind === "identifier" && fullName(alias) !== name) {
				throw new DbError("AMBIGUOUS_COLUMN_NAME", `Alias clashes with qualified column '${name}'`);
			}
			const clashes = aliases.has(shortName) || tables.filter((candidate) => hasColumn(candidate, shortName)).length > 1;
			const isNamed = selected.has(node) && (clashes || !this.#isSubquery);
			if (clashes) {
				lengthenName(node, table);
				if (position !== tables.length - 1) {
					const unique = `--${nameOf(node)}`;
					setShortName(node, unique);
					addTo(needed[position]!.renamed, shortName, unique);
				}
			} else {
				setShortName(node, shortName);
				addTo(needed[position]!.plain, shortName, true);
			}
			if (!isNamed || aliasOf(node)) continue;
			if (restored.has(name)) setShortName(node, name);
			else {
				node.alias = name;
				restored.add(name);
			}
		}
		return needed;
	}
}

function fullName(node: Identifier): string {
	return node.parts.length === 1 ? `${node.table ?? ""}.${nameOf(node)}` : nameOf(node);
}

/** The names of columns in a query or an expression, without those of its tables and subqueries and without parameters of lambdas. */
function columnsIn(root: SelectQuery | Expression): Identifier[] {
	const found: Identifier[] = [];
	const parameters: Set<string>[] = [];
	const visit = (node: Expression): Expression => {
		if (node.kind === "identifier") {
			const name = nameOf(node);
			if (!parameters.some((names) => names.has(name))) found.push(node);
		} else if (node.kind === "function" && node.name === "lambda") {
			parameters.push(new Set(lambdaParameterNames(node)));
			visit(node.args[1]!);
			parameters.pop();
		} else if (node.kind !== "subquery") visitChildren(node, { expression: visit });
		return node;
	};
	if (root.kind !== "select") visit(root);
	else visitChildren(root, { expression: (node, place) => (place === "from" || place === "array_join" ? node : visit(node)) });
	return found;
}

/** The join of a query. Throws if there are several. */
export function joinOf(select: SelectQuery): Join | undefined {
	const joins = joinsOf(select).filter((join) => join !== undefined);
	if (joins.length > 1) throw new DbError("NOT_IMPLEMENTED", "Multiple JOIN does not support the query.");
	return joins[0];
}

function defaultStrictness(context: RewriteContext): "any" | "all" {
	const setting = context.settings.string("join_default_strictness").toLowerCase();
	if (setting === "any" || setting === "all") return setting;
	throw new DbError("EXPECTED_ALL_OR_ANY", "Expected ANY or ALL in JOIN section, because setting (join_default_strictness) is empty");
}

/** Kind and strictness of the last join of a query, with `join_default_strictness`. Nothing is changed. */
export function joinKindAndStrictness(
	select: SelectQuery,
	context: RewriteContext,
): { type: JoinKind; strictness: JoinStrictness } | undefined {
	const join = joinsOf(select).findLast((candidate) => candidate !== undefined);
	if (!join) return undefined;
	const isCross = join.type === "cross" || join.type === "comma";
	return { type: join.type, strictness: join.strictness === "unspecified" && !isCross ? defaultStrictness(context) : join.strictness };
}

/** Fills in `join_default_strictness` and `any_join_distinct_right_table_keys`. */
export function resolveJoinStrictness(select: SelectQuery, context: RewriteContext): void {
	const join = joinOf(select);
	if (!join) return;
	if (join.strictness === "unspecified" && join.type !== "cross") join.strictness = defaultStrictness(context);
	if (context.settings.bool("any_join_distinct_right_table_keys")) {
		if ((join.strictness === "any" || join.strictness === "latest") && join.type === "inner") {
			join.strictness = "semi";
			join.type = "left";
		}
		if (join.strictness === "any") join.strictness = "right_any";
	} else if (join.strictness === "any" && join.type === "full") {
		throw new DbError("NOT_IMPLEMENTED", "ANY FULL JOINs are not implemented");
	}
}
