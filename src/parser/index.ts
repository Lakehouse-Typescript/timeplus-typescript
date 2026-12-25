/** Reading of queries into syntax trees, and what else has to do with their text. */

export * from "./ast.ts";
export { type AnyNode, children, mapChildren, walk } from "./children.ts";
export { aliasOrColumnName, columnName, columnNameWithoutAlias } from "./column-name.ts";
export { type FormatOptions, formatExpressions, formatNode, type PrintableNode } from "./format.ts";
export { toOneLineQuery } from "./lexer.ts";
export { normalizedQueryHash, normalizeQuery } from "./normalize-query.ts";
export {
	parseCall,
	parseColumns,
	parseDataType,
	parseExpression,
	parseExpressions,
	parseSelect,
	parseSettingExpression,
	parseStatement,
	parseStatements,
	type StatementInText,
} from "./parse.ts";
export type { ParserOptions } from "./parser.ts";
export { parseQueryPipe } from "./query-pipe.ts";
export { backQuote, backQuoteIfNeeded, formatLiteral, quoteString } from "./quoting.ts";
export { dumpTree, expressionTree, statementTree, type TreeNode, treeHash } from "./tree.ts";
export { checkTreeLimits } from "./tree-limits.ts";
