import type { Catalog } from "../catalog.ts";
import { nameOf, type Table } from "../table.ts";
import { DEFAULT } from "./policy.ts";

/** Name of the policy of a table. Nothing if the table keeps no data. */
export const policyNameOf = (table: Table): string | undefined =>
	table.storagePolicy?.name ?? (table.dataPath === undefined ? undefined : DEFAULT);

/** Names of the tables with a policy. */
export function tablesOfPolicy(catalog: Catalog, policy: string): string[] {
	const names: string[] = [];
	for (const database of catalog.databases()) {
		for (const name of database.tableNames()) {
			const table = database.table(name);
			if (table && policyNameOf(table) === policy) names.push(nameOf(table.id));
		}
	}
	return names;
}
