import type { CreateQuery, KeyValuePair } from "../parser/ast.ts";
import { cloneNode, formatNode } from "../parser/index.ts";

/** Puts `[HIDDEN]` in the place of passwords, also inside of brackets. */
const withoutPasswords = (pairs: readonly KeyValuePair[]): KeyValuePair[] =>
	pairs.map((pair) => {
		if (pair.key === "password") return { ...pair, value: { kind: "literal", value: { type: "string", value: "[HIDDEN]" } } };
		return Array.isArray(pair.value) ? { ...pair, value: withoutPasswords(pair.value) } : pair;
	});

/** Text of a definition as `SHOW CREATE` and `system.tables` have it. Only the second one has the passwords of dictionaries in it. */
export function definitionText(definition: CreateQuery, showUuid: boolean, { hidePasswords = false, multiline = true } = {}): string {
	const shown = cloneNode(definition);
	const source = hidePasswords ? shown.dictionary?.source : undefined;
	if (source) source.pairs = withoutPasswords(source.pairs);
	if (!showUuid) {
		delete shown.uuid;
		delete shown.toInnerUuid;
	}
	if (shown.input) delete shown.storage?.engine;
	return formatNode(shown, { multiline });
}
