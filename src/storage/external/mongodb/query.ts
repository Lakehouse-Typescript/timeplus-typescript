import type { Value } from "../../../columns/index.ts";
import { epochIndex } from "../../../common/days.ts";
import { DbError } from "../../../common/errors.ts";
import { TimeZone } from "../../../common/time-zone.ts";
import { type Bson, BsonValue, BsonWriter, kinds } from "../../../connectors/mongodb/bson.ts";
import type { FindOptions } from "../../../connectors/mongodb/client.ts";
import { evaluateSync } from "../../../interpreter/constant.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import { convertValue } from "../../../interpreter/convert-value.ts";
import { walk } from "../../../interpreter/tree.ts";
import type { Expression, OrderByElement, SelectQuery } from "../../../parser/ast.ts";
import { formatOneLine } from "../../../parser/format.ts";
import { type DataType, type DateTime64Type, isArray, isNullable, isTuple, types } from "../../../types/index.ts";
import type { ColumnsDescription } from "../../columns.ts";
import type { ReadRequest } from "../../table.ts";
import { plainType } from "../databases/values.ts";
import { valueWriter } from "./write.ts";

/** Turns the condition, the order and the limit of a query into what `find` of MongoDB takes. */

type Filter = { readonly [name: string]: Bson };

const comparisons: Readonly<Record<string, string>> = {
	equals: "$eq",
	not_equals: "$ne",
	greater: "$gt",
	less: "$lt",
	greater_or_equals: "$gte",
	less_or_equals: "$lte",
};
/** The same with the sides exchanged. */
const inverted: Readonly<Record<string, string>> = { $gt: "$lt", $lt: "$gt", $gte: "$lte", $lte: "$gte" };

interface Constant {
	readonly value: Value;
	readonly type: DataType;
}

const everything: Filter = {};
const highest = 2n ** 63n;

/** A value as MongoDB has it for a type of column. */
function encode({ value, type }: Constant, isOid: boolean): BsonValue {
	const output = new BsonWriter();
	valueWriter(type, isOid)(output, "", type.columnOf([value]), 0);
	return new BsonValue(output.bytes[0]!, output.bytes.slice(2, output.length));
}

function timeOf(milliseconds: number): BsonValue {
	const output = new BsonWriter();
	output.u64(BigInt(milliseconds));
	return new BsonValue(kinds.date, output.view());
}

const isNumeric = (type: DataType): boolean => type.isNumber || type.id === "bool";

/** Numbers keep the type of the constant, since MongoDB compares all kinds of them. Flags are no numbers there. */
function numberFor({ value, type }: Constant, column: DataType): Constant {
	const isFlag = Number(value) === 0 || Number(value) === 1;
	if (column.id === "bool" && isFlag) return { value: Number(value), type: types.bool };
	if (type.id === "bool") return { value, type: types.uint8 };
	return { value, type: type.id === "uint64" && (value as bigint) < highest ? types.int64 : type };
}

class FilterMaker {
	readonly #columns: ColumnsDescription;
	readonly #oidColumns: ReadonlySet<string>;
	readonly #context: QueryContext;
	/** Only rows come through that the condition is true for. */
	isExact = true;
	/** The first part of the condition that MongoDB cannot check. */
	gap: Expression | undefined;

	constructor(columns: ColumnsDescription, oidColumns: ReadonlySet<string>, context: QueryContext) {
		this.#columns = columns;
		this.#oidColumns = oidColumns;
		this.#context = context;
	}

