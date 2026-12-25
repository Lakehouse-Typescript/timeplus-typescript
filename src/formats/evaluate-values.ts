import type { Column, ColumnBuilder, Value } from "../columns/index.ts";
import type { Header, NameAndType } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import { findFunction } from "../functions/function.ts";
import { untilReady, whenReady } from "../functions/not-ready.ts";
import { CompiledActions } from "../interpreter/actions.ts";
import { castColumn } from "../interpreter/cast.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { convertValue } from "../interpreter/convert-value.ts";
import { evaluateConstant } from "../interpreter/evaluate.ts";
import { canBeNull, literalToValue, literalType } from "../interpreter/literal.ts";
import { resolveExpressions } from "../interpreter/resolve.ts";
import { QueryRewriteContext } from "../interpreter/rewrite-context.ts";
import { call, identifier, walk } from "../interpreter/tree.ts";
import type { Expression, LiteralValue } from "../parser/ast.ts";
import { columnName, formatNode } from "../parser/index.ts";
import type { FormatSettings } from "../serialization/index.ts";
import {
	ArrayType,
	type DataType,
	isArray,
	isMap,
	isNullable,
	isTuple,
	makeNullable,
	NullableType,
	TupleType,
	types,
} from "../types/index.ts";
import type { EvaluatedCells, InputParams } from "./input-format.ts";

/** Computes the expressions of `INSERT … VALUES`, as Proton does: those that differ only in their constants together. */

/** An expression whose constants were put into columns. */
interface Pattern {
	readonly expression: Expression;
	readonly constants: { readonly value: LiteralValue; readonly type: DataType }[];
}

const notReplaceable = (): DbError => new DbError("LOGICAL_ERROR", "Unexpected literal type");

/** Numbers and text get the same type whatever their size is. */
function widened(type: DataType): DataType {
	if (isNullable(type)) return new NullableType(widened(type.nested));
	if (/^uint(8|16|32|64)$/.test(type.id)) return types.uint64;
	if (/^int(8|16|32|64)$/.test(type.id)) return types.int64;
	if (type.id === "float64" || type.id === "string") return type;
	throw notReplaceable();
}

/** The type of the column that a constant goes to; undefined if the constant stays where it is. */
function typeOfConstant(literal: LiteralValue): DataType | undefined {
	if (literal.type === "null" || literal.type === "bool") return undefined;
	if (literal.type !== "array" && literal.type !== "tuple") return widened(literalType(literal));
	const { value } = literal;
	const isNull = (element: LiteralValue): boolean => element.type === "null";
	if (literal.type === "array" ? value.every(isNull) : value.some(isNull)) return undefined;
	const type = literalType(literal);
	if (isArray(type)) return new ArrayType(widened(type.nested));
	const elements = (type as TupleType).elements.map(widened);
	if (elements.some(({ id }) => id === "string") && !elements.every(({ id }) => id === "string")) throw notReplaceable();
	return new TupleType(elements);
}

/** Puts the constants of an expression into columns. Throws if something in it cannot be computed for many rows at once. */
function patternOf(node: Expression, withNulls: boolean): Pattern {
	const constants: Pattern["constants"] = [];
	const visit = (inner: Expression): Expression => {
		if (inner.kind === "literal") {
			const found = typeOfConstant(inner.value);
			if (!found) return inner;
			const type = withNulls && found.canBeNullable ? makeNullable(found) : found;
			constants.push({ value: inner.value, type });
			return identifier(`_dummy_${constants.length - 1}`);
		}
		if (inner.kind === "parameter") return inner;
		if (inner.kind === "identifier") throw new DbError("SYNTAX_ERROR", "Identifier in constant expression");
		if (inner.kind !== "function") throw new DbError("SYNTAX_ERROR", "Syntax error in constant expression");
		if (inner.lambda) return inner;
		const definition = findFunction(inner.name);
		if (!definition) throw new DbError("UNKNOWN_FUNCTION", `Unknown function ${inner.name}`);
		// The sets of these have to be constants.
		if (setFunction.test(inner.name))
			throw new DbError("BAD_ARGUMENTS", `Function ${inner.name} is supported only if second argument is constant`);
		return { ...inner, args: inner.args.map((arg, i) => (definition.constantArguments?.includes(i) ? arg : visit(arg))) };
	};
	return { expression: visit(node), constants };
}

