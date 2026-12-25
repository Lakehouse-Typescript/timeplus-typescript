import type { Header, NameAndType } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import { findFunction } from "../functions/function.ts";
import { ActionsDag } from "../interpreter/actions.ts";
import { castFunction } from "../interpreter/cast.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { parseParameter } from "../interpreter/parameters.ts";
import { describeQuery, interpretQuery } from "../interpreter/query.ts";
import { queryParameters, replaceQueryParameters, rewriteAsChangelogQuery } from "../interpreter/rewrite/index.ts";
import { deltaColumn } from "../interpreter/rewrite/walk.ts";
import type { SelectUnion } from "../parser/ast.ts";
import { cloneNode, formatNode } from "../parser/index.ts";
import type { PlanStep } from "../processors/plan.ts";
import { ExpressionStep } from "../processors/steps/index.ts";
import { type DataType, isNullable, types } from "../types/index.ts";
import { ColumnsDescription } from "./columns.ts";
import { metadataOf, pickColumns } from "./rows-table.ts";
import { type ReadRequest, type StreamFacts, Table, type TableId, type TableMetadata } from "./table.ts";
import { registerTableFunctions } from "./table-functions/registry.ts";

const hasJoin = ({ queries }: SelectUnion): boolean =>
	queries.some((query) => query.kind === "select" && query.from?.some((element) => element.kind === "table" && element.join));

/** Types that are the same but for `nullable`, which only the first ones have. */
function losesNulls(source: Header, target: Header): boolean {
	const types = new Map<string, DataType>(target.map(({ name, type }) => [name, type]));
	return source.some(({ name, type }) => {
		const wanted = types.get(name);
		return wanted !== undefined && isNullable(type) && !isNullable(wanted) && type.nested.equals(wanted);
	});
}

/** A query with a name. */
export class ViewTable extends Table {
	readonly engine = "View";

	constructor(id: TableId, metadata: TableMetadata) {
		super(id, metadata);
		const { select } = metadata;
		if (!select) throw new DbError("INCORRECT_QUERY", "SELECT query is not specified for View");
		if (queryParameters(select).size === 0) return;
		this.withParameters = (values, context) => ViewTable.withParameters(id, select, values, context);
	}

	/** The view that the call of a view with parameters stands for. */
	static async withParameters(id: TableId, select: SelectUnion, values: ReadonlyMap<string, string>, context: QueryContext) {
		const query = replaceQueryParameters(cloneNode(select), values, parseParameter);
		const { header } = await describeQuery(cloneNode(query), formatNode(query), context);
		return new ViewTable(id, { ...metadataOf(ColumnsDescription.of(header)), select: query });
	}

	override get inlineQuery(): SelectUnion {
		return this.metadata.select!;
	}

	override get features() {
		return { prewhere: false };
	}

	/** A view gives a changelog where a query needs one. */
	override get virtuals(): readonly NameAndType[] {
		return [{ name: deltaColumn, type: types.int8 }];
	}

	override async facts(context: QueryContext): Promise<StreamFacts> {
		const parameterizedView = this.withParameters !== undefined;
		const { facts } = await describeQuery(this.inlineQuery, formatNode(this.inlineQuery), context, {
			parameterizedView,
			isOfView: true,
		});
		return facts;
	}

	override async read({ columns, context, viewQuery, changes }: ReadRequest): Promise<PlanStep> {
		const query = cloneNode(viewQuery ?? this.inlineQuery);
		if (changes) rewriteAsChangelogQuery(query);
		const options = { depth: 1, isSubquery: true, isOfView: true, limitSettingsDone: context.settings.number("limit") === 0 };
		const interpreter = await interpretQuery(query, context, options, columns);
		let step = await interpreter.plan();
		const plain = new ActionsDag(context, step.header);
		const materialize = findFunction("materialize")!;
		plain.outputs = plain.outputs.map((node) => (node.constant ? plain.addFunction(materialize, [node], node.name) : node));
		step = new ExpressionStep(step, plain, "Materialize constants after VIEW subquery");
		const expected = pickColumns(this, columns);
		if (hasJoin(query) && losesNulls(step.header, expected)) {
			throw new DbError(
				"INCORRECT_QUERY",
				`Query from view ${this.id.database}.${this.id.name} returned Nullable column having not Nullable type in structure. If query from view has JOIN, it may be cause by different values of 'join_use_nulls' setting. You may explicitly specify 'join_use_nulls' in 'CREATE VIEW' query to avoid this error`,
			);
		}
		const converting = ActionsDag.converting(context, step.header, expected, "name", castFunction(), types.string);
		return new ExpressionStep(step, converting, "Convert VIEW subquery result to VIEW stream structure");
	}
}

registerTableFunctions({
	name: "view",
	readsArgumentsLate: true,
	allowReadonly: true,
	async execute(call, context) {
		const [query] = call.args;
		if (query?.kind !== "union" || call.args.length !== 1) {
			throw new DbError("BAD_ARGUMENTS", "Function 'view' requires a query argument.");
		}
		const select = cloneNode(query);
		const { header } = await describeQuery(select, formatNode(select), context);
		return new ViewTable({ database: "_table_function", name: "view" }, { ...metadataOf(ColumnsDescription.of(header)), select });
	},
});
