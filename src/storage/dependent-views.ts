import { DbError } from "../common/errors.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { nameWithUuid, type Table } from "./table.ts";

/** Throws if a column cannot get another name because of tables and views that are made from the table. */
export function checkNoDependents({ id }: Table, { catalog, settings }: QueryContext): void {
	if (!settings.bool("enable_dependency_check")) return;
	const names = catalog.dependencies.dependents(id).map((dependent) => nameWithUuid(catalog.find(dependent)?.id ?? dependent));
	if (names.length === 0) return;
	throw new DbError("HAVE_DEPENDENT_OBJECTS", `Cannot rename '${nameWithUuid(id)}', because some views depend on it: ${names.join(", ")}`);
}
