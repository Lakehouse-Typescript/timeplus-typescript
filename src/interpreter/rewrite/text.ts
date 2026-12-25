import type { Expression } from "../../parser/ast.ts";
export { backQuote, backQuoteIfNeeded, quoteString } from "../../parser/quoting.ts";
export function columnName(_node: Expression): string {
	throw new Error("later");
}
export function formatNode(_node: object, _oneLine?: boolean): string {
	throw new Error("later");
}
