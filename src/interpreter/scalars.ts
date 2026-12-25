import { ColumnConst, ColumnNullable, ColumnTuple } from "../columns/index.ts";
import { Block, type NameAndType } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import { registerFunctions } from "../functions/function.ts";
import type { Expression, FunctionCall, LiteralValue, Subquery } from "../parser/ast.ts";
import { formatNode } from "../parser/index.ts";
import type { Chunk } from "../processors/chunk.ts";
import { type DataType, isLowCardinality, NullableType, TupleType } from "../types/index.ts";
import type { QueryContext } from "./context.ts";
import { valueToLiteral } from "./literal.ts";
import { interpretQuery, type SelectOptions } from "./query.ts";
import type { Rewritable } from "./rewrite/context.ts";
import { castTo } from "./rewrite/types.ts";
import { isInOperator, rewrite } from "./rewrite/walk.ts";
import { startPlan } from "./run-query.ts";
import { call } from "./tree.ts";

/** Types whose values can be large, so that they do not become constants in the text of the query. */
const largeTypes = new Set(["array", "tuple", "aggregate_function", "function", "set", "low_cardinality"]);

const isLarge = (type: DataType): boolean => largeTypes.has(type.id);

function findScalars(root: Rewritable): Subquery[] {
	const passed = new Set<Expression>();
	if (root.kind === "select") for (const item of root.with ?? []) if (item.kind === "with_subquery") passed.add(item.query);
	const found = new Set<Subquery>();
	rewrite(root, (node) => {
		if (node.kind === "function" && isInOperator(node.name) && node.args[1]?.kind === "subquery") passed.add(node.args[1]);
		if (node.kind === "subquery" && !passed.has(node)) found.add(node);
		return node;
	});
	return [...found];
}

/** Puts the values of scalar subqueries in their places. Those in `FROM` and on the right of `IN` stay. */
export async function replaceScalarSubqueries<T extends Rewritable>(
	root: T,
	context: QueryContext,
	options: Pick<SelectOptions, "depth" | "onlyAnalyze" | "parameterizedView">,
): Promise<T> {
	const subqueries = findScalars(root);
	if (subqueries.length === 0) return root;
	const values = new Map<Expression, Expression>();
	for (const subquery of subqueries) values.set(subquery, await evaluate(subquery, context, options));
	return rewrite(root, (node) => values.get(node) ?? node, { enter: (_, parent) => !values.has(parent as Expression) });
}

async function evaluate(
	subquery: Subquery,
	context: QueryContext,
	{ depth, onlyAnalyze, parameterizedView }: Pick<SelectOptions, "depth" | "onlyAnalyze" | "parameterizedView">,
): Promise<Expression> {
	const key = formatNode({ ...subquery.query, kind: "union" });
	const { scalars } = context;
	let scalar = onlyAnalyze ? undefined : scalars.get(key);
	if (!scalar) {
		const child = context.child();
		child.settings.set("max_result_rows", "1");
		child.settings.set("extremes", "0");
		child.settings.set("use_structure_from_insertion_table_in_table_functions", "0");
		const options = { depth: depth + 1, isSubquery: true, onlyAnalyze, parameterizedView };
		const interpreter = await interpretQuery(subquery.query, child, options);
		if (onlyAnalyze) scalar = combine(interpreter.header, undefined);
		else {
			const run = await startPlan(await interpreter.plan(), child);
			let row: Chunk | undefined;
			for await (const chunk of run) {
				if (chunk.rows === 0) continue;
				if (row || chunk.rows > 1) throw new DbError("INCORRECT_RESULT_OF_SCALAR_SUBQUERY", "Scalar subquery returned more than one row");
				row = chunk;
			}
			if (!row) return nullOf(subquery, interpreter.header);
			scalar = combine(interpreter.header, row);
			scalars.set(key, scalar);
		}
	}

	const { column, type } = scalar.columns[0]!;
	const literal =
		onlyAnalyze || !isLarge(type) || !context.settings.bool("enable_scalar_subquery_optimization")
			? valueToLiteral(column.get(0), type)
			: undefined;
	if (literal) {
		// Columns do not know that they are of type bool.
		const value: LiteralValue = literal.type === "bool" ? { type: "uint64", value: literal.value ? 1n : 0n } : literal;
		const result = castTo({ kind: "literal", value }, type.name);
		// Nothing may be concluded from a value that is not the real one.
		return copyNames(subquery, onlyAnalyze ? call("identity", result) : result);
	}
	scalars.set(key, scalar);
	return copyNames(subquery, call("__get_scalar", { kind: "literal", value: { type: "string", value: key } }));
}

function copyNames({ alias, preferAlias }: Subquery, node: FunctionCall): FunctionCall {
	if (alias) node.alias = alias;
	if (preferAlias) node.preferAlias = true;
	return node;
}

/** The value of a subquery without rows. */
function nullOf(subquery: Subquery, header: readonly NameAndType[]): Expression {
	let type = header.length === 1 ? header[0]!.type : new TupleType(header.map((column) => column.type));
	if (type.id !== "nullable") {
		if (!type.canBeNullable) {
			throw new DbError(
				"INCORRECT_RESULT_OF_SCALAR_SUBQUERY",
				`Scalar subquery returned empty result of type ${type.name} which cannot be Nullable`,
			);
		}
		type = new NullableType(type);
	}
	const result = castTo({ kind: "literal", value: { type: "null" } }, type.name);
	if (subquery.alias) result.alias = subquery.alias;
	return result;
}

/** One column out of the row of a subquery: a tuple if there are several. Without a row, columns that are not constant have their default values. */
function combine(header: readonly NameAndType[], row: Chunk | undefined): Block {
	const columns = header.map(({ type, constant }, i) =>
		row ? row.columns[i]!.full() : type.columnOf([constant?.get(0) ?? type.defaultValue()]),
	);
	if (header.length > 1) {
		const type = new TupleType(header.map((column) => column.type));
		return new Block([{ name: "tuple", type, column: new ColumnTuple(columns, 1) }], 1);
	}
	const { name, type } = header[0]!;
	if (type.id === "nullable" || !type.canBeNullable || isLowCardinality(type)) return new Block([{ name, type, column: columns[0]! }], 1);
	const column = new ColumnNullable(columns[0]!, new Uint8Array(1));
	return new Block([{ name, type: new NullableType(type), column }], 1);
}

const scalarOf = (name: string, context: object): Block["columns"][number] => {
	const block = (context as QueryContext).scalars?.get(name);
	if (!block) throw new DbError("LOGICAL_ERROR", `Scalar ${name} doesn't exist (internal bug)`);
	return block.columns[0]!;
};

registerFunctions({
	name: "__get_scalar",
	anyCase: true,
	arity: 1,
	ownConstants: true,
	ownNulls: true,
	constantArguments: [0],
	deterministic: false,
	category: "Other",
	returnType: ([argument], context) => scalarOf(argument!.constant!.get(0) as string, context).type,
	execute: ([argument], _type, rows, context) => new ColumnConst(scalarOf(argument!.column.get(0) as string, context).column, rows),
});
