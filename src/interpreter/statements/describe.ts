import { Block, type Header } from "../../common/block.ts";
import type { Expression, TableExpression } from "../../parser/ast.ts";
import { formatNode } from "../../parser/index.ts";
import { ColumnsDescription } from "../../storage/columns.ts";
import { types } from "../../types/index.ts";
import { subcolumnsOf } from "../../types/subcolumns.ts";
import type { QueryContext } from "../context.ts";
import { registerStatement } from "../execute.ts";
import { getTable, resolveTableId, runTableFunction } from "../find-table.ts";
import { interpretQuery } from "../query.ts";
import { rowsOf } from "./common.ts";

async function columnsOf({ subquery, func, table }: TableExpression, context: QueryContext): Promise<ColumnsDescription> {
	if (subquery) return ColumnsDescription.of((await interpretQuery(subquery.query, context, { onlyAnalyze: true })).header);
	const found = func ? await runTableFunction(func, context) : getTable(resolveTableId(table!, context), context);
	return found.metadata.columns;
}

const text = (node: Expression | undefined): string => (node ? formatNode(node) : "");
/** `CODEC(a, b)` without what is around the list. */
const codecText = (codec: Expression | undefined): string => (codec?.kind === "function" ? codec.args.map(text).join(", ") : "");

const names = ["name", "type", "default_type", "default_expression", "comment", "codec_expression", "ttl_expression"];

/** The rows of `DESCRIBE`; also what a server tells its clients about a table. */
export function describeColumns(columns: ColumnsDescription, withSubcolumns: boolean): Block {
	const rows: string[][] = [];
	for (const { name, type, defaultKind, defaultExpression, comment, codec, ttl } of columns) {
		const kind = defaultExpression && defaultKind ? defaultKind.toUpperCase() : "";
		rows.push([name, type.name, kind, text(defaultExpression), comment, codecText(codec), text(ttl)]);
	}
	const whole = rows.length;
	if (withSubcolumns) {
		for (const { name, type, comment, codec, ttl } of columns) {
			for (const part of subcolumnsOf(type)) {
				rows.push([`${name}.${part.name}`, part.type.name, "", "", comment, codecText(codec), text(ttl)]);
			}
		}
	}
	const cells = names.map((name, i) => ({ name, type: types.string, column: types.string.columnOf(rows.map((row) => row[i]!)) }));
	if (!withSubcolumns) return new Block(cells, rows.length);
	const flags = types.uint8.columnOf(rows.map((_, i) => (i < whole ? 0 : 1)));
	return new Block([...cells, { name: "is_subcolumn", type: types.uint8, column: flags }], rows.length);
}

export const describeHeader: Header = names.map((name) => ({ name, type: types.string }));

registerStatement("describe", async ({ table }, context) =>
	rowsOf(describeColumns(await columnsOf(table, context), context.settings.bool("describe_include_subcolumns"))),
);
