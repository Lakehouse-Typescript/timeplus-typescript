import { DbError } from "../common/errors.ts";
import { SipHash } from "../common/hash/sip.ts";
import type { Expression, FunctionCall, Literal, LiteralValue, OrderByElement, WindowDefinition } from "./ast.ts";
import { formatOneLine } from "./format.ts";
import { formatLiteral } from "./quoting.ts";
import { swapHalves, treeHash } from "./tree.ts";

/** Names that columns get from the expressions that give them. */

/** Longer arrays and tuples are named by a hash. */
const MAX_NAMED_ELEMENTS = 100;

/** Numbers of the kinds of values in hashes. */
const valueKinds: Readonly<Record<LiteralValue["type"], number>> = {
	null: 0,
	uint64: 1,
	int64: 2,
	float64: 3,
	uint128: 4,
	int128: 5,
	string: 16,
	array: 17,
	tuple: 18,
	map: 26,
	bool: 28,
	uint256: 24,
	int256: 25,
};

export function hashValue(hash: SipHash, value: LiteralValue): void {
	hash.updateU8(valueKinds[value.type]);
	switch (value.type) {
		case "null":
			break;
		case "bool":
			hash.updateU8(value.value ? 1 : 0);
			break;
		case "float64":
			hash.updateF64(value.value);
			break;
		case "string":
			hash.updateU64(BigInt(value.value.length));
			hash.updateText(value.value);
			break;
		case "array":
		case "tuple":
			hash.updateU64(BigInt(value.value.length));
			for (const element of value.value) hashValue(hash, element);
			break;
		case "map":
			hash.updateU64(BigInt(value.value.length));
			for (const pair of value.value) hashValue(hash, { type: "tuple", value: pair });
			break;
		default: {
			const words = value.type.endsWith("64") ? 1 : value.type.endsWith("128") ? 2 : 4;
			for (let i = 0; i < words; i++) hash.updateU64(BigInt.asIntN(64, value.value >> BigInt(64 * i)));
		}
	}
}

/** A hash of 128 bits as text, with the first half in front. */
const hashText = (hash: bigint): string => `${hash >> 64n}_${BigInt.asUintN(64, hash)}`;

/** The same as {@link formatLiteral}, but tuples are written as `tuple(1, 2)`. */
function legacyText(value: LiteralValue): string {
	return value.type === "tuple" ? `tuple(${value.value.map(legacyText).join(", ")})` : formatLiteral(value);
}

function literalName({ value, legacyTupleName }: Pick<Literal, "value" | "legacyTupleName">): string {
	const isLong = (value.type === "array" || (value.type === "tuple" && !legacyTupleName)) && value.value.length > MAX_NAMED_ELEMENTS;
	if (isLong) {
		const hash = new SipHash();
		hashValue(hash, value);
		return `__${value.type}_${hashText(swapHalves(hash.get128()))}`;
	}
	return legacyTupleName ? legacyText(value) : formatLiteral(value);
}

/** The constant that `[1, 2]` or `(1, 2)` stands for if all elements are constants. */
function toLiteral({ name, args }: FunctionCall): LiteralValue | undefined {
	const type = name === "array_cast" ? "array" : name === "tuple_cast" ? "tuple" : undefined;
	if (!type) return undefined;
	const value: LiteralValue[] = [];
	for (const arg of args) {
		const element = arg.kind === "literal" ? arg.value : arg.kind === "function" ? toLiteral(arg) : undefined;
		if (!element) return undefined;
		value.push(element);
	}
	return { type, value };
}

const names = (nodes: readonly Expression[]): string => nodes.map(columnName).join(", ");

function functionName(node: FunctionCall): string {
	if (node.name === "view") throw new DbError("UNEXPECTED_EXPRESSION", "Table function view cannot be used as an expression");
	const value = toLiteral(node);
	if (value) return literalName({ value });
	if (node.codeName) return node.codeName;
	const parameters = node.parameters ? `(${names(node.parameters)})` : "";
	const window = node.windowName ?? (node.window ? `(${formatOneLine(node.window)})` : undefined);
	return `${node.coveredName ?? node.name}${parameters}(${names(node.args)})${window === undefined ? "" : ` OVER ${window}`}`;
}

/**
 * Name of the column that an expression gives. For an element of `ORDER BY` it is the name of its expression,
 * for the definition of a window its text. The name does not depend on {@link Literal.columnName}.
 */
export function columnName(node: Expression | OrderByElement | WindowDefinition): string {
	if ("preferAlias" in node && node.preferAlias && node.alias) return node.alias;
	return columnNameWithoutAlias(node);
}

/** The same even if the alias is preferred. */
export function columnNameWithoutAlias(node: Expression | OrderByElement | WindowDefinition): string {
	switch (node.kind) {
		case "identifier":
			return node.parts.join(".");
		case "literal":
			return literalName(node);
		case "function":
			return functionName(node);
		case "parameter":
			return node.name;
		case "subquery":
			if (node.alias) return node.alias;
			return node.cteName ?? `__subquery_${hashText(treeHash(node))}`;
		case "asterisk":
			return node.expression ? `${columnName(node.expression)}.*` : "*";
		case "qualified_asterisk":
			return `${node.qualifier.join(".")}.*`;
		case "columns": {
			const owner = node.expression ? columnName(node.expression) : node.qualifier?.join(".");
			const what = node.list ? names(node.list) : formatLiteral({ type: "string", value: node.pattern! });
			return `${owner === undefined ? "" : `${owner}.`}COLUMNS(${what})`;
		}
		case "session_range": {
			const range = `${columnName(node.start)}, ${columnName(node.end)}`;
			return `${node.includeStart ? "[" : "("}${range}${node.includeEnd ? "]" : ")"}`;
		}
		case "order_by_element":
			return columnName(node.expression);
		case "window_definition":
			return formatOneLine(node);
		default:
			throw new DbError("LOGICAL_ERROR", `Trying to get name of not a column: ${node.kind}`);
	}
}

/** The alias, or the name of the column if there is none. */
export function aliasOrColumnName(node: Expression): string {
	return node.alias || columnName(node);
}
