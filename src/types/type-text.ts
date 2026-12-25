import type { Expression } from "../parser/ast.ts";
import { parseDataType } from "../parser/index.ts";

/** A type as it was written: a name and what stands in its brackets. */
export interface TypeNode {
	name: string;
	/** Absent if there are no brackets. */
	args?: TypeArgument[];
}

export type TypeArgument =
	| { kind: "type"; type: TypeNode }
	/** Element of a tuple or path of a json type: `name type`. */
	| { kind: "named"; name: string; type: TypeNode }
	| { kind: "number"; value: number; text: string }
	| { kind: "string"; value: string }
	/** Parameter of an aggregate function. */
	| { kind: "array"; elements: TypeArgument[] }
	/** `'name' = 1` of an enum, or `key = value` of dynamic and json, where the key is not in quotes. */
	| { kind: "equals"; key: string; value: number; quoted?: boolean }
	/** `SKIP path` or `SKIP REGEXP 'pattern'` of a json type. */
	| { kind: "skip"; path?: string; parts?: string[]; pattern?: string }
	/** Anything else, which no type can have as an argument. */
	| { kind: "expression"; expression: Expression };

/** Reads the text of a type into its parts. */
export function parseTypeNode(text: string): TypeNode {
	return /^[a-z][a-z0-9_]*$/.test(text) && text !== "double" ? { name: text } : parseDataType(text);
}
