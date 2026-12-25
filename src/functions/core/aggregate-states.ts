import type { AggregateFunctionType } from "../../aggregates/aggregate-function.ts";
import { type AggregateStateValue, type Column, ColumnAggregateState, ColumnConst } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import type { DataType } from "../../types/index.ts";
import type { Argument, ArgumentInfo, FunctionContext } from "../function.ts";

interface StateOperation {
	readonly type: DataType;
	execute(args: readonly Argument[], rows: number, context: FunctionContext): Column;
}

export const isAggregateState = (type: DataType): type is AggregateFunctionType => type.id === "aggregate_function";

const wrap = (state: unknown): AggregateStateValue => ({ aggregateState: true, state });
const stateAt = (column: Column, row: number) => (column.get(row) as AggregateStateValue).state;
const create = (type: DataType) => () => type.defaultValue() as AggregateStateValue;

/** Joins two states of the same function into one. */
export function plusStates(left: AggregateFunctionType, right: AggregateFunctionType): StateOperation {
	if (!left.equals(right)) {
		throw new DbError(
			"CANNOT_ADD_DIFFERENT_AGGREGATE_STATES",
			`Cannot add aggregate states of different functions: ${left.name} and ${right.name}`,
		);
	}
	const aggregate = left.function;
	return {
		type: left,
		execute([a, b], rows) {
			const states = Array.from({ length: rows }, (_, row) => {
				const state = aggregate.clone(stateAt(a!.column, row));
				aggregate.merge(state, stateAt(b!.column, row));
				return wrap(state);
			});
			return new ColumnAggregateState(states, create(left));
		},
	};
}

/** A state that is merged with itself, as if all of its rows had come `n` times. */
export function multiplyStates(args: readonly ArgumentInfo[], position: number): StateOperation {
	const type = args[position]!.type as AggregateFunctionType;
	const aggregate = type.function;
	return {
		type,
		execute(columns, rows) {
			const states = columns[position]!.column;
			const factor = columns[1 - position]!.column;
			if (!factor.isConst) {
				throw new DbError("ILLEGAL_COLUMN", "Illegal column of argument of aggregation state multiply. Should be integer constant");
			}
			const times = BigInt((factor as ColumnConst).value as number | bigint);
			const multiply = (source: unknown): AggregateStateValue => {
				const result = aggregate.create();
				const power = aggregate.clone(source);
				for (let rest = times; rest > 0n; ) {
					if (rest % 2n === 1n) {
						aggregate.merge(result, power);
						rest--;
					} else {
						aggregate.merge(power, aggregate.clone(power));
						rest /= 2n;
					}
				}
				return wrap(result);
			};
			if (states.isConst) return new ColumnConst(new ColumnAggregateState([multiply(stateAt(states, 0))], create(type)), rows);
			return new ColumnAggregateState(
				Array.from({ length: rows }, (_, row) => multiply(stateAt(states, row))),
				create(type),
			);
		},
	};
}