	#column(node: Expression): { readonly name: string; readonly type: DataType } | undefined {
		return node.kind === "identifier" && !node.isTable ? this.#columns.get(node.parts.join(".")) : undefined;
	}

	#constant(node: Expression): Constant | undefined {
		let isConstant = true;
		walk(node, ({ kind }) => {
			if (kind !== "function" && kind !== "literal") isConstant = false;
		});
		if (!isConstant) return undefined;
		try {
			return evaluateSync(node, this.#context);
		} catch {
			return undefined;
		}
	}

	/** The constant as a value of a column that is not nullable; undefined if there is no such value. */
	#converted(constant: Constant, column: DataType): Constant | undefined {
		if (constant.value === null) return { value: null, type: constant.type };
		if (isNumeric(constant.type) && isNumeric(column)) return numberFor(constant, column);
		try {
			const value = convertValue(constant.value, constant.type, column, true);
			return value === null ? undefined : { value, type: column };
		} catch {
			return undefined;
		}
	}

	/** The times that a column shows as one value: from the first one up to the one behind the last. Exact times have no such span. */
	#span({ value, type }: Constant): readonly [number, number] | undefined {
		if (value === null) return undefined;
		switch (type.id) {
			case "datetime":
				return [Number(value) * 1000, Number(value) * 1000 + 1000];
			case "date":
			case "date32": {
				const zone = TimeZone.get(this.#context.timeZone);
				const day = Number(value) + epochIndex;
				return [zone.dayStart(day) * 1000, zone.dayStart(day + 1) * 1000];
			}
			case "datetime64": {
				const length = 10 ** (3 - (type as DateTime64Type).scale);
				return length > 1 ? [Number(value) * length, (Number(value) + 1) * length] : undefined;
			}
		}
		return undefined;
	}

	#compare(node: Expression, other: Expression, operator: string): Filter | undefined {
		const column = this.#column(node);
		const constant = column && this.#constant(other);
		if (!constant) return undefined;
		const type = plainType(column.type);
		const converted = this.#converted(constant, type);
		if (!converted) return undefined;
		const { name } = column;
		// MongoDB finds that nothing is something else than a value.
		if (operator === "$ne" && isNullable(column.type)) this.isExact = false;
		if (operator !== "$eq" && operator !== "$ne" && (type.id === "uuid" || isArray(type))) {
			// They have another order there.
			this.isExact = false;
			return everything;
		}
		const span = this.#span(converted);
		if (!span) return { [name]: { [operator]: encode(converted, this.#oidColumns.has(name)) } };
		const [from, to] = [timeOf(span[0]), timeOf(span[1])];
		switch (operator) {
			case "$eq":
				return { [name]: { $gte: from, $lt: to } };
			case "$ne":
				return { [name]: { $not: { $gte: from, $lt: to } } };
			case "$gt":
				return { [name]: { $gte: to } };
			case "$gte":
				return { [name]: { $gte: from } };
			case "$lt":
				return { [name]: { $lt: from } };
			default:
				return { [name]: { $lt: to } };
		}
	}

	#isIn(node: Expression, list: Expression, isNegated: boolean): Filter | undefined {
		const column = this.#column(node);
		const constant = column && this.#constant(list);
		if (!constant || isArray(column.type)) return undefined;
		const { type, value } = constant;
		if (!isArray(type) && !isTuple(type)) return this.#compare(node, list, isNegated ? "$ne" : "$eq");
		const { name } = column;
		const own = plainType(column.type);
		const values: BsonValue[] = [];
		const spans: Filter[] = [];
		for (const [i, one] of (value as Value[]).entries()) {
			// A null in the list is not equal to anything.
			if (one === null) continue;
			const converted = this.#converted({ value: one, type: isArray(type) ? type.nested : type.elements[i]! }, own);
			if (!converted) return undefined;
			const span = this.#span(converted);
			if (span) spans.push({ [name]: { $gte: timeOf(span[0]), $lt: timeOf(span[1]) } });
			else values.push(encode(converted, this.#oidColumns.has(name)));
		}
		if (isNegated && isNullable(column.type)) this.isExact = false;
		if (spans.length > 0) return { [isNegated ? "$nor" : "$or"]: spans };
		return { [name]: { [isNegated ? "$nin" : "$in"]: values } };
	}

	/** Whether a column has a value that is not the default one. Rows without a value have the default one. */
	#isEmpty(node: Expression, isNegated: boolean): Filter | undefined {
		const column = this.#column(node);
		if (!column) return undefined;
		const type = plainType(column.type);
		if (type.id !== "string" && !isArray(type) && type.id !== "uuid") return undefined;
		return { [column.name]: { [isNegated ? "$nin" : "$in"]: [null, encode({ value: type.defaultValue(), type }, false)] } };
	}

	#whole(node: Expression): Filter | undefined {
		if (node.kind !== "function" || node.parameters || node.window) return undefined;
		const { name, args } = node;
		const [first, second] = args as [Expression, Expression];
		if (name === "and" || name === "or") {
			const parts = args.map((arg) => this.#whole(arg));
			return parts.includes(undefined) ? undefined : { [`$${name}`]: parts as Filter[] };
		}
		if (args.length === 1) {
			if (name === "empty" || name === "not_empty") return this.#isEmpty(first, name === "not_empty");
			const column = this.#column(first);
			if (!column || (name !== "is_null" && name !== "is_not_null")) return undefined;
			return { [column.name]: { [name === "is_null" ? "$eq" : "$ne"]: null } };
		}
		if (args.length !== 2) return undefined;
		if (name === "in" || name === "not_in") return this.#isIn(first, second, name === "not_in");
		const operator = comparisons[name];
		if (!operator) return undefined;
		return this.#compare(first, second, operator) ?? this.#compare(second, first, inverted[operator] ?? operator);
	}

	/** A filter that lets at least all rows through that the condition is true for. */
	make(node: Expression): Filter {
		const whole = this.#whole(node);
		if (whole) return whole;
		this.isExact = false;
		if (node.kind !== "function" || node.name !== "and") {
			this.gap ??= node;
			return everything;
		}
		const parts = node.args.map((arg) => this.make(arg)).filter((part) => part !== everything);
		return parts.length > 1 ? { $and: parts } : (parts[0] ?? everything);
	}
}

/** Whether MongoDB sorts the values of a type as we do. */
const isSortable = (type: DataType): boolean => isNumeric(type) || ["string", "date", "date32", "datetime", "datetime64"].includes(type.id);

/** The order in the words of MongoDB, or nothing if it would have another one. */
function sortBy(elements: readonly OrderByElement[], columns: ColumnsDescription): Filter | undefined {
	const sort: Record<string, Bson> = {};
	for (const { expression, descending, nullsLast = true, collation } of elements) {
		const name = expression.kind === "identifier" && !expression.isTable ? expression.parts.join(".") : "";
		const column = columns.get(name);
		// There, nothing is less than any value.
		if (!column || collation || !isSortable(plainType(column.type)) || (isNullable(column.type) && nullsLast)) return undefined;
		sort[name] ??= descending ? -1 : 1;
	}
	return sort;
}

const unsupported = (section: string): DbError =>
	new DbError(
		"NOT_IMPLEMENTED",
		`${section} section is not supported. You can disable this error with 'SET mongodb_throw_on_unsupported_query=0', but this may cause poor performance, and is highly not recommended`,
	);

/** Refuses what MongoDB should do itself, unless the user wants to read everything. */
function checkSections({ having, groupBy, groupingSets, groupByAll, windows, prewhere, limitBy }: SelectQuery): void {
	if (having) throw unsupported("HAVING");
	if (groupBy || groupingSets || groupByAll) throw unsupported("GROUP BY");
	if (windows) throw unsupported("WINDOW");
	if (prewhere) throw unsupported("PREWHERE");
	if (limitBy) throw unsupported("LIMIT BY");
}

const inconvertible = (node: Expression | OrderByElement): DbError =>
	new DbError(
		"NOT_IMPLEMENTED",
		`Only simple queries are supported, failed to convert expression '${formatOneLine(node)}' to MongoDB query. You can disable this restriction with 'SET mongodb_throw_on_unsupported_query=0', to read the full table and process on Timeplus side (this may cause poor performance)`,
	);

export interface MongoPlace {
	readonly collection: string;
	/** Names of columns that hold ids. */
	readonly oidColumns: ReadonlySet<string>;
}

/** What to ask MongoDB for. The query checks its condition again, so that a filter may let too many rows through. */
export function findFor({ collection, oidColumns }: MongoPlace, columns: ColumnsDescription, request: ReadRequest): FindOptions {
	const { context, query } = request;
	const projection = Object.fromEntries(request.columns.map((name) => [name, 1]));
	const all = { collection, filter: everything, projection, limit: 0 };
	if (!query) return all;
	const isStrict = context.settings.bool("mongodb_throw_on_unsupported_query");
	if (isStrict) checkSections(query);
	const joins = (query.from ?? []).flatMap((element) => (element.kind === "table" && element.join ? [element.join.type] : []));
	const isJoined = joins.length > 0;
	// Rows of the other table that find no partner here must not get one less.
	const isOptional = joins.includes("right") || joins.includes("full");
	const { orderBy, where } = query;
	const filled = orderBy?.find(({ withFill }) => withFill && (withFill.from || withFill.to || withFill.step));
	if (isStrict && filled && !isJoined) throw inconvertible(filled);
	const maker = new FilterMaker(columns, oidColumns, context);
	const filter = where && !isOptional ? maker.make(where) : everything;
	if (isStrict && maker.gap && !isJoined) throw inconvertible(where!);
	if (isJoined || !maker.isExact) return { ...all, filter };
	if (!orderBy) return { ...all, filter, limit: request.limitAfterFilter };
	const limit = filled ? 0 : (request.limitAfterSorting ?? 0);
	const sort = limit > 0 ? sortBy(orderBy, columns) : undefined;
	return sort ? { ...all, filter, sort, limit } : { ...all, filter };
}
