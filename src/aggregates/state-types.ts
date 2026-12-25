import type { Value } from "../columns/index.ts";
import type { DataType } from "../types/index.ts";
import { type AggregateFunction, AggregateFunctionType } from "./aggregate-function.ts";
import { BoundAggregate, parameterText } from "./support.ts";

/** Functions with the same key have the same states. */
export function stateKeyOf(aggregate: AggregateFunction): string {
	if (aggregate instanceof BoundAggregate) return aggregate.stateKey;
	const { name, parameters, argumentTypes } = aggregate;
	return `${name}(${parameters.map(parameterText).join(", ")})(${argumentTypes.map((type) => type.baseName).join(", ")})`;
}

/** A type of states that is equal to other types with the same states. */
class StateType extends AggregateFunctionType {
	override equals(other: DataType): boolean {
		return this === other || (other instanceof AggregateFunctionType && stateKeyOf(this.function) === stateKeyOf(other.function));
	}
}

/** Makes `aggregate_function(name(parameters), types…)`. */
export function makeStateType(
	aggregate: AggregateFunction,
	argumentTypes: readonly DataType[] = aggregate.argumentTypes,
	parameters: readonly Value[] = aggregate.parameters,
	version: number | undefined = aggregate instanceof BoundAggregate ? aggregate.version : undefined,
): DataType {
	const args = parameters.length > 0 ? `(${parameters.map(parameterText).join(", ")})` : "";
	const parts = [...(version ? [version] : []), aggregate.name + args, ...argumentTypes.map((type) => type.name)];
	return new StateType(aggregate, `aggregate_function(${parts.join(", ")})`);
}

/** The type of the states of a function, as `_state` gives them. */
export function stateTypeOf(aggregate: AggregateFunction): DataType {
	return (aggregate instanceof BoundAggregate ? aggregate.stateType : undefined) ?? makeStateType(aggregate);
}
