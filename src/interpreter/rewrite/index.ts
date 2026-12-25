/**
 * Everything that changes the tree of a query before it is planned, in the order in which it is called:
 *
 * 1. on the statement as it was parsed: `replaceQueryParameters`, `applyWithGlobal`, `separateIntersectExcept`, `normalizeUnions`;
 * 2. on each query, before its tables are known: `applyWithAlias` and `applyWithSubquery` (only for a query that is not a subquery),
 *    `unnestSubqueries`, `checkEmit`, `applyEmitLast`;
 * 3. with the tables: `rewriteJoins`, for streams `semanticsOfQuery`, `trackChanges`, `addEventTimeCondition`, for all `substituteStreamingFunctions`;
 * 4. on each query with the columns of its tables, as in `TreeRewriter::analyzeSelect`: `rewritePartitionBy`, `renameDuplicatedColumns`,
 *    `optimizeCounts`, `shareJsonValues`, `translateQualifiedNames`, `optimizeLogicalExpressions`, `normalizeQuery`, `removeUnneededColumns`,
 *    (scalar subqueries), `markLegacyTuples`, `pushPredicatesDown`, `optimizeConditions`, `optimizeQuery`, `collectArrayJoin`,
 *    `resolveJoinStrictness`, `collectAggregates`, `collectWindowFunctions`, `markAfterWindow`, `collectRequiredColumns`, `replaceAliasColumns`;
 * 5. `moveToPrewhere` if the table can use it, and `repeatPrewhere`; for streams `checkEmitVersion` and `collectSeekPoints`.
 *
 * Trees are changed in place. A function that may have to replace the whole tree gives the new one back.
 */

export { optimizeCounts } from "./aggregate-calls.ts";
export {
	type ArrayJoinNames,
	assertNoAggregates,
	assertNoWindows,
	collectAggregates,
	collectArrayJoin,
	collectRequiredColumns,
	collectWindowFunctions,
	columnsFor,
	inHashOrder,
	markAfterWindow,
	missingColumns,
	orderForErrors,
	type RequiredColumns,
	removeUnneededColumns,
	renameDuplicatedColumns,
	replaceAliasColumns,
} from "./collect.ts";
export { optimizeConditions, optimizeLogicalExpressions } from "./conditions.ts";
export { type AggregateTraits, type Constant, type Counters, newCounters, type Rewritable, type RewriteContext } from "./context.ts";
export { applyEmitLast, checkEmit } from "./emit.ts";
export { joinKindAndStrictness, joinOf, type RewriteJoinsOptions, resolveJoinStrictness, rewriteJoins, splitConjunction } from "./joins.ts";
export { expandColumnList, translateQualifiedNames } from "./names.ts";
export {
	markLegacyTuples,
	type NormalizeOptions,
	normalizeFunctionNames,
	normalizeQuery,
	replacePositionalArguments,
} from "./normalize.ts";
export { optimizeQuery, type QueryTables } from "./optimize.ts";
export { type ParseValue, queryParameters, replaceQueryParameters } from "./parameters.ts";
export { otherQueries, type PushDownOptions, type PushedDown, pushPredicatesDown } from "./predicates.ts";
export { moveToPrewhere, type PrewhereOptions, repeatPrewhere } from "./prewhere.ts";
export { addEventTimeCondition, collectSeekPoints, isFixedPoint, parseSeekTo, parseTimePoint, type SeekPoint } from "./seek.ts";
export {
	canTrackChanges,
	isKeyedStorage,
	type QuerySemantics,
	type SemanticOptions,
	type StreamSemantic,
	semanticOf,
	semanticsOfQuery,
} from "./semantic.ts";
export { applyWithGlobal, normalizeUnions, separateIntersectExcept } from "./statement.ts";
export {
	analyzeShape,
	checkEmitVersion,
	checkEventTimeColumn,
	emitsChangelog,
	isChangelogSubquery,
	rewriteAsChangelogQuery,
	rewriteAsChangelogSubquery,
	rewriteAsSubquery,
	rewritePartitionBy,
	shareJsonValues,
	substituteStreamingFunctions,
	type TrackChangesOptions,
	trackChanges,
} from "./streaming.ts";
export {
	hopArguments,
	intervalCall,
	intervalOf,
	type SessionArguments,
	sessionArguments,
	tumbleArguments,
	type WindowInterval,
	withUnitOf,
} from "./windows.ts";
export { applyWithAlias, applyWithSubquery, unnestSubqueries } from "./with.ts";
