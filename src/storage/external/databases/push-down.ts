import { DbError } from "../../../common/errors.ts";
import { evaluateSync } from "../../../interpreter/constant.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import { valueToLiteral } from "../../../interpreter/literal.ts";
import { walk } from "../../../interpreter/tree.ts";
import type { Expression, FunctionCall, LiteralValue } from "../../../parser/index.ts";
import { formatFloat } from "../../../parser/quoting.ts";
import { DateTime64Type, DateTimeType, isDateTime, isDateTime64 } from "../../../types/index.ts";
import type { ReadRequest, Table } from "../../table.ts";
import { plainType, textOfValue } from "./values.ts";

/** Queries for other databases: the columns that are needed, and as much of the condition as every database understands. */

/** How a database writes names and texts. */
export interface Dialect {
	name(name: string): string;
	/** Undefined if there is no way to write it. */
	text(value: string): string | undefined;
}

const comparisons: Readonly<Record<string, string>> = {
	equals: "=",
	not_equals: "!=",
	less: "<",
	greater: ">",
	less_or_equals: "<=",
	greater_or_equals: ">=",
	like: "LIKE",
	not_like: "NOT LIKE",
};

interface Piece {
	readonly text: string;
	/** An operation needs brackets within another one. */
	readonly kind: "operation" | "row" | "value";
}

const operation = (text: string): Piece => ({ text, kind: "operation" });
const plain = (text: string | undefined): Piece | undefined => (text === undefined ? undefined : { text, kind: "value" });
const enclosed = ({ text, kind }: Piece): string => (kind === "operation" ? `(${text})` : text);

function row(pieces: readonly (Piece | undefined)[]): Piece | undefined {
	const parts = pieces.filter((piece) => piece !== undefined);
	return parts.length < pieces.length || parts.length === 0 ? undefined : { text: `(${parts.map(enclosed).join(", ")})`, kind: "row" };
}

/** Writes conditions. What it cannot write is `undefined`: the rows are filtered here again, so that parts can be left out. */
class ConditionWriter {
	readonly #hasColumn: (name: string) => boolean;
	readonly #dialect: Dialect;
	readonly #context: QueryContext;
	/** A part of the condition was left out. */
	hasGaps = false;

	constructor(hasColumn: (name: string) => boolean, dialect: Dialect, context: QueryContext) {
		this.#hasColumn = hasColumn;
		this.#dialect = dialect;
		this.#context = context;
	}

	#literal(value: LiteralValue): Piece | undefined {
		switch (value.type) {
			case "null":
				return plain("NULL");
			case "bool":
				return plain(String(value.value));
			case "float64":
				return Number.isFinite(value.value) ? plain(formatFloat(value.value)) : undefined;
			case "string":
				return plain(this.#dialect.text(value.value));
			case "tuple":
				return row(value.value.map((element) => this.#literal(element)));
			case "array":
			case "map":
				return undefined;
			default:
				if ("scale" in value) return plain(value.text);
				return plain("text" in value ? this.#dialect.text(value.text) : String(value.value));
		}
	}

	/** The value of an expression without columns. Times go as text, in the time zone of the server. */
	#constant(node: FunctionCall): Piece | undefined {
		let isConstant = true;
		walk(node, ({ kind }) => {
			if (kind !== "function" && kind !== "literal") isConstant = false;
		});
		if (!isConstant) return undefined;
		try {
			const { value, type } = evaluateSync(node, this.#context);
			const { timeZone } = this.#context.engine;
			const own = plainType(type);
			if (value === null) return plain("NULL");
			if (isDateTime(own)) return plain(this.#dialect.text(textOfValue(value, new DateTimeType(timeZone))));
			if (isDateTime64(own)) return plain(this.#dialect.text(textOfValue(value, new DateTime64Type(own.scale, timeZone))));
			if (own.id === "date" || own.id === "date32" || own.id.startsWith("enum")) return plain(this.#dialect.text(textOfValue(value, own)));
			const literal = valueToLiteral(value, own);
			return literal && literal.type !== "tuple" ? this.#literal(literal) : undefined;
		} catch {
			return undefined;
		}
	}

	/** A value or a condition with nothing left out. */
	#exact(node: Expression): Piece | undefined {
		if (node.kind === "literal") return this.#literal(node.value);
		if (node.kind === "identifier") {
			const name = node.parts.join(".");
			return this.#hasColumn(name) && !node.isTable ? plain(this.#dialect.name(name)) : undefined;
		}
		if (node.kind !== "function" || node.parameters || node.window) return undefined;
		const { name, args } = node;
		const constant = name === "tuple_cast" ? undefined : this.#constant(node);
		if (constant) return constant;
		const pieces = args.map((arg) => this.#exact(arg));
		if (name === "tuple_cast") return row(pieces);
		if (name === "in" || name === "not_in") return this.#membership(name === "in" ? "IN" : "NOT IN", pieces);
		const parts = pieces.map((piece) => piece && enclosed(piece));
		if (parts.includes(undefined)) return undefined;
		if (name === "and" || name === "or") return operation(parts.join(` ${name.toUpperCase()} `));
		if (name === "not") return operation(`NOT ${parts[0]}`);
		if (name === "is_null") return operation(`${parts[0]} IS NULL`);
		if (name === "is_not_null") return operation(`${parts[0]} IS NOT NULL`);
		const operator = comparisons[name];
		return operator ? operation(`${parts[0]} ${operator} ${parts[1]}`) : undefined;
	}

	#membership(operator: string, [value, list]: readonly (Piece | undefined)[]): Piece | undefined {
		if (!value || !list) return undefined;
		// `(a, b) IN (1, 2)` looks for one row.
		const isList = list.kind === "row" && (value.kind !== "row" || list.text.startsWith("(("));
		return operation(`${enclosed(value)} ${operator} ${isList ? list.text : `(${list.text})`}`);
	}

	/** A condition that is true at least for all rows that the given one is true for. */
	weakened(node: Expression): Piece | undefined {
		if (node.kind !== "function" || node.name !== "and") {
			const piece = this.#exact(node);
			if (!piece) this.hasGaps = true;
			return piece;
		}
		const pieces = node.args.map((arg) => this.weakened(arg)).filter((piece) => piece !== undefined);
		return pieces.length < 2 ? pieces[0] : operation(pieces.map(enclosed).join(" AND "));
	}
}

export interface RemoteRead {
	/** Of this server; its columns have the names of those over there. */
	readonly table: Table;
	/** The table over there as the query has to name it. */
	readonly from: string;
	readonly dialect: Dialect;
	readonly request: ReadRequest;
}

/** The query that gives the columns that somebody reads. */
export function queryFor({ table, from, dialect, request }: RemoteRead): string {
	const { columns, context, query } = request;
	const list = columns.map((name) => dialect.name(name)).join(", ");
	const select = `SELECT ${list} FROM ${from}`;
	if (!query?.where) return select;
	const writer = new ConditionWriter((name) => table.metadata.columns.has(name), dialect, context);
	const condition = writer.weakened(query.where)?.text;
	if (writer.hasGaps && context.settings.bool("external_table_strict_query")) {
		throw new DbError("INCORRECT_QUERY", "Query contains non-compatible expressions (and external_table_strict_query=true)");
	}
	if (condition === undefined || condition === "true" || condition === "1") return select;
	return `${select} WHERE ${condition === "0" || condition === "NULL" ? "false" : condition}`;
}
