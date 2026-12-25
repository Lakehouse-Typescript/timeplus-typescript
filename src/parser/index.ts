/** Reading of queries into syntax trees, and what else has to do with their text. */

export * from "./ast.ts";
export { type AnyNode, children, mapChildren, walk } from "./children.ts";
export { aliasOrColumnName, columnName, columnNameWithoutAlias } from "./column-name.ts";
export { type FormatOptions, formatNode, type PrintableNode } from "./format.ts";
export { toOneLineQuery } from "./lexer.ts";
export { normalizedQueryHash, normalizeQuery } from "./normalize-query.ts";
export type { ParserOptions } from "./parser.ts";
export { backQuote, backQuoteIfNeeded, formatLiteral, quoteString } from "./quoting.ts";
export { checkTreeLimits } from "./tree-limits.ts";
export { dumpTree, expressionTree, statementTree, type TreeNode, treeHash } from "./tree.ts";
export {
	parseColumns,
	parseDataType,
	parseExpression,
	parseExpressions,
	parseSelect,
	parseStatement,
	parseStatements,
	type StatementInText,
} from "./parse.ts";
export { parseQueryPipe } from "./query-pipe.ts";
