/** Functions for intervals between two numbers: `interval_length_sum` and `max_intersections`. */
import type { Column, ColumnBuilder } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { fail } from "../common/errors.ts";
import { unstableSort } from "../processors/sort/unstable.ts";
import { type DataType, isFloat, types } from "../types/index.ts";
import type { AggregateFunction } from "./aggregate-function.ts";
import { FilteredFunction } from "./filtered.ts";
import { numericWidth } from "./numbers.ts";
import {
	BoundAggregate,
	defineAggregate,
	illegalType,
	noParameters,
	type NullOptions,
	type RowStep,
	twoArguments,
	wrongCount,
} from "./support.ts";
import { type NumberKind, NumberList, type NumberValue, numberKindOf, numberValues, typeOfKind, wrapperOf } from "./value-list.ts";

const MAX_SIZE = 0xffffff;

/** Integers and floats with up to 64 bits, and `bool`. */
const isNativeNumber = (type: DataType): boolean => numericWidth(type) > 0 && numericWidth(type) <= 8 && !type.id.startsWith("enum");

interface Segments {
	begins: NumberList;
	ends: NumberList;
	sorted: boolean;
}

/** `interval_length_sum`: the length of all that is covered by intervals. */
class IntervalLengthFunction extends BoundAggregate<Segments> {
	readonly resultType: DataType;
	readonly #kind: NumberKind;

	constructor(argumentTypes: readonly DataType[]) {
		super("interval_length_sum", argumentTypes);
		this.#kind = numberKindOf(argumentTypes[0]!);
		this.resultType = isFloat(argumentTypes[0]!) ? types.float64 : types.uint64;
	}

	override withNulls({ argumentTypes, parameters }: NullOptions): AggregateFunction {
		return new FilteredFunction(this, {
			name: this.name,
			argumentTypes,
			parameters,
			condition: false,
			nullableResult: false,
			writesPresence: false,
		}) as AggregateFunction;
	}

