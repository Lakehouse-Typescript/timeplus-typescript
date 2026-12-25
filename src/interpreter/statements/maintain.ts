import { Block } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { Expression } from "../../parser/ast.ts";
import { backQuote, cloneNode } from "../../parser/index.ts";
import { nameWithUuid, type Table } from "../../storage/table.ts";
import { types } from "../../types/index.ts";
import { resolveSubcolumn, subcolumnsOf } from "../../types/subcolumns.ts";
import type { QueryContext } from "../context.ts";
import { executeStatement, registerStatement } from "../execute.ts";
import { getTable } from "../find-table.ts";
import { collectRequiredColumns } from "../rewrite/index.ts";
import { columnNames } from "../table-writer.ts";
import { checkWritable, nameOf, nothing, rowsOf, targetId } from "./common.ts";

/** Statements that look after the data of a table: `OPTIMIZE`, `CHECK` and `DELETE`. */

function checkStored(table: Table, names: readonly string[]): void {
	const { columns } = table.queryMetadata;
	// Those of a column come from the last to the first.
	const parts = columns.physical.flatMap(({ name, type }) =>
		subcolumnsOf(type)
			.map((part) => `${name}.${part.name}`)
			.toReversed(),
	);
	const all = [...columns.physical.map(({ name }) => name), ...parts].join(", ");
	if (names.length === 0) {
		throw new DbError("EMPTY_LIST_OF_COLUMNS_QUERIED", `Empty list of columns queried. There are columns: ${all}`);
	}
	for (const [i, name] of names.entries()) {
		const stored = columns.get(name) ?? columns.get(resolveSubcolumn(columns, name)?.column.name ?? "");
		const exists = stored ? columns.physical.includes(stored) : table.virtuals.some((column) => column.name === name);
		if (!exists) {
			throw new DbError(
				"NO_SUCH_COLUMN_IN_STREAM",
				`There is no column with name ${backQuote(name)} in stream ${nameWithUuid(table.id)}. There are columns: ${all}`,
			);
		}
		if (names.indexOf(name) < i) throw new DbError("COLUMN_QUERIED_MORE_THAN_ONCE", `Column ${name} queried more than once`);
	}
}

/** Names of the columns that decide which rows are duplicates. */
function deduplicationColumns(table: Table, list: readonly Expression[] | undefined): string[] {
	if (!list) return [];
	const names = columnNames(table, list);
	checkStored(table, names);
	const { sortingKey, partitionKey } = table.metadata;
	for (const key of [sortingKey, partitionKey]) {
		for (const expression of key?.expressions ?? []) {
			for (const name of collectRequiredColumns(cloneNode(expression)).names) {
				if (names.includes(name)) continue;
				throw new DbError(
					"THERE_IS_NO_COLUMN",
					`DEDUPLICATE BY expression must include all columns used in table's ORDER BY, PRIMARY KEY, or PARTITION BY but '${name}' is missing. Expanded DEDUPLICATE BY columns expression: ['${names.join("', '")}']`,
				);
			}
		}
	}
	return names;
}

registerStatement("optimize", async (query, context) => {
	const table = getTable(targetId(query, context), context);
	const { partition, final = false, deduplicate = false } = query;
	const deduplicateBy = deduplicationColumns(table, query.deduplicateBy);
	await table.optimize({ partition, final, deduplicate, deduplicateBy }, context);
	return nothing;
});

registerStatement("check", async (query, context) => {
	const table = getTable(targetId(query, context), context);
	const results = await table.check(query.partition, context);
	const flags = results.map(({ passed }) => (passed ? 1 : 0));
	if (context.settings.bool("check_query_single_value_result")) {
		const result = flags.includes(0) ? 0 : 1;
		return rowsOf(new Block([{ name: "result", type: types.uint8, column: types.uint8.columnOf([result]) }], 1));
	}
	return rowsOf(
		new Block(
			[
				{ name: "part_path", type: types.string, column: types.string.columnOf(results.map(({ path }) => path)) },
				{ name: "is_passed", type: types.uint8, column: types.uint8.columnOf(flags) },
				{ name: "message", type: types.string, column: types.string.columnOf(results.map(({ message }) => message)) },
			],
			results.length,
		),
	);
});

async function lightweightDelete(table: Table, where: Expression, context: QueryContext): Promise<void> {
	if (!context.settings.bool("enable_lightweight_delete")) {
		throw new DbError("SUPPORT_IS_DISABLED", "Lightweight delete mutate is disabled. Set `enable_lightweight_delete` setting to enable it");
	}
	const inner = context.child();
	inner.settings.set("mutations_sync", "2");
	const { database, name } = table.id;
	const zero: Expression = { kind: "literal", value: { type: "uint64", value: 0n } };
	const assignment = { kind: "assignment" as const, column: "_row_exists", expression: zero };
	await executeStatement(
		{ kind: "alter", object: "stream", database, table: name, commands: [{ kind: "update", assignments: [assignment], where }] },
		inner,
	);
}

registerStatement("delete", async (query, context) => {
	const table = getTable(targetId(query, context), context);
	checkWritable(table);
	const { features } = table;
	if (features.deletes) await table.mutate([{ kind: "delete", where: query.where }], context);
	else if (features.lightweightDelete) await lightweightDelete(table, query.where, context);
	else throw new DbError("BAD_ARGUMENTS", `DELETE query is not supported for table ${nameOf(table.id)}`);
	return nothing;
});
