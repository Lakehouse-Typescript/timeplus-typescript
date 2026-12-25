import type { Column, Value } from "../columns/index.ts";
import { DbError } from "../common/errors.ts";
import type { FunctionContext } from "../functions/function.ts";
import { cloneNode, type Expression, type LiteralValue } from "../parser/ast.ts";
import { formatNode } from "../parser/index.ts";
import { ColumnSet } from "../processors/sets.ts";
import { type DataType, types } from "../types/index.ts";
import { ActionsDag } from "./actions.ts";
import { ExpressionBuilder } from "./expression.ts";
import { literalToValue, literalType, valueToLiteral } from "./literal.ts";
import { collectRequiredColumns } from "./rewrite/collect.ts";
import { PreparedSets } from "./set.ts";

export interface ConstantResult {
	readonly value: Value;
	readonly type: DataType;
	/** The value as a column with one row. */
	readonly column: Column;
}

/** The column that constant expressions can see, as in Proton. */
const dummy = [{ name: "_dummy", type: types.uint8 }];

/** Computes an expression that has been rewritten already. Throws if it is not constant. */
export function evaluateSync(node: Expression, context: FunctionContext): ConstantResult {
	if (node.kind === "literal") {
		const type = literalType(node.value);
		const value = literalToValue(node.value, type);
		return { value, type, column: type.columnOf([value]) };
	}
	const copy = cloneNode(node);
	const { names } = collectRequiredColumns(copy);
	if (names.size > 0) {
		const required = [...names].map((name) => `'${name}'`).join(" ");
		throw new DbError(
			"UNKNOWN_IDENTIFIER",
			`Missing columns: ${required} while processing query: '${formatNode(node, { multiline: true })}', required columns: ${required} ${required}`,
		);
	}
	const dag = new ActionsDag(context, dummy);
	const builder = new ExpressionBuilder(dag, { sourceColumns: dummy, sets: new PreparedSets(), noSubqueries: true, onlyConstants: true });
	builder.visit(copy);
	const found = builder.find(copy);
	if (!found?.constant || found.constant instanceof ColumnSet) {
		throw new DbError(
			"BAD_ARGUMENTS",
			`Element of set in IN, VALUES or LIMIT or aggregate function parameter is not a constant expression (result column not found): ${builder.nameOf(copy)}`,
		);
	}
	return { value: found.constant.get(0), type: found.type, column: found.constant };
}

/** The value of a constant expression as it would be written in a query. */
export function evaluateLiteral(node: Expression, context: FunctionContext): LiteralValue {
	if (node.kind === "literal") return node.value;
	const { value, type } = evaluateSync(node, context);
	const literal = valueToLiteral(value, type);
	if (!literal) throw new DbError("BAD_ARGUMENTS", `Value of type ${type.name} cannot be a constant`);
	return literal;
}
