import { DbError } from "../common/errors.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { prepareStatement } from "../interpreter/execute.ts";
import { interpretQuery, type QueryInterpreter } from "../interpreter/query.ts";
import type { SelectQuery, SelectUnion } from "../parser/ast.ts";
import { cloneNode, formatNode } from "../parser/index.ts";
import type { TableId } from "../storage/table.ts";

/** The one stream that the query of an alert reads from. Its name must have the database. */
export function sourceOf({ from = [] }: SelectQuery): TableId {
	const [element, ...others] = from;
	if (others.length > 0) throw new DbError("INCORRECT_QUERY", `Alert query must select from 1 stream, but got ${from.length}`);
	const [name, database] = (element?.kind === "table" ? element.table.table?.parts : undefined)?.toReversed() ?? [];
	if (name === undefined || database === undefined) throw new DbError("INCORRECT_QUERY", "Alert query must select from a stream");
	return { database, name };
}

/** Analyzes the query of an alert, and throws if it cannot be one. */
export async function interpretAlert(
	select: SelectQuery,
	context: QueryContext,
): Promise<{ readonly statement: SelectUnion; readonly interpreter: QueryInterpreter }> {
	const query = cloneNode(select);
	context.text = formatNode(query);
	const statement: SelectUnion = { kind: "union", queries: [query], modes: [] };
	prepareStatement(statement, context);
	const interpreter = await interpretQuery(statement, context);
	const refuse = (message: string): never => {
		throw new DbError("INCORRECT_QUERY", `Alert query ${message}`);
	};
	if (!interpreter.facts.streaming) refuse("must be streaming query");
	if (select.orderBy) refuse("does not support ORDER BY");
	return { statement, interpreter };
}
