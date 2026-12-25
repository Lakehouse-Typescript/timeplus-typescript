/** `xirr`, `exponential_moving_average`, and `agg_throw`, which serves for tests. */
import type { Column, ColumnBuilder } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { fail } from "../common/errors.ts";
import { exp2 } from "../common/exp.ts";
import { pow } from "../common/pow.ts";
import { type DataType, types } from "../types/index.ts";
import { introsort } from "./libcxx.ts";
import { floatReader, numericWidth, scaledReader } from "./numbers.ts";
import { type Rows, SlotsFunction } from "./slots.ts";
import { isNumber } from "./statistical-tests.ts";
import {
	BoundAggregate,
	type Call,
	defineAggregate,
	getFloat,
	illegalType,
	numberParameter,
	type RowStep,
	twoArguments,
	wrongCount,
} from "./support.ts";

/** `exponential_moving_average(half)(value, time)`: an average where the weight of a value halves each time that `half` goes by. */
class ExponentialAverageFunction extends SlotsFunction {
	/** The weighted sum and the time that it is for. */
	readonly width = 2;
	readonly resultType = types.float64;
	readonly #half: number;

	constructor({ name, types: argumentTypes, parameters }: Call) {
		super(name, argumentTypes, parameters);
		if (parameters.length !== 1) wrongCount(`Aggregate function ${name} requires exactly one parameter: half decay time.`);
		this.#half = numberParameter(parameters[0]);
	}

