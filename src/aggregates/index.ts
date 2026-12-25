import { registerCrossTab } from "./cross-tab.ts";
import { registerDeltaSums } from "./delta-sums.ts";
import { registerDistinctTypes } from "./distinct-types.ts";
import { registerEventSequences } from "./event-sequences.ts";
import { registerExtremes } from "./extremes.ts";
import { registerExtremeRows } from "./extremes-k.ts";
import { registerRetractableExtremes } from "./extremes-retract.ts";
import { registerFlameGraph } from "./flame-graph.ts";
import { registerGroupArrays } from "./group-array.ts";
import { registerOtherGroupArrays } from "./group-array-others.ts";
import { registerUniqueArrays } from "./group-array-unique.ts";
import { registerBitmaps } from "./group-bitmap.ts";
import { registerIntervals } from "./intervals.ts";
import { registerLines } from "./lines.ts";
import { registerMappedArrays } from "./mapped-arrays.ts";
import { registerMoments } from "./moments.ts";
import { registerNothing } from "./nothing.ts";
import { registerPlots } from "./plots.ts";
import { registerQuantiles } from "./quantiles.ts";
import { registerRates } from "./rates.ts";
import { registerRegression } from "./regression.ts";
import { registerSequenceNextNode } from "./sequence-next-node.ts";
import { registerStatisticalTests } from "./statistical-tests.ts";
import { registerSums } from "./sums.ts";
import { registerTopK } from "./top-k.ts";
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
export { literalParameter, valueParameter } from "./parameters.ts";
export { makeStateType, stateTypeOf } from "./state-types.ts";
export { aggregateFunctionTypeFromName, simpleAggregateFunctionTypeFromName } from "./type-names.ts";
