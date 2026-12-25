import { DbError } from "../common/errors.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { defaultOptions } from "../interpreter/query.ts";
import { SelectInterpreter } from "../interpreter/select.ts";
import { backQuoteIfNeeded, cloneNode } from "../parser/index.ts";
import { nameWithUuid, type Table } from "./table.ts";

/** Names of the materialized views that read a column of a table. */
async function viewsOfColumn({ id }: Table, column: string, context: QueryContext): Promise<string[]> {
	const views: string[] = [];
	for (const dependent of context.catalog.dependencies.dependents(id)) {
		const view = context.catalog.find(dependent);
		if (view?.engine !== "MaterializedView" || !view.metadata.select) continue;
		for (const query of cloneNode(view.metadata.select).queries) {
			if (query.kind !== "select") continue;
			const { prepared } = await SelectInterpreter.create(query, context, { ...defaultOptions, ignoreLimits: true, ignoreQuota: true });
			if (prepared.source.some(({ name }) => name === column)) views.push(dependent.name);
		}
	}
	return views;
}

/** Throws if a column cannot get another name because of tables and views that are made from the table. */
export function checkNoDependents({ id }: Table, { catalog, settings }: QueryContext): void {
	if (!settings.bool("enable_dependency_check")) return;
	const names = catalog.dependencies.dependents(id).map((dependent) => nameWithUuid(catalog.find(dependent)?.id ?? dependent));
	if (names.length === 0) return;
	throw new DbError("HAVE_DEPENDENT_OBJECTS", `Cannot rename '${nameWithUuid(id)}', because some views depend on it: ${names.join(", ")}`);
}

/** Throws if a column cannot be dropped because of a materialized view. */
export async function checkNoViews(table: Table, column: string, context: QueryContext): Promise<void> {
	const views = await viewsOfColumn(table, column, context);
	if (views.length === 0) return;
	const list = views.map((view) => `'${view}'`).join(", ");
	throw new DbError(
		"ALTER_OF_COLUMN_IS_FORBIDDEN",
		`Trying to ALTER DROP column ${backQuoteIfNeeded(column)} which is referenced by materialized view [${list}]`,
	);
}
