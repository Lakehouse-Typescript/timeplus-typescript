import { DbError } from "../../common/errors.ts";
import type { Expression, Identifier, LiteralValue, QueryParameter } from "../../parser/ast.ts";
import { backQuote } from "./text.ts";
import { castTo } from "./types.ts";

/** `{name:type}` in statements. */

/** Reads the text of a value, written as in the TSV format. Gives the value and how many characters it took. */
export type ParseValue = (text: string, type: string) => { value: LiteralValue; length: number };

type Tree = Record<string, unknown>;

/** Goes through a statement of any kind and puts what `replace` gives in place of parameters and of names that have them. */
function mapParameters<T>(node: T, replace: (node: QueryParameter | Identifier) => Expression): T {
	if (node === null || typeof node !== "object") return node;
	if (Array.isArray(node)) {
		for (let i = 0; i < node.length; i++) node[i] = mapParameters(node[i], replace);
		return node;
	}
	const { kind, parameters } = node as Tree;
	if (kind === "parameter" || (kind === "identifier" && parameters)) return replace(node as unknown as QueryParameter | Identifier) as T;
	for (const key in node) node[key] = mapParameters(node[key], replace);
	return node;
}

/** Puts values in place of `{name:type}` and `{name:identifier}`. Throws if a value is missing or does not fit its type. */
export function replaceQueryParameters<T extends object>(statement: T, values: ReadonlyMap<string, string>, parse: ParseValue): T {
	const textOf = ({ name }: QueryParameter): string => {
		const text = values.get(name);
		if (text === undefined) throw new DbError("UNKNOWN_QUERY_PARAMETER", `Substitution ${backQuote(name)} is not set`);
		return text;
	};
	return mapParameters(statement, (node) => {
		if (node.kind === "identifier") {
			const { parameters = {}, ...rest } = node;
			return { ...rest, parts: node.parts.map((part, i) => (parameters[i] ? textOf(parameters[i]) : part)) };
		}
		const text = textOf(node);
		const { value, length } = parse(text, node.type);
		if (length !== text.length) {
			throw new DbError(
				"BAD_QUERY_PARAMETER",
				`Value ${text} cannot be parsed as ${node.type} for query parameter '${node.name}' because it isn't parsed completely: ` +
					`only ${length} of ${text.length} bytes was parsed: ${text.slice(0, length)}`,
			);
		}
		const cast = castTo({ kind: "literal", value }, node.type);
		if (node.alias) cast.alias = node.alias;
		return cast;
	});
}

/** Names of the parameters in a statement, with their types. */
export function queryParameters(statement: object): Map<string, string> {
	const found = new Map<string, string>();
	mapParameters(statement, (node) => {
		if (node.kind === "parameter") found.set(node.name, node.type);
		else for (const { name, type } of Object.values(node.parameters ?? {})) found.set(name, type);
		return node;
	});
	return found;
}
