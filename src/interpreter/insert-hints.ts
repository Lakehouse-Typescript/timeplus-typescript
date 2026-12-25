import { DbError } from "../common/errors.ts";
import type { Expression, SelectQuery } from "../parser/ast.ts";
import { type ColumnDescription, ColumnsDescription } from "../storage/columns.ts";
import type { QueryContext } from "./context.ts";

const namesColumns = (node: Expression): boolean =>
	node.kind === "function" && node.args.some((argument) => argument.kind === "identifier" || namesColumns(argument));

/**
 * In `INSERT INTO t SELECT … FROM file(…)` the columns of `t` tell what is in the file, by their place in the list after `SELECT`.
 * The setting `use_structure_from_insertion_table_in_table_functions` is 1 to insist on that, and 2 to do it where it can be done.
 */
export function columnsOfInsert({ select }: SelectQuery, context: QueryContext, readsSomeColumns: boolean): ColumnsDescription | undefined {
	const mode = context.settings.number("use_structure_from_insertion_table_in_table_functions");
	const { insertTable } = context;
	if (mode === 0 || !insertTable) return undefined;
	const giveUp = (message: string): undefined => {
		if (mode === 1) throw new DbError("ILLEGAL_COLUMN", message);
	};
	const { columns } = context.catalog.get(insertTable.id).metadata;
	const targets = insertTable.columns ?? columns.ordinary.map(({ name }) => name);
	const found: ColumnDescription[] = [];
	const add = (target: string, name: string): void => {
		const column = columns.get(target);
		if (!column) throw new DbError("NO_SUCH_COLUMN_IN_STREAM", `There is no column ${target} in stream.`);
		found.push({ ...column, name, defaultKind: column.defaultExpression ? "default" : undefined });
	};
	let next = 0;
	let end = targets.length;
	let hasAsterisk = false;
	let isComplete = true;
	for (const node of select) {
		if (next >= end) {
			isComplete = false;
			break;
		}
		if (node.kind === "asterisk") {
			if (hasAsterisk) return giveUp("Only one asterisk can be used in INSERT SELECT query.");
			if (found.length > 0) return giveUp("Asterisk cannot be mixed with column list in INSERT SELECT query.");
			hasAsterisk = true;
			continue;
		}
		if (node.kind === "identifier") {
			if (hasAsterisk) return giveUp("Asterisk cannot be mixed with column list in INSERT SELECT query.");
			add(targets[next]!, node.parts.join("."));
		} else if (mode === 2 && namesColumns(node)) return undefined;
		// What stands behind the asterisk belongs to the last columns.
		if (hasAsterisk) end--;
		else next++;
	}
	if (mode === 2 && !hasAsterisk && !readsSomeColumns) return undefined;
	if (!isComplete) {
		if (mode === 1) {
			throw new DbError("NUMBER_OF_COLUMNS_DOESNT_MATCH", "Number of columns in insert table less than required by SELECT expression.");
		}
	} else if (hasAsterisk) for (; next < end; next++) add(targets[next]!, targets[next]!);
	return found.length > 0 ? new ColumnsDescription(found) : undefined;
}
