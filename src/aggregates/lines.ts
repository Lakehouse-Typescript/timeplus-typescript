/** Functions that take rows as points: `bounding_ratio`, `simple_linear_regression` and `largest_triangle_three_buckets`. */
import { type ArrayBuilder, type Column, type ColumnBuilder, type TupleBuilder, type Value, VariantValue } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { fail } from "../common/errors.ts";
import { unstableSort } from "../processors/sort/unstable.ts";
import { ArrayType, DateTime64Type, DateTimeType, type DataType, TupleType, types } from "../types/index.ts";
import { floatReader, numericWidth, scaledReader } from "./numbers.ts";
import { type Rows, SlotsFunction } from "./slots.ts";
import { isNumber, type Samples, SamplesFunction } from "./statistical-tests.ts";
import {
	type Call,
	defineAggregate,
	illegalType,
	isIntegerParameter,
	noParameters,
	type RowStep,
	twoArguments,
	wrongCount,
} from "./support.ts";

/** `bounding_ratio`: the slope between the points that are farthest to the left and to the right. */
class BoundingRatioFunction extends SlotsFunction {
	/** Whether there was a point, and the coordinates of the two points. */
	readonly width = 5;
	readonly resultType = types.float64;

	addRows(slots: Float64Array, args: readonly Column[], { start, end, groups, group, mask }: Rows): void {
		const x = this.floats(args, 0);
		const y = this.floats(args, 1);
		for (let row = start; row < end; row++) {
			if (mask && mask[row - start] === 0) continue;
			const at = (groups ? groups[row]! : group) * 5;
			const position = x[row]!;
			if (slots[at] === 0) {
				slots[at] = 1;
				slots[at + 1] = slots[at + 3] = position;
				slots[at + 2] = slots[at + 4] = y[row]!;
			} else if (position < slots[at + 1]!) {
				slots[at + 1] = position;
				slots[at + 2] = y[row]!;
			} else if (position > slots[at + 3]!) {
				slots[at + 3] = position;
				slots[at + 4] = y[row]!;
			}
		}
	}

	override merge(state: Float64Array, other: Float64Array): void {
		if (other[0] === 0) return;
		if (state[0] === 0) {
			state.set(other);
			return;
		}
		if (other[1]! < state[1]!) state.set(other.subarray(1, 3), 1);
		if (other[3]! > state[3]!) state.set(other.subarray(3, 5), 3);
	}

	result(state: Float64Array, output: ColumnBuilder): void {
		output.append(state[0] === 0 ? Number.NaN : (state[4]! - state[2]!) / (state[3]! - state[1]!));
	}

	override serialize(state: Float64Array, output: ByteWriter): void {
		output.u8(state[0] === 0 ? 1 : 0);
		if (state[0] !== 0) for (let i = 1; i < 5; i++) output.f64(state[i]!);
	}

	override deserialize(input: ByteReader): Float64Array {
		const state = this.create();
		if (input.u8() !== 0) return state;
		state[0] = 1;
		for (let i = 1; i < 5; i++) state[i] = input.f64();
		return state;
	}
}

/** `simple_linear_regression`: the line that is closest to the points. */
class LinearRegressionFunction extends SlotsFunction {
	/** The number of points, and the sums of x, y, x * x and x * y. */
	readonly width = 5;
	readonly resultType = new TupleType([types.float64, types.float64], ["k", "b"]);

	addRows(slots: Float64Array, args: readonly Column[], { start, end, groups, group, mask }: Rows): void {
		const xs = this.floats(args, 0);
		const ys = this.floats(args, 1);
		for (let row = start; row < end; row++) {
			if (mask && mask[row - start] === 0) continue;
			const at = (groups ? groups[row]! : group) * 5;
			const x = xs[row]!;
			const y = ys[row]!;
			slots[at]! += 1;
			slots[at + 1]! += x;
			slots[at + 2]! += y;
			slots[at + 3]! += x * x;
			slots[at + 4]! += x * y;
		}
	}

	result(state: Float64Array, output: ColumnBuilder): void {
		const [count, x, y, xx, xy] = state as unknown as [number, number, number, number, number];
		const divisor = xx * count - x * x;
		const slope = divisor === 0 ? Number.NaN : (xy * count - x * y) / divisor;
		const tuple = output as TupleBuilder;
		tuple.elements[0]!.append(slope);
		tuple.elements[1]!.append(count === 0 ? Number.NaN : (y - slope * x) / count);
		tuple.commit();
	}

	override serialize(state: Float64Array, output: ByteWriter): void {
		output.u64(BigInt(state[0]!));
		for (let i = 1; i < 5; i++) output.f64(state[i]!);
	}

	override deserialize(input: ByteReader): Float64Array {
		const state = this.create();
		state[0] = Number(input.u64());
		for (let i = 1; i < 5; i++) state[i] = input.f64();
		return state;
	}
}

/** The coordinates of dates and times are their numbers without a scale. */
const isMoment = ({ id }: DataType): boolean => /^date/.test(id);

/** Coordinates of moments get their type back, without the time zone. All others are floats. */
function coordinateType(type: DataType): DataType {
	if (type instanceof DateTime64Type) return new DateTime64Type(type.scale);
	if (type.id === "datetime") return new DateTimeType();
	return isMoment(type) ? type : types.float64;
}