const setFunction = /^(global_)?(not_)?(null_)?in$/;
const text = (value: string): Expression => ({ kind: "literal", value: { type: "string", value } });

/** How to compute all expressions that look the same. */
class Template {
	readonly #header: Header;
	readonly #actions: CompiledActions;
	readonly #type: DataType;
	readonly #context: QueryContext;
	readonly #builders: readonly ColumnBuilder[];
	readonly rows: number[] = [];

	private constructor(header: Header, actions: CompiledActions, type: DataType, context: QueryContext) {
		this.#header = header;
		this.#actions = actions;
		this.#type = type;
		this.#context = context;
		this.#builders = header.map(({ type }) => type.builder());
	}

	static async make({ expression, constants }: Pattern, type: DataType, findNulls: boolean, context: QueryContext): Promise<Template> {
		const header: NameAndType[] = constants.map((constant, i) => ({ name: `_dummy_${i}`, type: constant.type }));
		const casted = call("_cast", expression, text(type.name));
		const list = [{ ...casted, alias: "_value" }];
		if (findNulls) {
			header.push({ name: "_default", type });
			const isNull = call("is_null", expression);
			list[0] = { ...call("if", isNull, identifier("_default"), casted), alias: "_value" };
			list.push({ ...isNull, alias: "_is_null" });
		}
		const { actions } = await resolveExpressions(list, header, context, new QueryRewriteContext(context), { aliases: true, project: true });
		if (actions.hasArrayJoin) {
			throw new DbError(
				"BAD_ARGUMENTS",
				"The array joins are not allowed in constant expressions for IN, VALUES, LIMIT and similar sections.",
			);
		}
		const template = new Template(header, new CompiledActions(actions, header), type, context);
		// Without rows this only finds out if the types fit.
		template.compute();
		return template;
	}

	add(row: number, constants: Pattern["constants"]): void {
		this.rows.push(row);
		for (const [i, { value, type }] of constants.entries()) this.#builders[i]!.append(literalToValue(value, type));
	}

