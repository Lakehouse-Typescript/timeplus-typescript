import { registerExtremes } from "./extremes.ts";
import { registerExtremeRows } from "./extremes-k.ts";
import { registerRetractableExtremes } from "./extremes-retract.ts";
import { registerSums } from "./sums.ts";

registerSums();
registerExtremes();
registerExtremeRows();
registerRetractableExtremes();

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
export { aggregateFunctionTypeFromName, simpleAggregateFunctionTypeFromName } from "./type-names.ts";
