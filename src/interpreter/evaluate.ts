import { DbError } from "../common/errors.ts";
import { untilReady } from "../functions/not-ready.ts";
import type { Expression, LiteralValue } from "../parser/ast.ts";
import { cloneNode } from "../parser/index.ts";
import { types } from "../types/index.ts";
import { type ConstantResult, evaluateSync } from "./constant.ts";
import type { QueryContext } from "./context.ts";
import { literalToValue, literalType, valueToLiteral } from "./literal.ts";
import { resolveExpressions } from "./resolve.ts";
import { QueryRewriteContext } from "./rewrite-context.ts";

/** Computes an expression as it was written, which may have scalar subqueries and `{name:type}` in it. */
export async function evaluateConstant(node: Expression, context: QueryContext): Promise<ConstantResult> {
	if (node.kind === "literal") {
		const type = literalType(node.value);
		const value = literalToValue(node.value, type);
		return { value, type, column: type.columnOf([value]) };
	}
	const input = [{ name: "_dummy", type: types.uint8 }];
	return untilReady(async () => {
		const { expressions } = await resolveExpressions([cloneNode(node)], input, context, new QueryRewriteContext(context));
		return evaluateSync(expressions[0]!, context);
	});
}

/** The value of an expression as a literal. */
export async function evaluateAsLiteral(node: Expression, context: QueryContext): Promise<LiteralValue> {
	if (node.kind === "literal") return node.value;
	const { value, type } = await evaluateConstant(node, context);
	const literal = valueToLiteral(value, type);
	if (!literal) throw new DbError("BAD_ARGUMENTS", `Value of type ${type.name} cannot be a constant`);
	return literal;
}

/** The same, but a name stands for itself. */
export async function evaluateOrName(node: Expression, context: QueryContext): Promise<LiteralValue> {
	return node.kind === "identifier" ? { type: "string", value: node.parts.join(".") } : evaluateAsLiteral(node, context);
}

/** The text of an argument that has to be a string. */
export async function stringArgument(node: Expression, name: string, context: QueryContext): Promise<string> {
	const literal = await evaluateOrName(node, context);
	if (literal.type === "string") return literal.value;
	throw new DbError("BAD_ARGUMENTS", `Argument '${name}' must be a literal with type string, got ${literal.type}`);
}