	/** Gives the values, and if they are null in case somebody wants to know. */
	compute(): Column[] {
		const { rows } = this;
		const constants = this.#header.map(({ name, type }, i) =>
			name === "_default" ? type.defaults(rows.length) : this.#builders[i]!.finish(),
		);
		const { columns } = this.#actions.run(constants, rows.length);
		const [value, ...others] = columns.map((column) => column.full());
		return [castColumn(value!, this.#actions.header[0]!.type, this.#type, this.#context), ...others];
	}
}

/** Converts a value, and puts defaults in the place of nulls inside of it that the type cannot hold. */
function convertWithoutNulls(value: Value, from: DataType, to: DataType): Value {
	if (value === null || !Array.isArray(value)) return convertValue(value, from, to);
	const convertElement = (element: Value, fromElement: DataType, toElement: DataType): Value =>
		element === null && !canBeNull(toElement) ? toElement.defaultValue() : convertWithoutNulls(element, fromElement, toElement);
	const checked = (list: Value[], typeAt: (i: number) => DataType): Value =>
		list.some((element, i) => element === null && !canBeNull(typeAt(i))) ? null : list;
	if (isTuple(from) && isTuple(to)) {
		if (from.elements.length !== to.elements.length) {
			throw new DbError("TYPE_MISMATCH", `Bad size of tuple. Expected size: ${from.elements.length}, actual size: ${to.elements.length}.`);
		}
		const list = value.map((element, i) => convertElement(element as Value, from.elements[i]!, to.elements[i]!));
		return checked(list, (i) => to.elements[i]!);
	}
	if (isArray(from) && isArray(to)) {
		const list = value.map((element) => convertElement(element as Value, from.nested, to.nested));
		return checked(list, () => to.nested);
	}
	if (isMap(from) && isMap(to)) {
		return (value as [Value, Value][]).map(([key, item]) => [
			convertElement(key, from.key, to.key),
			convertElement(item, from.value, to.value),
		]) as Value;
	}
	return convertValue(value, from, to);
}

/** Makes the function that `readBlocks` needs for expressions in `VALUES`. */
export function valuesEvaluator(context: QueryContext): NonNullable<InputParams["evaluate"]> {
	const evaluateAlone = async (node: Expression, type: DataType, settings: FormatSettings): Promise<Value> => {
		if (node.kind === "literal" && node.value.type !== "null") {
			const from = literalType(node.value);
			if (!settings.nullAsDefault || !Array.isArray((node.value as { value?: unknown }).value)) return literalToValue(node.value, type);
			return convertWithoutNulls(literalToValue(node.value, from), from, type);
		}
		let hasSubquery = false;
		walk(node, (inner) => {
			if (inner.kind === "subquery") hasSubquery = true;
		});
		if (hasSubquery) {
			throw new DbError(
				"BAD_ARGUMENTS",
				`Element of set in IN, VALUES or LIMIT or aggregate function parameter is not a constant expression (result column not found): ${columnName(node)}`,
			);
		}
		const { value, type: found } = await evaluateConstant(node, context);
		const from = found.id === "bool" ? types.uint8 : found;
		return settings.nullAsDefault ? convertWithoutNulls(value, from, type) : convertValue(value, from, type);
	};

	return async (cells, type, settings): Promise<EvaluatedCells> => {
		const { interpretExpressions, deduceTemplates } = settings.values;
		const holdsNull = canBeNull(type);
		const findNulls = settings.nullAsDefault && type.id !== "nullable";
		const templates = new Map<string, Template | undefined>();
		const alone: { row: number; value: Value }[] = [];
		const find = async (node: Expression, row: number): Promise<boolean> => {
			const pattern = patternOf(node, findNulls || type.id === "nullable");
			const key = [formatNode(pattern.expression), ...pattern.constants.map((constant) => constant.type.name)].join("\n");
			if (!templates.has(key)) {
				templates.set(key, undefined);
				templates.set(key, await untilReady(() => Template.make(pattern, type, findNulls, context)));
			}
			const template = templates.get(key);
			template?.add(row, pattern.constants);
			return template !== undefined;
		};
		const evaluate = async (node: Expression, row: number): Promise<void> => {
			if (deduceTemplates) {
				try {
					if (await find(node, row)) return;
				} catch (error) {
					if (!interpretExpressions || !(error instanceof DbError)) throw error;
				}
				if (!interpretExpressions) throw new DbError("SYNTAX_ERROR", `Cannot deduce template of expression: ${formatNode(node)}`);
			}
			alone.push({ row, value: await evaluateAlone(node, type, settings) });
		};
		try {
			for (const [row, node] of cells.entries()) await evaluate(node, row);
		} catch (error) {
			// What is wrong in the rows before comes first.
			for (const template of templates.values()) if (template) await whenReady(() => template.compute());
			throw error;
		}

		// Everything is appended to one column, and then brought into the order of the rows.
		const nulls = new Uint8Array(cells.length);
		const builder = type.builder();
		const order = new Int32Array(cells.length);
		for (const { row, value } of alone) {
			order[row] = builder.size;
			if (value === null && !holdsNull) {
				nulls[row] = 1;
				builder.appendDefault();
			} else builder.append(value);
		}
		for (const template of templates.values()) {
			if (!template || template.rows.length === 0) continue;
			const [values, areNull] = await whenReady(() => template.compute());
			const start = builder.size;
			builder.appendRange(values!, 0, values!.size);
			for (const [i, row] of template.rows.entries()) {
				order[row] = start + i;
				if (areNull && areNull.get(i) !== 0) nulls[row] = 1;
			}
		}
		const isSorted = order.every((place, row) => place === row);
		const column = builder.finish();
		return { column: isSorted ? column : column.gather(order), nulls: nulls.includes(1) ? nulls : undefined };
	};
}