	create(): Segments {
		return { begins: new NumberList(this.#kind), ends: new NumberList(this.#kind), sorted: false };
	}

	bind([begins, ends]: readonly Column[]): RowStep<Segments> {
		const readBegin = numberValues(begins!, this.#kind);
		const readEnd = numberValues(ends!, this.#kind);
		return (state, row) => {
			let begin = readBegin(row);
			let end = readEnd(row);
			if (begin === end) return;
			if (end < begin) [begin, end] = [end, begin];
			const { size } = state.begins;
			if (state.sorted && size > 0) state.sorted = state.begins.get(size - 1) <= begin;
			state.begins.push(begin);
			state.ends.push(end);
		};
	}

	merge(state: Segments, other: Segments): void {
		if (other.begins.size === 0) return;
		const middle = state.begins.size;
		state.begins.pushAll(other.begins);
		state.ends.pushAll(other.ends);
		const { size } = state.begins;
		const less = segmentOrder(state);
		const order = new Uint32Array(size).map((_, i) => i);
		if (!state.sorted && !other.sorted) unstableSort(order, 0, size, less);
		else {
			if (!state.sorted) unstableSort(order, 0, middle, less);
			if (!other.sorted) unstableSort(order, middle, size, less);
			mergeInPlace(order, middle, less);
		}
		reorder(state, order);
		state.sorted = true;
	}

	result(state: Segments, output: ColumnBuilder): void {
		const { begins } = state;
		if (!state.sorted) {
			const order = new Uint32Array(begins.size).map((_, i) => i);
			unstableSort(order, 0, order.length, segmentOrder(state));
			reorder(state, order);
			state.sorted = true;
		}
		const isWide = this.#kind === "u64" || this.#kind === "i64";
		const wrap = this.#kind === "f32" || this.#kind === "i32" || isWide ? wrapperOf(this.#kind) : undefined;
		const length = (from: NumberValue, to: NumberValue): NumberValue => {
			const difference = ((to as number) - (from as number)) as NumberValue;
			return wrap ? wrap(difference) : difference;
		};
		let sum: NumberValue = isWide ? 0n : 0;
		if (state.begins.size > 0) {
			let begin = state.begins.get(0);
			let end = state.ends.get(0);
			for (let i = 1; i < state.begins.size; i++) {
				const next = state.begins.get(i);
				const nextEnd = state.ends.get(i);
				if (end < next) {
					sum = ((sum as number) + (length(begin, end) as number)) as NumberValue;
					begin = next;
					end = nextEnd;
				} else if (nextEnd > end) end = nextEnd;
			}
			sum = ((sum as number) + (length(begin, end) as number)) as NumberValue;
		}
		output.append(this.resultType === types.float64 ? sum : BigInt.asUintN(64, BigInt(sum)));
	}

	serialize({ begins, ends, sorted }: Segments, output: ByteWriter): void {
		output.u8(sorted ? 1 : 0);
		output.u64(BigInt(begins.size));
		for (let i = 0; i < begins.size; i++) {
			begins.writeAt(i, output);
			ends.writeAt(i, output);
		}
	}

	deserialize(input: ByteReader): Segments {
		const state = this.create();
		state.sorted = input.u8() !== 0;
		const size = Number(input.u64());
		if (size > MAX_SIZE) fail("TOO_LARGE_ARRAY_SIZE", "Too large array size");
		for (let i = 0; i < size; i++) {
			state.begins.readNext(input);
			state.ends.readNext(input);
		}
		return state;
	}

	override clone({ begins, ends, sorted }: Segments): Segments {
		return { begins: begins.clone(), ends: ends.clone(), sorted };
	}
}

function segmentOrder({ begins, ends }: Segments): (a: number, b: number) => boolean {
	return (a, b) => {
		const x = begins.get(a);
		const y = begins.get(b);
		return x < y || (x === y && ends.get(a) < ends.get(b));
	};
}

function reorder(state: Segments, order: Uint32Array): void {
	const { begins, ends } = state;
	state.begins = new NumberList(begins.kind, order.length);
	state.ends = new NumberList(ends.kind, order.length);
	for (const from of order) {
		state.begins.push(begins.get(from));
		state.ends.push(ends.get(from));
	}
}

/** `std::inplace_merge`, which begins with the end if the second part is shorter. With nans this makes a difference. */
function mergeInPlace(order: Uint32Array, middle: number, less: (a: number, b: number) => boolean): void {
	const first = order.slice(0, middle);
	const second = order.slice(middle);
	if (first.length <= second.length) {
		let at = 0;
		for (let i = 0, j = 0; i < first.length; at++) {
			if (j === second.length) {
				order.set(first.subarray(i), at);
				return;
			}
			order[at] = less(second[j]!, first[i]!) ? second[j++]! : first[i++]!;
		}
		return;
	}
	let at = order.length - 1;
	for (let i = first.length - 1, j = second.length - 1; j >= 0; at--) {
		if (i < 0) {
			order.set(second.subarray(0, j + 1), 0);
			return;
		}
		order[at] = less(second[j]!, first[i]!) ? first[i--]! : second[j--]!;
	}
}

/** Beginnings and ends of intervals in the order in which they came. */
interface Points {
	positions: NumberList;
	/** 1 for a beginning and -1 for an end. */
	weights: NumberList;
}

/** `max_intersections` and `max_intersections_position`: how many intervals have a part in common at most, and where. */
class IntersectionsFunction extends BoundAggregate<Points> {
	readonly resultType: DataType;
	readonly #kind: NumberKind;

	constructor(name: string, argumentTypes: readonly DataType[]) {
		super(name, argumentTypes);
		this.#kind = numberKindOf(argumentTypes[0]!);
		this.resultType = name === "max_intersections" ? types.uint64 : typeOfKind(this.#kind);
	}

	create(): Points {
		return { positions: new NumberList(this.#kind), weights: new NumberList("i64") };
	}

	bind([begins, ends]: readonly Column[]): RowStep<Points> {
		const readBegin = numberValues(begins!, this.#kind);
		const readEnd = numberValues(ends!, this.#kind);
		return ({ positions, weights }, row) => {
			const begin = readBegin(row);
			const end = readEnd(row);
			if (!Number.isNaN(begin)) {
				positions.push(begin);
				weights.push(1n);
			}
			if (!Number.isNaN(end)) {
				positions.push(end);
				weights.push(-1n);
			}
		};
	}

	merge(state: Points, other: Points): void {
		state.positions.pushAll(other.positions);
		state.weights.pushAll(other.weights);
	}

	result({ positions, weights }: Points, output: ColumnBuilder): void {
		const begins = new NumberList(this.#kind);
		const ends = new NumberList(this.#kind);
		for (let i = 0; i < positions.size; i++) (weights.get(i) === 1n ? begins : ends).push(positions.get(i));
		begins.sort();
		ends.sort();
		let count = 0;
		let most = 0;
		let position: NumberValue | undefined;
		for (let i = 0, j = 0; i < begins.size; i++) {
			const begin = begins.get(i);
			for (; j < ends.size && ends.get(j) <= begin; j++) count--;
			if (++count > most) {
				most = count;
				position = begin;
			}
		}
		if (this.name === "max_intersections") output.append(BigInt(most));
		else if (position === undefined) output.appendDefault();
		else output.append(position);
	}

	/** Proton writes the memory of its pairs, where the position is filled up to 8 bytes. */
	serialize({ positions, weights }: Points, output: ByteWriter): void {
		output.varUInt(positions.size);
		for (let i = 0; i < positions.size; i++) {
			const start = output.length;
			positions.writeAt(i, output);
			while (output.length < start + 8) output.u8(0);
			weights.writeAt(i, output);
		}
	}

	deserialize(input: ByteReader): Points {
		const state = this.create();
		const size = input.varUInt();
		if (size > MAX_SIZE) fail("TOO_LARGE_ARRAY_SIZE", "Too large array size");
		for (let i = 0; i < size; i++) {
			const start = input.position;
			state.positions.readNext(input);
			input.take(start + 8 - input.position);
			state.weights.readNext(input);
		}
		return state;
	}

	override clone({ positions, weights }: Points): Points {
		return { positions: positions.clone(), weights: weights.clone() };
	}
}

export function registerIntervals(): void {
	defineAggregate("interval_length_sum", ({ name, types: argumentTypes }) => {
		if (argumentTypes.length !== 2) wrongCount(`Aggregate function ${name} requires two timestamps argument.`);
		const [first, second] = argumentTypes as [DataType, DataType];
		if (first.id !== second.id) {
			illegalType(
				`Illegal types ${first.name} and ${second.name} of arguments of aggregate function ${name}, both arguments should have same data type`,
			);
		}
		if (!isNativeNumber(first) && first.id !== "date" && first.id !== "datetime") {
			illegalType(
				`Illegal type ${first.name} of argument of aggregate function ${name}, must be native integral type, date/datetime or float`,
			);
		}
		return new IntervalLengthFunction(argumentTypes);
	});
	for (const kind of ["max_intersections", "max_intersections_position"]) {
		defineAggregate(kind, (call) => {
			const { name } = call;
			const [first, second] = twoArguments(call);
			noParameters(call);
			if (numericWidth(first) === 0) {
				illegalType(`Illegal types ${first.name} and ${second.name} of argument for aggregate function ${name}`);
			}
			[first, second].forEach((type, i) => {
				if (!isNativeNumber(type)) illegalType(`${name}: ${i === 0 ? "first" : "second"} argument must be represented by integer`);
			});
			if (!first.equals(second)) illegalType(`${name}: arguments must have the same type`);
			return new IntersectionsFunction(name, call.types);
		});
	}
}
