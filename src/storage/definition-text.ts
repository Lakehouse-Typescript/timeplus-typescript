import type { CreateQuery, Expression, KeyValuePair } from "../parser/ast.ts";
import { cloneNode, formatNode } from "../parser/index.ts";
import { isMaterializedView } from "./view-kinds.ts";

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

/** Text of a definition file: everything that is needed to make the table again. Its name is that of the file. */
export function savedText(definition: CreateQuery): string {
	const { asTable, ifNotExists, orReplace, output, database, select, ...rest } = definition;
	const saved: CreateQuery = { ...rest };
	if (definition.object !== "dictionary") saved.attach = true;
	// The query of a view belongs to it, that of a stream has only filled it.
	if (select && (definition.object === "view" || isMaterializedView(definition.object))) saved.select = select;
	if (definition.uuid) {
		if (definition.table !== undefined) saved.table = "_";
		else saved.database = "_";
	} else if (definition.table === undefined && database !== undefined) saved.database = database;
	return `${formatNode(saved, { multiline: true })}\n`;
}
