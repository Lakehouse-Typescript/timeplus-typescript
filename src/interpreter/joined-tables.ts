import type { Header, NameAndType } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import type { FunctionCall, SelectQuery, SelectUnion, TableExpression } from "../parser/ast.ts";
import { formatNode } from "../parser/index.ts";
import type { Table, TableId } from "../storage/table.ts";
import { subcolumnsOf } from "../types/subcolumns.ts";
import type { QueryContext } from "./context.ts";
import { findTable, getTable, resolveTableId, runTableFunction } from "./find-table.ts";
import { describeQuery, type SelectOptions } from "./query.ts";
import { joinOf } from "./rewrite/index.ts";
import { TableJoin } from "./table-join.ts";
import type { TableAlias, TableColumns } from "./tables.ts";

const sequenceColumn = "_tp_sn";
/** Columns that every stream has and that `*` leaves out unless it is asked for them. */
const reservedColumns = new Set(["_tp_time", sequenceColumn, "_tp_index_time"]);

const noAlias: TableAlias = { database: "", table: "", alias: "" };

/** The table expressions of a query, the first one first. */
export function tableExpressions(select: SelectQuery): TableExpression[] {
	return (select.from ?? []).flatMap((element) => (element.kind === "table" ? [element.table] : []));
}

/** Parts of the columns under names of their own, such as `a.size0`. */
export function withSubcolumns(columns: readonly NameAndType[]): NameAndType[] {
	return columns.flatMap(({ name, type }) => subcolumnsOf(type).map((part) => ({ name: `${name}.${part.name}`, type: part.type })));
}

function unique(columns: readonly NameAndType[]): NameAndType[] {
	const names = new Set<string>();
	return columns.filter(({ name }) => !names.has(name) && names.add(name));
}

const plain = (columns: Iterable<NameAndType>): NameAndType[] => Array.from(columns, ({ name, type }) => ({ name, type }));

/** The tables of `FROM` with what is known about them. */
export class JoinedTables {
	readonly #context: QueryContext;
	readonly #options: SelectOptions;
	#select: SelectQuery;
	#expressions: TableExpression[];
	tables: TableColumns[] = [];

	constructor(select: SelectQuery, context: QueryContext, options: SelectOptions) {
		this.#context = context;
		this.#options = options;
		this.#select = select;
		this.#expressions = tableExpressions(select);
	}

	/** Takes the tables anew after the query was rewritten. */
	reset(select: SelectQuery): void {
		this.#select = select;
		this.#expressions = tableExpressions(select);
	}

	get left(): TableExpression | undefined {
		return this.#expressions[0];
	}

	get right(): TableExpression | undefined {
		return this.#expressions[1];
	}

	get leftSubquery(): SelectUnion | undefined {
		return this.left?.subquery?.query;
	}

