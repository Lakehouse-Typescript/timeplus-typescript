import type { NameAndType } from "../../common/block.ts";
import type { Expression, FunctionCall } from "../../parser/index.ts";
import type { DataType } from "../../types/index.ts";
import { call } from "../tree.ts";
import type { RewriteContext } from "./context.ts";
import { literalOf } from "./walk.ts";

/** `x AS a` → `_cast(x, 'type') AS a` */
export function castTo(node: Expression, type: string): FunctionCall {
	const cast = call("_cast", node, literalOf(type));
	if ("alias" in node && node.alias) {
		cast.alias = node.alias;
		delete node.alias;
	}
	if ("preferAlias" in node && node.preferAlias) cast.preferAlias = true;
	return cast;
}

/** Converts an expression over `columns` to a type, unless it has that type anyway. */
export function castIfNeeded(node: Expression, type: DataType, columns: Iterable<NameAndType>, context: RewriteContext): Expression {
	return context.typeOf(node, columns).name === type.name ? node : castTo(node, type.name);
}
