import { DbError } from "../common/errors.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { evaluateOrName } from "../interpreter/evaluate.ts";
import type { Expression } from "../parser/ast.ts";
import { formatLiteral } from "../parser/index.ts";
import { collectionName, type NamedCollection } from "./named-collections.ts";

/** Arguments of engines and functions that come from a named collection, such as `MySQL(name, port = 3307)`. */

export interface CollectionKeys {
	readonly required: readonly string[];
	readonly optional: readonly string[];
	/** More keys that may be there. */
	readonly pattern?: RegExp;
	/** Other names of required keys, one of which is enough. */
	readonly aliases?: Readonly<Record<string, string>>;
}

/** Throws if a key is missing or means nothing. */
export function checkKeys(collection: NamedCollection, { required, optional, pattern, aliases = {} }: CollectionKeys): void {
	const keys = `equired keys: ${required.join(", ")}, optional keys: ${optional.join(", ")}`;
	for (const key of collection.entries.keys()) {
		if (required.includes(key) || optional.includes(key) || pattern?.test(key)) continue;
		throw new DbError("BAD_ARGUMENTS", `Unexpected key ${key} in named collection. R${keys}`);
	}
	const missing = required.filter((key) => collection.get(key) === undefined && collection.get(aliases[key] ?? key) === undefined);
	if (missing.length > 0) throw new DbError("BAD_ARGUMENTS", `Required keys (${missing.join(", ")}) are not specified. All r${keys}`);
}

/** The collection that the first argument names, with the values of the others in it. `others` get what is no `key = value`. */
export async function collectionOf(
	args: readonly Expression[],
	context: QueryContext,
	others: Expression[] = [],
): Promise<NamedCollection | undefined> {
	const name = collectionName(args);
	if (name === undefined) return undefined;
	const { settings, engine } = context;
	const collection = engine.namedCollections.get(name);
	const values: [string, string][] = [];
	for (const node of args.slice(1)) {
		if (node.kind === "function" && node.name === "equals" && node.args.length === 2) {
			const [key, value] = [await evaluateOrName(node.args[0]!, context), await evaluateOrName(node.args[1]!, context)];
			if (key.type !== "string") throw new DbError("BAD_ARGUMENTS", `Argument 'key' must be a literal with type string, got ${key.type}`);
			values.push([key.value, value.type === "string" ? value.value : formatLiteral(value)]);
		} else if (node.kind !== "function") throw new DbError("BAD_ARGUMENTS", "Expected key-value argument or function");
		else if (settings.bool("allow_named_collection_override_by_default")) others.push(node);
		else {
			throw new DbError("BAD_ARGUMENTS", "Override not allowed because setting allow_override_by_default is disabled");
		}
	}
	return collection.withValues(values, settings);
}
