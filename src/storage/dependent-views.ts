import type { QueryContext } from "../interpreter/context.ts";
import { defaultOptions } from "../interpreter/query.ts";
import { SelectInterpreter } from "../interpreter/select.ts";
import { cloneNode } from "../parser/index.ts";
import type { Table } from "./table.ts";

/** Names of the materialized views that read a column of a table. */
export async function viewsOfColumn({ id }: Table, column: string, context: QueryContext): Promise<string[]> {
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