	#add(slots: Float64Array, at: number, value: number, time: number): void {
		const last = slots[at + 1]!;
		if (last > time) slots[at]! += value * exp2(-(last - time) / this.#half);
		else if (last < time) {
			slots[at] = value + slots[at]! * exp2(-(time - last) / this.#half);
			slots[at + 1] = time;
		} else slots[at]! += value;
	}

	addRows(slots: Float64Array, args: readonly Column[], { start, end, groups, group, mask }: Rows): void {
		const values = this.floats(args, 0);
		const times = this.floats(args, 1);
		for (let row = start; row < end; row++) {
			if (!mask || mask[row - start] !== 0) this.#add(slots, (groups ? groups[row]! : group) * 2, values[row]!, times[row]!);
		}
	}

	override merge(state: Float64Array, other: Float64Array): void {
		this.#add(state, 0, other[0]!, other[1]!);
	}

	result(state: Float64Array, output: ColumnBuilder): void {
		output.append(state[0]! / (1 / (1 - exp2(-1 / this.#half))));
	}
}

interface Payment {
	readonly value: number;
	readonly day: number;
}

interface Payments {
	/** The rate in percent to begin with. */
	rate: number;
	hasRate: boolean;
	list: Payment[];
	result: number | undefined;
}

const MOST_STEPS = 100;
const EPSILON = 0.0000001;

/** `xirr(value, day, rate)`: the yearly rate for which payments make up for each other. */
class RateFunction extends BoundAggregate<Payments> {
	readonly resultType = types.float64;

	create(): Payments {
		return { rate: 0, hasRate: false, list: [], result: undefined };
	}

	bind([values, days, rates]: readonly Column[]): RowStep<Payments> {
		const [valueType, , rateType] = this.argumentTypes as [DataType, DataType, DataType?];
		const read = floatReader(valueType, values!);
		const readRate = rates && scaledReader(rateType!, rates);
		return (state, row) => {
			if (!state.hasRate) state.rate = readRate ? readRate(row) * 100 : 10;
			state.hasRate = true;
			state.list.push({ value: read(row), day: days!.get(row) as number });
			state.result = undefined;
		};
	}

	/** Proton keeps the rate of the first state even if it has none yet, and then it is any number, mostly close to 0. */
	merge(state: Payments, other: Payments): void {
		for (const payment of other.list) state.list.push(payment);
		state.result = undefined;
	}

	result(state: Payments, output: ColumnBuilder): void {
		if (state.result === undefined) {
			introsort(state.list, (a, b) => a.day < b.day);
			state.result = findRate(state);
		}
		output.append(state.result);
	}

	serialize({ rate, list }: Payments, output: ByteWriter): void {
		output.f64(rate);
		output.varUInt(list.length);
		for (const { value, day } of list) {
			output.f64(value);
			output.i32(day);
		}
	}

	deserialize(input: ByteReader): Payments {
		const rate = input.f64();
		const size = input.varUInt();
		input.need(size * 12);
		return { rate, hasRate: true, list: Array.from({ length: size }, () => ({ value: input.f64(), day: input.i32() })), result: undefined };
	}

	override clone(state: Payments): Payments {
		return { ...state, list: state.list.slice() };
	}
}

/** What all payments were worth on the first day. */
function valueAt(list: readonly Payment[], rate: number): number {
	let sum = 0;
	for (const { value, day } of list) sum += value / pow(1 + rate / 100, (day - list[0]!.day) / 365);
	return sum;
}

function findRate({ rate, list }: Payments): number {
	let last = rate;
	let before = rate + 1;
	let value = valueAt(list, last);
	let valueBefore = valueAt(list, before);
	let nextValue = 0;
	let scale = 1;
	for (let step = 1; ; step++) {
		if (Math.abs(valueBefore - value) <= EPSILON || Math.abs(before - last) <= EPSILON) return 0;
		const slope = (valueBefore - value) / (before - last);
		const next = last + (0 - value) / slope / scale;
		if (next > -100) nextValue = valueAt(list, next);
		if (Math.abs(next - last) / ((Math.abs(last) + Math.abs(before)) / 2) <= 0.0000005) return next / 100;
		if (step >= MOST_STEPS) return 0;
		if (!(next > -100)) scale *= 2;
		else {
			scale = 1;
			before = last;
			valueBefore = value;
			last = next;
			value = nextValue;
		}
	}
}

/** `agg_throw(probability)`: fails sometimes when a state is made. */
class ThrowingFunction extends BoundAggregate<null> {
	readonly resultType = types.uint8;
	readonly #probability: number;

	constructor({ name, types: argumentTypes, parameters }: Call) {
		super(name, argumentTypes, parameters);
		this.#probability = parameters.length === 0 ? 1 : getFloat(parameters[0]!);
	}

	create(): null {
		if (Math.random() <= this.#probability) {
			fail("AGGREGATE_FUNCTION_THROW", `Aggregate function ${this.name} has thrown exception successfully`);
		}
		return null;
	}

	bind(): RowStep<null> {
		return () => {};
	}

	merge(): void {}

	result(_state: null, output: ColumnBuilder): void {
		output.appendDefault();
	}

	serialize(_state: null, output: ByteWriter): void {
		output.u8(0);
	}

	deserialize(input: ByteReader): null {
		input.u8();
		return null;
	}

	override clone(): null {
		return null;
	}
}

export function registerRates(): void {
	defineAggregate("exponential_moving_average", (call) => {
		for (const type of twoArguments(call)) {
			if (!isNumber(type)) illegalType(`Both arguments for aggregate function ${call.name} must have numeric type, got ${type.name}`);
		}
		return new ExponentialAverageFunction(call);
	});
	defineAggregate(
		"xirr",
		({ name, types: argumentTypes, parameters }) => {
			const [value, day] = argumentTypes as [DataType, DataType];
			if (argumentTypes.length !== 2 && argumentTypes.length !== 3) {
				wrongCount(`Incorrect number of arguments for aggregate function ${name}`);
			}
			if (numericWidth(value) === 0 || value.id.startsWith("enum")) {
				illegalType(`Illegal type  ${value.name} of argument for aggregate function ${name}`);
			}
			if (day.id === "date32") fail("LOGICAL_ERROR", "Logical error: AggregateFunctionFactory returned nullptr");
			if (day.id !== "date") illegalType(`Illegal type  ${day.name} of argument for aggregate function ${name}`);
			return new RateFunction(name, argumentTypes, parameters);
		},
		{ defaultWhenEmpty: true, dependsOnOrder: true },
	);
	defineAggregate("agg_throw", (call) => {
		if (call.parameters.length > 1) wrongCount(`Aggregate function ${call.name} cannot have more than one parameter`);
		return new ThrowingFunction(call);
	});
}
