import type { AggregateFunction, GroupedStates } from "../aggregates/aggregate-function.ts";
import { createGroups } from "../aggregates/aggregate-function.ts";
import { type Column, ColumnVector } from "../columns/index.ts";
import type { DataType } from "../types/index.ts";

const LANES = 4;
/** The largest state for which Proton uses lanes. */
const MAX_BYTES = 16;

/** Bytes of one value, or infinity if it has no fixed size of up to 8 bytes. */
export function fixedBytes(type: DataType): number {
	const column = type.createColumn();
	return column instanceof ColumnVector ? column.data.BYTES_PER_ELEMENT : Number.POSITIVE_INFINITY;
}

/** Bytes of the state of functions whose results depend on the order of rows. Infinity if the order does not matter. */
function stateBytes({ name, argumentTypes }: AggregateFunction): number {
	const widths = argumentTypes.map(fixedBytes);
	const [first = 0, second = 0] = widths;
	const isFloat = argumentTypes.some(({ id }) => id === "float32" || id === "float64");
	switch (name) {
		case "any":
		case "first_value":
		case "earliest":
		case "any_last":
		case "last_value":
		case "latest":
			return 2 * first;
		case "arg_min":
		case "arg_max":
			return Math.ceil((2 * first) / second) * second + 2 * second;
		case "delta_sum":
			return 4 * first;
		case "delta_sum_timestamp":
			return Math.ceil((3 * first) / second) * second + 3 * second;
		case "sum":
		case "sum_with_overflow":
			return isFloat ? 8 : Number.POSITIVE_INFINITY;
		case "avg":
		case "sum_count":
		case "avg_weighted":
		case "sum_kahan":
			return isFloat ? 16 : Number.POSITIVE_INFINITY;
		case "exponential_moving_average":
			return 16;
		case "var_samp":
		case "var_pop":
		case "stddev_samp":
		case "stddev_pop":
		case "covar_samp":
		case "covar_pop":
			return argumentTypes.every(({ id }) => id === "float32") ? 16 : Number.POSITIVE_INFINITY;
		default:
			return Number.POSITIVE_INFINITY;
	}
}

/**
 * For keys of one byte Proton gathers small states in four lanes: each fourth row goes to the same one. The states of the lanes are then
 * merged one after the other, and the rows that are left over come last. So `any(x)` is not always the value of the first row.
 */
export function usesLanes(call: AggregateFunction): boolean {
	return stateBytes(call) <= MAX_BYTES;
}

export function addInLanes(
	call: AggregateFunction,
	states: GroupedStates,
	groups: Uint32Array,
	size: number,
	args: readonly Column[],
	rows: number,
): void {
	const end = rows - (rows % LANES);
	if (end > 0) {
		const lanes = createGroups(call);
		lanes.ensure(size * LANES);
		const places = new Uint32Array(end);
		const used = new Uint8Array(size * LANES);
		for (let row = 0; row < end; row++) {
			const place = groups[row]! * LANES + (row % LANES);
			places[row] = place;
			used[place] = 1;
		}
		lanes.add(places, args, 0, end);
		for (let place = 0; place < used.length; place++) {
			if (used[place] !== 0) states.merge(Math.floor(place / LANES), lanes.get(place));
		}
	}
	if (end < rows) states.add(groups, args, end, rows);
}
