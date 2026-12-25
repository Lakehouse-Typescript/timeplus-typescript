import type { Header, NameAndType } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import type { Expression } from "../parser/ast.ts";
import { backQuoteIfNeeded, cloneNode, columnName, formatNode } from "../parser/index.ts";
import type { PrewhereDescription, Table } from "../storage/table.ts";
import { findSubcolumn } from "../types/subcolumns.ts";
import type { ActionsDag } from "./actions.ts";
import type { Analysis, FilterAnalysis } from "./analyzer.ts";
import type { QueryContext } from "./context.ts";
import { type ResolvedQuery, resolveExpressions } from "./resolve.ts";
import { type RewriteContext, replaceAliasColumns } from "./rewrite/index.ts";
import { castTo } from "./rewrite/types.ts";
import { identifier } from "./tree.ts";

/** What has to be read from a table, and what is done with it before the query sees it. */

/** Finds columns, subcolumns and virtual columns of a table by their names. */
export function columnsOf(table: Table, names: Iterable<string>): NameAndType[] {
	const { columns } = table.queryMetadata;
	return Array.from(names, (name): NameAndType => {
		const own = columns.get(name) ?? table.virtuals.find((column) => column.name === name);
		if (own) return { name, type: own.type };
		for (let dot = name.indexOf("."); dot > 0; dot = name.indexOf(".", dot + 1)) {
			const whole = columns.get(name.slice(0, dot));
			const part = whole && findSubcolumn(whole.type, name.slice(dot + 1));
			if (part) return { name, type: part.type };
		}
		throw new DbError("NO_SUCH_COLUMN_IN_STREAM", `There is no column with name ${name} in stream ${table.id.name}`);
	});
}

/** Prepares a condition that a table gets from outside of the query: a row policy or `additional_table_filters`. `names` are the columns read. */
export async function resolveFilter(
	condition: Expression,
	table: Table,
	context: QueryContext,
	rewriteContext: RewriteContext,
	names: readonly string[] = [],
): Promise<FilterAnalysis> {
	const { database, name: tableName } = table.id;
	const wanted = [formatNode(condition), ...names.map(backQuoteIfNeeded)].join(", ");
	const text = `SELECT\n  ${wanted}\nFROM\n  ${backQuoteIfNeeded(database)}.${backQuoteIfNeeded(tableName)}`;
	const columns = Array.from(table.queryMetadata.columns, ({ name, type }) => ({ name, type }));
	// Errors name the columns that the query needs as well.
	const list = [...names.map(identifier), cloneNode(condition)];
	const { actions, expressions } = await resolveExpressions(list, columns, context, rewriteContext, { table, text });
	const column = columnName(expressions.at(-1)!);
	actions.keepOutputs([column]);
	actions.removeUnused();
	actions.projectsInput = false;
	actions.outputs.push(...actions.inputs);
	return { actions, column, remove: true };
}

export interface ReadingPlan {
	/** Columns to read, those that `PREWHERE` needs included. */
	columns: Header;
	prewhere: PrewhereDescription | undefined;
	/** A row policy for a table that cannot apply it while it reads. */
	rowFilter: FilterAnalysis | undefined;
	/** Whether some rows are hidden by a policy, no matter where it is applied. */
	hasRowPolicy: boolean;
	/** Computes `ALIAS` columns. */
	aliases: ActionsDag | undefined;
}

/** Puts an input or another node that was left out back into the results. */
function restore(actions: ActionsDag, name: string): void {
	if (actions.find(name)) return;
	const node = actions.nodes.findLast((candidate) => candidate.name === name);
	if (node) actions.outputs.push(node);
}

/**
 * Decides what to read for a query after its analysis. New rows of a stream pass by `PREWHERE`, so the policy for rows must not go there
 * in streaming queries.
 */
export async function planReading(
	table: Table,
	columns: Header,
	{ arrayJoin }: ResolvedQuery,
	{ prewhere: condition, droppedAfterPrewhere }: Analysis,
	rowFilter: FilterAnalysis | undefined,
	{ movesToPrewhere, streaming }: { movesToPrewhere: boolean; streaming: boolean },
	context: QueryContext,
	rewriteContext: RewriteContext,
): Promise<ReadingPlan> {
	const plan: ReadingPlan = { columns, prewhere: undefined, rowFilter, hasRowPolicy: rowFilter !== undefined, aliases: undefined };
	let prewhere = condition && { actions: condition.actions, column: condition.column, removeColumn: condition.remove };
	if (rowFilter && !streaming && (prewhere || (table.features.prewhere && movesToPrewhere))) {
		rowFilter.actions.projectsInput = false;
		plan.rowFilter = undefined;
		if (!prewhere) prewhere = { actions: rowFilter.actions, column: rowFilter.column, removeColumn: rowFilter.remove };
	} else rowFilter = undefined;
	const filterBefore = rowFilter && rowFilter.actions !== prewhere?.actions ? rowFilter : undefined;
	const usedByPrewhere = new Set([...(prewhere?.actions.requiredNames ?? []), ...(filterBefore?.actions.requiredNames ?? [])]);

	const description = table.queryMetadata.columns;
	const isAlias = (name: string): boolean => description.get(name)?.defaultKind === "alias";
	if (columns.some(({ name }) => isAlias(name))) {
		const expressions: Expression[] = [];
		for (const { name } of columns) {
			if (usedByPrewhere.has(name)) continue;
			if (!isAlias(name)) {
				expressions.push(identifier(name));
				continue;
			}
			const { defaultExpression, type } = description.get(name)!;
			const list: Expression = { kind: "function", name: "tuple", args: [cloneNode(defaultExpression!)] };
			replaceAliasColumns(list, description, arrayJoin, rewriteContext);
			const cast = castTo(list.args[0]!, type.name);
			cast.alias = name;
			expressions.push(cast);
		}
		// Columns that `PREWHERE` computes and leaves behind.
		const computed: NameAndType[] = [];
		for (const { name, type } of prewhere?.actions.outputs ?? []) {
			if ((prewhere!.removeColumn && name === prewhere!.column) || droppedAfterPrewhere.has(name)) continue;
			expressions.push(identifier(name));
			computed.push({ name, type });
		}
		const { actions } = await resolveExpressions(expressions, computed, context, rewriteContext, { table, aliases: true, project: true });
		plan.aliases = actions;
		const needed = actions.requiredNames;
		if (prewhere?.removeColumn && needed.includes(prewhere.column)) prewhere = { ...prewhere, removeColumn: false };
		const read = needed.filter((name) => !computed.some((column) => column.name === name));
		if (prewhere) {
			for (const name of read) restore(prewhere.actions, name);
			for (const name of usedByPrewhere) if (!isAlias(name) && !read.includes(name)) read.push(name);
		}
		plan.columns = columnsOf(table, read);
	}
	const supported = table.prewhereColumns;
	for (const name of supported ? usedByPrewhere : []) {
		if (!supported!.has(name)) throw new DbError("ILLEGAL_PREWHERE", `Storage ${table.engine} doesn't support PREWHERE for ${name}`);
	}
	plan.prewhere = prewhere && { ...prewhere, rowFilter: filterBefore && { actions: filterBefore.actions, column: filterBefore.column } };
	return plan;
}