/** `largest_triangle_three_buckets`: the points that show the form of a line best. */
class TriangleFunction extends SamplesFunction {
	readonly resultType: DataType;
	readonly #count: number;

	constructor({ name, types: argumentTypes, parameters }: Call) {
		super(name, argumentTypes);
		if (parameters.length !== 1) wrongCount(`Aggregate function ${name} require one parameter`);
		const [count] = parameters as [Value];
		if (count instanceof VariantValue || !isIntegerParameter(count) || count < 0) {
			illegalType(`Aggregate function ${name} require first parameter to be a UInt64`);
		}
		this.#count = Number(count);
		this.resultType = new ArrayType(new TupleType(argumentTypes.map(coordinateType)));
	}

	bind(args: readonly Column[]): RowStep<Samples> {
		const [readX, readY] = args.map((column, i) => {
			const type = this.argumentTypes[i]!;
			return isMoment(type) ? floatReader(type, column) : scaledReader(type, column);
		}) as [(row: number) => number, (row: number) => number];
		return (state, row) => {
			const x = readX(row);
			const y = readY(row);
			if (Number.isNaN(x) || Number.isNaN(y)) return;
			state.x.push(x);
			state.y.push(y);
		};
	}

	result(state: Samples, output: ColumnBuilder): void {
		const { size } = state.x;
		const order = new Uint32Array(size).map((_, i) => i);
		const positions = Float64Array.from(order, (i) => state.x.get(i) as number);
		unstableSort(order, 0, size, (a, b) => positions[a]! < positions[b]!);
		const x = Float64Array.from(order, (i) => positions[i]!);
		const y = Float64Array.from(order, (i) => state.y.get(i) as number);
		const array = output as ArrayBuilder;
		const tuple = array.data as TupleBuilder;
		const [appendX, appendY] = tuple.elements.map((builder, i) => {
			const isWide = this.argumentTypes[i]!.id === "datetime64";
			return (value: number) => builder.append(isWide ? BigInt(value) : value);
		}) as [(value: number) => void, (value: number) => void];
		for (const i of choosePoints(x, y, this.#count)) {
			appendX(x[i]!);
			appendY(y[i]!);
			tuple.commit();
		}
		array.commit();
	}
}

/** The indexes of the points to keep: the first, the last, and from each part between them the one with the largest triangle. */
function choosePoints(x: Float64Array, y: Float64Array, count: number): number[] {
	const size = x.length;
	if (size <= count) return Array.from(x.keys());
	if (count <= 2) return [0, size - 1].slice(0, count);
	const chosen = [0];
	const width = (size - 2) / (count - 2);
	let start = 1;
	let center = 1 + Math.floor(width);
	for (let i = 0; i < count - 2; i++) {
		const end = Math.min(1 + Math.floor(width * (i + 2)), size);
		let meanX = 0;
		let meanY = 0;
		for (let j = center; j < end; j++) {
			meanX += x[j]!;
			meanY += y[j]!;
		}
		meanX /= end - center;
		meanY /= end - center;
		const lastX = x[chosen[i]!]!;
		const lastY = y[chosen[i]!]!;
		let best = start;
		let largest = 0;
		for (let j = start; j < center; j++) {
			const area = Math.abs(0.5 * (lastX * y[j]! + x[j]! * meanY + meanX * lastY - lastX * meanY - x[j]! * lastY - meanX * y[j]!));
			if (area > largest) {
				largest = area;
				best = j;
			}
		}
		chosen.push(best);
		start = center;
		center = end;
	}
	chosen.push(size - 1);
	return chosen;
}

const hasNumber = (type: DataType): boolean => isNumber(type) || isMoment(type) || /^(enum|interval|ipv4)/.test(type.id);

export function registerLines(): void {
	defineAggregate("bounding_ratio", (call) => {
		noParameters(call);
		const list = twoArguments(call);
		if (!list.every(hasNumber)) {
			fail("BAD_ARGUMENTS", `Illegal types of arguments of aggregate function ${call.name}, must have number representation.`);
		}
		return new BoundingRatioFunction(call.name, list);
	});
	defineAggregate("simple_linear_regression", (call) => {
		noParameters(call);
		const list = twoArguments(call);
		if (list.some((type) => numericWidth(type) === 0 || numericWidth(type) > 8 || type.id.startsWith("enum"))) {
			illegalType(
				`Illegal types (${list[0].name}, ${list[1].name}) of arguments of aggregate function ${call.name}, must be Native Ints, Native UInts or Floats`,
			);
		}
		return new LinearRegressionFunction(call.name, list);
	});
	defineAggregate(
		"largest_triangle_three_buckets",
		(call) => {
			twoArguments(call).forEach((type, i) => {
				if (isNumber(type) || isMoment(type)) return;
				fail(
					"NOT_IMPLEMENTED",
					`Aggregate function ${call.name} only supports Date, Date32, DateTime, DateTime64 and Number as the ${i === 0 ? "first" : "second"} argument`,
				);
			});
			return new TriangleFunction(call);
		},
		{ aliases: "lttb" },
	);
}
