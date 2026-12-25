import { registerSums } from "./sums.ts";

registerSums();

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
