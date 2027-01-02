import { DbError } from "../common/errors.ts";
import { backQuoteIfNeeded, cloneNode } from "../parser/index.ts";
import type { Table } from "../storage/table.ts";
import type { QueryContext } from "./context.ts";
import { defaultOptions } from "./query.ts";
import { SelectInterpreter } from "./select.ts";

/** Names of the views that read a column of a table. */
async function viewsOfColumn({ id }: Table, column: string, context: QueryContext): Promise<string[]> {
	const views: string[] = [];
	for (const dependent of context.catalog.dependencies.dependents(id)) {
		const view = context.catalog.find(dependent);
		if (!view?.metadata.select) continue;
		for (const query of cloneNode(view.metadata.select).queries) {
			if (query.kind !== "select") continue;
			const { prepared } = await SelectInterpreter.create(query, context, { ...defaultOptions, ignoreLimits: true, ignoreQuota: true });
			if (prepared.source.some(({ name }) => name === column)) views.push(dependent.name);
		}
	}
	return views;
}

/** Throws if a column cannot be dropped because of a view. */
export async function checkNoViews(table: Table, column: string, context: QueryContext): Promise<void> {
	const views = await viewsOfColumn(table, column, context);
	if (views.length === 0) return;
	const list = views.map((view) => `'${view}'`).join(", ");
	throw new DbError(
		"ALTER_OF_COLUMN_IS_FORBIDDEN",
		`Trying to ALTER DROP column ${backQuoteIfNeeded(column)} which is referenced by materialized view [${list}]`,
	);
}
