import { maskText } from "../common/masks.ts";
import type { Statement } from "../parser/ast.ts";
import { cloneNode, formatNode } from "../parser/index.ts";
import { withoutSecrets } from "../parser/secrets.ts";
import type { QueryContext } from "./context.ts";
import { parseParameter } from "./parameters.ts";
import { replaceQueryParameters } from "./rewrite/parameters.ts";

/** Without one of these words there is no secret in a query. */
const maySecret = /crypt|mysql|postgresql|remote|password|identified|secret|credential|token|private_key/i;

/** Undefined if the parameters do not fit, for which the query is going to fail. */
function withParameters(statement: Statement, parameters: QueryContext["parameters"]): Statement | undefined {
	const copy = cloneNode(statement);
	try {
		replaceQueryParameters(copy, parameters, parseParameter);
		return copy;
	} catch {
		return undefined;
	}
}

/** The text of a query for logs and lists: with the values of its parameters, and without secrets and the data to insert. */
export function loggedText(statement: Statement, { text, parameters, settings }: QueryContext): string {
	let shown = parameters.size > 0 ? withParameters(statement, parameters) : undefined;
	if (maySecret.test(text)) shown = withoutSecrets(shown ?? statement) ?? shown;
	const own = statement.kind === "insert" ? text.slice(0, statement.dataStart) : text;
	const masked = maskText(shown ? formatNode(shown) : own);
	const most = settings.number("log_queries_cut_to_length");
	return most > 0 ? masked.slice(0, most) : masked;
}
