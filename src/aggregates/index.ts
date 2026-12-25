import { registerExtremes } from "./extremes.ts";
import { registerExtremeRows } from "./extremes-k.ts";
import { registerRetractableExtremes } from "./extremes-retract.ts";
import { registerGroupArrays } from "./group-array.ts";
import { registerOtherGroupArrays } from "./group-array-others.ts";
import { registerUniqueArrays } from "./group-array-unique.ts";
import { registerDeltaSums } from "./delta-sums.ts";
import { registerIntervals } from "./intervals.ts";
import { registerLines } from "./lines.ts";
import { registerMappedArrays } from "./mapped-arrays.ts";
import { registerPlots } from "./plots.ts";
import { registerRegression } from "./regression.ts";
import { registerDistinctTypes } from "./distinct-types.ts";
import { registerFlameGraph } from "./flame-graph.ts";
import { registerNothing } from "./nothing.ts";
import { registerRates } from "./rates.ts";
import { registerCrossTab } from "./cross-tab.ts";
import { registerBitmaps } from "./group-bitmap.ts";
import { registerEventSequences } from "./event-sequences.ts";
import { registerMoments } from "./moments.ts";
import { registerQuantiles } from "./quantiles.ts";
import { registerSequenceNextNode } from "./sequence-next-node.ts";
import { registerTopK } from "./top-k.ts";
import { registerStatisticalTests } from "./statistical-tests.ts";
import { registerSums } from "./sums.ts";
import { registerUnique } from "./unique.ts";

registerSums();
registerExtremes();
registerExtremeRows();
registerRetractableExtremes();
registerGroupArrays();
registerOtherGroupArrays();
registerUniqueArrays();
registerBitmaps();
registerUnique();
registerQuantiles();
registerMoments();
registerStatisticalTests();
registerCrossTab();
registerEventSequences();
registerSequenceNextNode();
registerTopK();
registerDeltaSums();
registerIntervals();
registerLines();
registerRates();
registerMappedArrays();
registerPlots();
registerDistinctTypes();
registerFlameGraph();
registerNothing();
registerRegression();

export * from "./aggregate-function.ts";
export {
	type AggregateOptions,
	aggregateCombinators,
	aggregateProperties,
	getAggregateFunction,
	isAggregateFunctionName,
	setOrdinaryFunctions,
	simpleAggregateFunctionType,
	withoutLowCardinality,
} from "./factory.ts";
export { aggregateFunctionHints, aggregateFunctionOrder } from "./hints.ts";
export { makeStateType, stateTypeOf } from "./state-types.ts";
export { aggregateFunctionTypeFromName, literalParameter, simpleAggregateFunctionTypeFromName, valueParameter } from "./type-names.ts";
