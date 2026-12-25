import type { Header } from "../common/block.ts";
import { DbError, toDbError } from "../common/errors.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { resolveExpressions } from "../interpreter/resolve.ts";
import { QueryRewriteContext } from "../interpreter/rewrite-context.ts";
import { call } from "../interpreter/tree.ts";
import type { ColumnDeclaration } from "../parser/ast.ts";
import { cloneNode, type Expression, parseColumns } from "../parser/index.ts";
import { ArrayType, type DataType, isArray, isNullable, isTuple, makeNullable, makeType, types } from "../types/index.ts";
import { type ColumnDescription, ColumnsDescription } from "./columns.ts";

export interface MakeColumnsOptions {
	/** The table was there before, so its columns are fine. */
	readonly attach?: boolean;
	/** Checks a codec and fills in what it leaves out. */
	readonly codec?: (codec: Expression, type: DataType) => Expression;
}

const cast = (expression: Expression, type: DataType): Expression =>
	call("_cast", expression, { kind: "literal", value: { type: "string", value: type.name } });

function typeOf({ type: node, nullable }: ColumnDeclaration, allNullable: boolean): DataType | undefined {
	if (!node) return undefined;
	const type = makeType(node);
	if (nullable === undefined) return allNullable ? makeNullable(type) : type;
	if (isNullable(type)) throw new DbError("ILLEGAL_SYNTAX_FOR_DATA_TYPE", "Can't use [NOT] NULL modifier with Nullable type");
	return nullable ? makeNullable(type) : type;
}

/** `n nested(a int, b string)` is kept as arrays `n.a` and `n.b`. */
export function flattenNested(column: ColumnDescription): ColumnDescription[] {
	const { name, type } = column;
	if (!isArray(type) || !isTuple(type.nested) || !type.nested.hasNames) return [column];
	const { elements, names } = type.nested;
	return elements.map((element, i) => ({ ...column, name: `${name}.${names[i]}`, type: new ArrayType(element) }));
}

/** A column with the expression that makes its values. The type is that of the expression if there is none. */
export interface ColumnDefault {
	readonly name: string;
	readonly type?: DataType | undefined;
	readonly expression: Expression;
}

/** Checks that defaults can be computed from the columns in `source`, and from each other, and gives their types. */
export async function checkDefaults(defaults: readonly ColumnDefault[], source: Header, context: QueryContext): Promise<DataType[]> {
	if (defaults.length === 0) return [];
	// Defaults can use each other. Those in the places of names are used as they are.
	const expressions = defaults.map(({ name, type, expression }): Expression => {
		if (expression.kind === "subquery") {
			throw new DbError("THERE_IS_NO_DEFAULT_VALUE", "Select query is not allowed in columns DEFAULT expression");
		}
		const value = cloneNode(expression);
		return { ...(type ? cast(value, type) : value), alias: name };
	});
	try {
		const list: Expression = call("tuple_cast", ...expressions);
		const { actions } = await resolveExpressions([list], source, context, new QueryRewriteContext(context), { allowSelfAliases: false });
		if (actions.hasArrayJoin) {
			throw new DbError("THERE_IS_NO_DEFAULT_VALUE", "Unsupported default value that requires ARRAY JOIN action");
		}
		const values = actions.nodes.findLast((node) => node.kind === "function" && node.children.length === expressions.length)!;
		return defaults.map(({ type }, i) => type ?? values.children[i]!.type);
	} catch (error) {
		const failure = toDbError(error);
		failure.addMessage("default expression and column type are incompatible.");
		throw failure;
	}
}

/** Makes the columns of a table from what stands in the brackets of `CREATE STREAM`. */
export async function makeColumns(
	declarations: readonly ColumnDeclaration[],
	context: QueryContext,
	options: MakeColumnsOptions = {},
): Promise<ColumnsDescription> {
	const { settings } = context;
	const allNullable = !options.attach && settings.bool("data_type_default_nullable");
	const known = new Map<string, DataType>();
	for (const declaration of declarations) {
		const type = typeOf(declaration, allNullable);
		if (type) known.set(declaration.name, type);
	}
	const defaults = declarations.flatMap(({ name, default: made }) =>
		made?.expression ? [{ name, type: known.get(name), expression: made.expression }] : [],
	);
	const source: Header = declarations.map(({ name }) => ({ name, type: known.get(name) ?? types.uint8 }));
	const found = new Map(known);
	for (const [i, type] of (await checkDefaults(defaults, source, context)).entries()) found.set(defaults[i]!.name, type);
	let columns = declarations.map(({ name, default: made, comment = "", codec, ttl, settings: own }): ColumnDescription => {
		const type = found.get(name);
		if (!type) throw new DbError("LOGICAL_ERROR", `Column ${name} has no type`);
		if (codec && made?.type === "alias") throw new DbError("BAD_ARGUMENTS", "Cannot specify codec for column type ALIAS");
		if (made?.type === "auto_increment" && type.id !== "uint64") {
			throw new DbError("UNSUPPORTED", "Only uint64 column type supports auto-increment");
		}
		const checked = codec && (options.codec?.(codec, type) ?? codec);
		return { name, type, defaultKind: made?.type, defaultExpression: made?.expression, comment, codec: checked, ttl, settings: own };
	});
	const names = new Set<string>();
	for (const { name } of columns) {
		if (names.has(name)) throw new DbError("ILLEGAL_COLUMN", `Cannot add column ${name}: column with this name already exists`);
		names.add(name);
	}
	if (settings.bool("flatten_nested")) columns = columns.flatMap(flattenNested);
	const result = new ColumnsDescription(columns);
	if (result.physical.length === 0) {
		throw new DbError("EMPTY_LIST_OF_COLUMNS_PASSED", "Cannot CREATE stream without physical columns");
	}
	return result;
}

/** Makes columns from a text such as `a int, b string`, as table functions take it. */
export async function columnsFromText(structure: string, context: QueryContext): Promise<ColumnsDescription> {
	return makeColumns(parseColumns(structure), context);
}
