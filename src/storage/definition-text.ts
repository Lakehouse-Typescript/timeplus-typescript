import type { CreateQuery, Expression, KeyValuePair } from "../parser/ast.ts";
import { cloneNode, formatNode } from "../parser/index.ts";

const hidden: Expression = { kind: "literal", value: { type: "string", value: "[HIDDEN]" } };

/** Puts `[HIDDEN]` in the place of passwords, also inside of brackets. */
const withoutPasswords = (pairs: readonly KeyValuePair[]): KeyValuePair[] =>
	pairs.map((pair) => {
		if (pair.key === "password") return { ...pair, value: hidden };
		return Array.isArray(pair.value) ? { ...pair, value: withoutPasswords(pair.value) } : pair;
	});

/** Text of a definition as `SHOW CREATE` and `system.tables` have it. Only the second one has the passwords of dictionaries in it. */
export function definitionText(definition: CreateQuery, showUuid: boolean, { hidePasswords = false, multiline = true } = {}): string {
	const shown = cloneNode(definition);
	const source = hidePasswords ? shown.dictionary?.source : undefined;
	if (source) source.pairs = withoutPasswords(source.pairs);
	const engine = shown.storage?.engine;
	// The tables of databases of these kinds.
	const hasPassword = shown.table !== undefined && (engine?.name === "MySQL" || engine?.name === "PostgreSQL");
	if (hidePasswords && hasPassword && engine.args.length >= 5) engine.args[4] = hidden;
	if (!showUuid) {
		delete shown.uuid;
		delete shown.toInnerUuid;
	}
	if (shown.input) delete shown.storage?.engine;
	return formatNode(shown, { multiline });
}
