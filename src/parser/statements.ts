import type { Statement, UseQuery } from "./ast.ts";
import { explainRule } from "./explain.ts";
import { nameRule } from "./identifiers.ts";
import { insertRule } from "./insert.ts";
import { stringRule } from "./literals.ts";
import { firstOf, keyword, type Rule, rule } from "./parser.ts";
import { selectUnionRule } from "./select.ts";
import { setRule, settingsListRule } from "./settings.ts";
import { watchRule } from "./watch.ts";

/** All statements, in the order in which they are tried. The order shows in the messages of syntax errors. */

const INTO_OUTFILE = keyword("INTO OUTFILE");
const COMPRESSION = keyword("COMPRESSION");
const FORMAT = keyword("FORMAT");
const SETTINGS = keyword("SETTINGS");

type WithOutput = Extract<Statement, { output?: unknown }>;

const outputQuery = firstOf<WithOutput>(() => [explainRule, selectUnionRule, watchRule]);

const withOutputRule: Rule<Statement> = rule("Query with output", (parser) => {
	const query = outputQuery(parser);
	if (!query) return undefined;
	const output: NonNullable<WithOutput["output"]> = {};
	if (parser.keyword(INTO_OUTFILE, false)) {
		const outfile = stringRule(parser);
		if (outfile === undefined) return undefined;
		output.outfile = outfile;
		if (parser.keyword(COMPRESSION)) {
			const compression = stringRule(parser);
			if (compression === undefined) return undefined;
			output.compression = compression;
		}
	}
	for (let i = 0; i < 2; i++) {
		if (output.format === undefined && parser.keyword(FORMAT)) {
			const format = nameRule(parser);
			if (format === undefined) return undefined;
			output.format = format;
		} else if (!output.settings && parser.keyword(SETTINGS)) {
			const settings = settingsListRule(parser);
			if (!settings) return undefined;
			output.settings = settings.changes;
		} else break;
	}
	if (Object.keys(output).length > 0) query.output = output;
	return query;
});

const USE = keyword("USE");

const useRule: Rule<UseQuery> = rule("USE query", (parser) => {
	const database = parser.keyword(USE) ? nameRule(parser) : undefined;
	return database === undefined ? undefined : { kind: "use", database };
});

const query = firstOf<Statement>(() => [withOutputRule, insertRule, useRule, setRule]);

export const queryRule: Rule<Statement> = rule("Query", (parser) => query(parser));
