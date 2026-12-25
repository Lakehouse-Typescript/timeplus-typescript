import { DbError } from "../../common/errors.ts";
import type { Expression, LiteralValue, SelectQuery } from "../../parser/index.ts";
import type { ColumnSize, TableMetadata } from "../../storage/table.ts";
import { type DataType, isArray, isMap, isNullable, isTuple, isVariant } from "../../types/index.ts";
import type { TableColumns } from "../tables.ts";
import { call } from "../tree.ts";
import {
	countInsteadOfSum,
	fuseQuantiles,
	moveArithmeticOut,
	moveFunctionsOutOfAny,
	optimizeCounts,
	removeAggregatesOfKeys,
	removeInjectiveInsideUnique,
} from "./aggregate-calls.ts";
import { applyConstraints, substituteColumns } from "./constraints.ts";
import type { RewriteContext } from "./context.ts";
import {
	namesOfKeys,
	removeDuplicatesInLimitBy,
	removeDuplicatesInOrderBy,
	removeDuplicatesInUsing,
	removeFunctionsOfKeys,
	removeFunctionsOfSortColumns,
	removeInnerOrderBy,
	removeMonotonicFunctions,
	removeOuterDistinct,
	simplifyGroupBy,
} from "./keys.ts";
import { compareLiterals } from "./literals.ts";
import { NormalForm } from "./normal-form.ts";
import { castTo } from "./types.ts";
import { aliasOf, columnOf, rewrite, setAlias, visitFunctions } from "./walk.ts";

/** What optimizers want to know about the tables of a query. */
export interface QueryTables {
	readonly tables: readonly TableColumns[];
	/** Of the first table, if it is one and not a subquery. */
	readonly metadata?: TableMetadata | undefined;
	/** Subcolumns such as `s.size0` can be read. */
	readonly supportsSubcolumns?: boolean;
	/** The sorting key of the table says nothing about its rows, as with other servers. */
	readonly remote?: boolean;
	/** For choosing between columns that are equal by a constraint. */
	readonly columnSizes?: ReadonlyMap<string, ColumnSize>;
}

const zero: Expression = { kind: "literal", value: { type: "uint64", value: 0n } };

/** Functions of a whole column that only need a part of what is stored for it. */
const partReaders: Readonly<Record<string, [is: (type: DataType) => boolean, part: string, make?: (column: Expression) => Expression]>> = {
	length: [isArray, "size0"],
	empty: [isArray, "size0", (column) => call("equals", column, { ...zero })],
	not_empty: [isArray, "size0", (column) => call("not_equals", column, { ...zero })],
	is_null: [isNullable, "null"],
	is_not_null: [isNullable, "null", (column) => call("not", column)],
	count: [isNullable, "null", (column) => call("sum", call("not", column))],
	map_keys: [isMap, "keys"],
	map_values: [isMap, "values"],
};

/** `length(a)` → `a.size0` and the like. */
function readSubcolumns(select: SelectQuery, { columns }: TableMetadata): void {
	const change = (node: Expression): Expression => {
		if (node.kind !== "function" || node.args.length < 1 || node.args.length > 2) return node;
		const name = columnOf(node.args[0]);
		const type = name === undefined ? undefined : columns.get(name)?.type;
		if (!type) return node;
		const partOf = (part: string): Expression => ({ kind: "identifier", parts: [`${name}.${part}`] });
		const argument = node.args[1];
		let result: Expression | undefined;
		if (!argument) {
			const [is, part, make] = partReaders[node.name] ?? [];
			if (is?.(type)) result = make ? make(partOf(part!)) : partOf(part!);
		} else if (node.name === "map_contains" && isMap(type)) result = call("has", partOf("keys"), argument);
		else if (argument.kind === "literal") {
			const { value } = argument;
			if (node.name === "tuple_element" && isTuple(type)) {
				if (value.type === "string") result = partOf(value.value);
				else if (value.type === "uint64") {
					const element = type.names[Number(value.value) - 1];
					if (element === undefined) {
						throw new DbError("ILLEGAL_INDEX", `Index of tuple element (${value.value}) is out range ([1, ${type.names.length}])`);
					}
					result = partOf(element);
				}
			} else if (node.name === "variant_element" && isVariant(type) && value.type === "string") result = partOf(value.value);
		}
		return result ? setAlias(result, aliasOf(node)) : node;
	};
	rewrite(select, change, { subqueries: true });
}

