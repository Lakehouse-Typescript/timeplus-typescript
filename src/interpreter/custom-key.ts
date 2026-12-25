import { DbError } from "../common/errors.ts";
import type { Expression } from "../parser/ast.ts";
import { columnName, parseSettingExpression } from "../parser/index.ts";
import type { Table } from "../storage/table.ts";
import type { DataType } from "../types/data-type.ts";
import type { QueryContext } from "./context.ts";
import { resolveExpressions } from "./resolve.ts";
import type { RewriteContext } from "./rewrite/index.ts";
import { literalOf } from "./rewrite/walk.ts";
import { call } from "./tree.ts";

/** `parallel_replicas_custom_key`: one of several servers with the same rows reads its share of them, which an expression decides. */

/** How many values a key can have; all others count as `uint32`. */
const universes: Partial<Record<DataType["id"], bigint>> = { uint8: 1n << 8n, uint16: 1n << 16n, uint64: 1n << 64n };

export async function customKeyFilter(
	table: Table | undefined,
	context: QueryContext,
	rewrite: RewriteContext,
): Promise<Expression | undefined> {
	const { settings } = context;
	const count = settings.number("parallel_replicas_count");
	const text = settings.string("parallel_replicas_custom_key");
	if (text === "" || count <= 1) return undefined;
	const key = parseSettingExpression(text, "parallel replicas custom key", settings);
	if (!table) throw new DbError("BAD_ARGUMENTS", "Storage is unknown when trying to parse custom key for parallel replica");
	const place = BigInt(settings.string("parallel_replica_offset"));
	if (settings.string("parallel_replicas_custom_key_filter_type") !== "range") {
		return call("equals", call("positiveModulo", key, literalOf(count)), literalOf(place));
	}
	const columns = Array.from(table.queryMetadata.columns, ({ name, type }) => ({ name, type }));
	const { actions, expressions } = await resolveExpressions([key], columns, context, rewrite);
	const universe = universes[actions.get(columnName(expressions[0]!)).type.id] ?? 1n << 32n;
	const lower = (universe * place) / BigInt(count);
	const upper = (universe * (place + 1n)) / BigInt(count);
	const from = call("greater_or_equals", key, literalOf(BigInt.asUintN(64, lower)));
	const to = call("less", key, literalOf(BigInt.asUintN(64, upper)));
	if (universe * (place + 1n) >= universe * BigInt(count)) return from;
	return lower > 0n ? call("and", from, to) : to;
}