	get leftId(): TableId {
		const table = this.left?.table;
		return table ? resolveTableId(table, this.#context) : { database: "system", name: "one" };
	}

	/** The first table, `system.one` if the query has no `FROM`; nothing if it is a subquery. */
	async leftTable(): Promise<Table | undefined> {
		if (this.leftSubquery) return undefined;
		if (this.left?.func) return this.#runFunction(this.left.func, this.#select);
		return getTable(this.leftId, this.#context);
	}

	/** Functions that stand around a query, as in `table((SELECT …))`, only work if the query comes from `WITH` and has a name. */
	async #runFunction(func: FunctionCall, select?: SelectQuery): Promise<Table> {
		const table = await runTableFunction(func, this.#context, { select });
		if (table.id.name === "") throw new DbError("UNKNOWN_STREAM", "Both stram name and UUID are empty");
		return table;
	}

	/** Finds out the columns of all tables. Returns false if there are none. */
	async resolve(): Promise<boolean> {
		const { settings } = this.#context;
		const tables: TableColumns[] = [];
		for (const expression of this.#expressions) tables.push(await this.#describe(expression));
		this.tables = tables;
		if (settings.bool("joined_subquery_requires_alias") && tables.length > 1) {
			const nameless = tables.findIndex(({ table }) => !table.table && !table.alias);
			if (nameless >= 0) {
				throw new DbError(
					"ALIAS_REQUIRED",
					"No alias for subquery or table function in JOIN (set joined_subquery_requires_alias=0 to disable restriction). " +
						`While processing '${formatNode(this.#expressions[nameless]!.subquery ?? this.#expressions[nameless]!.func!)}'`,
				);
			}
		}
		return tables.length > 0;
	}

	async #describe({ table, func, subquery, alias = "" }: TableExpression): Promise<TableColumns> {
		const { settings } = this.#context;
		if (subquery) {
			const options = { isSubquery: true, parameterizedView: this.#options.parameterizedView };
			const { header, facts } = await describeQuery(subquery.query, formatNode(subquery.query), this.#context, options);
			const columns = unique(header);
			const named = subquery.cteName ? { database: this.#context.currentDatabase, table: subquery.cteName } : {};
			return { table: { ...noAlias, ...named, alias }, columns, hidden: withSubcolumns(columns), alias: [], materialized: [], facts };
		}
		const source = table ? getTable(resolveTableId(table, this.#context), this.#context) : await this.#runFunction(func!);
		const description = source.queryMetadata.columns;
		const materialized = plain(description.materialized);
		const aliases = plain(description.aliases);
		let columns = unique(plain(description.ordinary));
		let hiddenOnes: NameAndType[] = [];
		if (!source.proxiesQuery) {
			const withSequence = settings.bool("asterisk_include_tp_sn_column");
			const withReserved = settings.bool("asterisk_include_reserved_columns");
			const isHidden = ({ name }: NameAndType): boolean =>
				name === sequenceColumn ? !withSequence : !withReserved && reservedColumns.has(name);
			hiddenOnes = columns.filter(isHidden);
			columns = columns.filter((column) => !isHidden(column));
		}
		const all = this.#options.withAllColumns;
		const id = table && { database: table.parts.at(-2) ?? this.#context.currentDatabase, table: table.parts.at(-1)! };
		return {
			table: { ...noAlias, ...id, alias },
			columns,
			hidden: [...materialized, ...aliases, ...source.virtuals, ...hiddenOnes, ...withSubcolumns(columns)],
			alias: all || settings.bool("asterisk_include_alias_columns") ? aliases : [],
			materialized: all || settings.bool("asterisk_include_materialized_columns") ? materialized : [],
			facts: await source.facts(this.#context),
		};
	}

	/** Describes a table that the query does not name, or rows that are there already. */
	useColumns(table: Table | undefined, header: Header): void {
		const description = table?.queryMetadata.columns;
		this.tables = [
			{
				table: noAlias,
				columns: description ? plain(description.ordinary) : header,
				hidden: description ? [...plain(description.materialized), ...plain(description.aliases), ...table!.virtuals] : [],
				alias: [],
				materialized: [],
			},
		];
	}

	/** Prepares the join, if the query has one, and looks for a right side that needs no reading. */
	makeJoin(select: SelectQuery): TableJoin | undefined {
		if (this.tables.length < 2) return undefined;
		const { settings } = this.#context;
		const join = new TableJoin(settings);
		const right = this.#expressions[1]!;
		const syntax = joinOf(select)!;
		if (right.table) {
			const table = findTable(resolveTableId(right.table, this.#context), this.#context);
			const direct = join.isEnabled("direct") || join.isEnabled("default");
			if (table?.engine === "Join") join.joinTable = table;
			else if (table?.features.keyValue && direct) join.keyValueTable = table;
			if (table && (syntax.type === "cross" || syntax.type === "comma") && join.isEnabled("direct")) join.crossTable = table;
		}
		if (!join.isSpecial && settings.bool("enable_optimize_predicate_expression")) {
			// Conditions can be pushed into a subquery, but not into a table.
			const { table, alias } = right;
			if (table?.parts.length === 1 && !alias && syntax.type !== "cross" && syntax.strictness !== "asof") {
				const query: SelectQuery = {
					kind: "select",
					select: [{ kind: "asterisk" }],
					from: [{ kind: "table", table: { kind: "table_expression", table } }],
				};
				right.subquery = { kind: "subquery", query: { kind: "union", queries: [query], modes: [] } };
				right.alias = table.parts[0]!;
				delete right.table;
			}
		}
		return join;
	}
}