/** `transform(a, [1, 2], ['a', 'b'], 'c')` gives an enum if no other function needs the strings. */
function transformIntoEnum(select: SelectQuery): void {
	const usedAsArgument = new Set<string>();
	visitFunctions(
		select,
		(node) => {
			visitFunctions(node, (inner) => {
				if (inner !== node && (inner.name === "if" || inner.name === "transform") && inner.alias) usedAsArgument.add(inner.alias);
			});
		},
		{ subqueries: true, enter: (_, parent) => parent.kind !== "function" },
	);
	const textOf = (value: LiteralValue): string | undefined => (value.type === "string" ? value.value : undefined);
	const change = (node: Expression): Expression => {
		if (node.kind !== "function" || node.name !== "transform" || node.args.length !== 4) return node;
		if (node.alias && usedAsArgument.has(node.alias)) return node;
		const [, , to, otherwise] = node.args as [Expression, Expression, Expression, Expression];
		if (to.kind !== "literal" || otherwise.kind !== "literal" || to.value.type !== "array" || !to.value.value.length) return node;
		const values = [...to.value.value, otherwise.value];
		if (values.some((value) => textOf(value) === undefined)) return node;
		const names = [...new Set(values.sort(compareLiterals).map(textOf))];
		const type = `${names.length >= 255 ? "enum16" : "enum8"}(${names.map((name, i) => `'${name}' = ${i + 1}`).join(", ")})`;
		node.args[2] = castTo(to, `array(${type})`);
		node.args[3] = castTo(otherwise, type);
		return node;
	};
	rewrite(select, change, { subqueries: true, enter: (_, parent) => parent.kind !== "function" });
}

/** `TreeOptimizer::apply`: the optimizations that need nothing but the tree and the description of the table. */
export function optimizeQuery(select: SelectQuery, tables: QueryTables, context: RewriteContext): void {
	const { settings } = context;
	const { metadata } = tables;
	const isOn = (name: string): boolean => settings.bool(`optimize_${name}`);

	if (isOn("functions_to_subcolumns") && metadata && tables.supportsSubcolumns) readSubcolumns(select, metadata);
	if (isOn("arithmetic_operations_in_aggregate_functions")) moveArithmeticOut(select);
	if (settings.bool("convert_query_to_cnf") && select.where) {
		const form = NormalForm.of(select.where);
		if (form) {
			select.where = form.moveNotIntoFunctions().toExpression();
			if (isOn("using_constraints") && metadata) {
				applyConstraints(select, metadata, isOn("append_index"));
				if (isOn("substitute_columns")) substituteColumns(select, metadata, tables.columnSizes ?? new Map());
			}
		}
	}
	simplifyGroupBy(select, context);
	if (isOn("group_by_function_keys")) removeFunctionsOfKeys(select);
	if (isOn("move_functions_out_of_any")) moveFunctionsOutOfAny(select, context);
	if (isOn("normalize_count_variants")) optimizeCounts(select);
	if (isOn("rewrite_sum_if_to_count_if")) countInsteadOfSum(select);
	if (isOn("injective_functions_inside_uniq")) removeInjectiveInsideUnique(select, context);
	const hasSubtotals = select.withTotals || select.withRollup || select.withCube;
	if (isOn("aggregators_of_group_by_keys") && !hasSubtotals && (select.groupBy || select.groupingSets)) {
		removeAggregatesOfKeys(select, namesOfKeys(select));
	}
	if (isOn("duplicate_order_by_and_distinct")) {
		removeInnerOrderBy(select, context);
		if (!settings.number("distributed_group_by_no_merge")) removeOuterDistinct(select);
	}
	if (isOn("redundant_functions_in_order_by")) removeFunctionsOfSortColumns(select, context);
	if (isOn("monotonous_functions_in_order_by") && !tables.remote) {
		removeMonotonicFunctions(select, { tables: tables.tables, sortingKey: metadata?.sortingKey?.names ?? [] }, context);
	}
	removeDuplicatesInOrderBy(select);
	if (isOn("if_transform_strings_to_enum")) transformIntoEnum(select);
	removeDuplicatesInLimitBy(select);
	removeDuplicatesInUsing(select);
	if (isOn("syntax_fuse_functions")) fuseQuantiles(select);
}
