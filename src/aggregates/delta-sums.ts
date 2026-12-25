/** `delta_sum` and `delta_sum_timestamp`: sums of how much values grow from row to row. */
import type { Column, ColumnBuilder } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import type { DataType } from "../types/index.ts";
import { numericWidth } from "./numbers.ts";
import { BoundAggregate, type Call, defineAggregate, illegalType, noParameters, type RowStep, wrongCount } from "./support.ts";
import {
	type NumberKind,
	type NumberValue,
	numberKindOf,
	numberValues,
	readNumber,
	typeOfKind,
	wrapperOf,
	writeNumber,
	zeroOf,
} from "./value-list.ts";

interface Deltas {
	sum: NumberValue;
	first: NumberValue;
	last: NumberValue;
	/** When the first and the last value were seen; only with times. */
	from: NumberValue;
	to: NumberValue;
	hasSeen: boolean;
}

class DeltaSumFunction extends BoundAggregate<Deltas> {
	readonly resultType: DataType;
	readonly #kind: NumberKind;
	readonly #timeKind: NumberKind | undefined;
	readonly #wrap: (value: NumberValue) => NumberValue;

	constructor(name: string, argumentTypes: readonly DataType[]) {
		super(name, argumentTypes);
		const [type, time] = argumentTypes as [DataType, DataType?];
		this.#kind = numberKindOf(type);
		this.#timeKind = time && numberKindOf(time);
		this.#wrap = wrapperOf(this.#kind);
		this.resultType = typeOfKind(this.#kind);
	}

	create(): Deltas {
		const zero = zeroOf(this.#kind);
		const never = this.#timeKind ? zeroOf(this.#timeKind) : 0;
		return { sum: zero, first: zero, last: zero, from: never, to: never, hasSeen: false };
	}

	/** Adds the way from one value to another, if it goes up, and one more sum. */
	#grow(state: Deltas, from: NumberValue, to: NumberValue, more?: NumberValue): void {
		const wrap = this.#wrap;
		// all are of the same kind
		if (from < to) state.sum = wrap((state.sum as number) + (wrap((to as number) - (from as number)) as number));
		if (more !== undefined) state.sum = wrap((state.sum as number) + (more as number));
	}

	bind([values, times]: readonly Column[]): RowStep<Deltas> {
		const read = numberValues(values!, this.#kind);
		const readTime = times && numberValues(times, this.#timeKind!);
		return (state, row) => {
			const value = read(row);
			if (state.hasSeen) this.#grow(state, state.last, value);
			state.last = value;
			const time = readTime?.(row);
			if (time !== undefined) state.to = time;
			if (state.hasSeen) return;
			state.hasSeen = true;
			state.first = value;
			if (time !== undefined) state.from = time;
		};
	}

	merge(state: Deltas, other: Deltas): void {
		if (!other.hasSeen) return;
		if (!state.hasSeen) {
			Object.assign(state, other);
			return;
		}
		if (!this.#timeKind) {
			// states are taken to come one after the other; a lower value means that a counter began anew
			if (state.last < other.first) state.sum = this.#wrap((state.sum as number) + (this.#between(state.last, other) as number));
			else if (other.first < state.last) state.sum = this.#wrap((state.sum as number) + (other.sum as number));
			else return;
			state.last = other.last;
		} else if (isBefore(state, other)) {
			this.#grow(state, state.last, other.first, other.sum);
			state.last = other.last;
			state.to = other.to;
		} else if (isBefore(other, state)) {
			this.#grow(state, other.last, state.first, other.sum);
			state.first = other.first;
			state.from = other.from;
		} else if (state.first < other.first) {
			state.first = other.first;
			state.last = other.last;
		}
	}

	/** The sum of a state that comes later together with the way up to it. */
	#between(last: NumberValue, { sum, first }: Deltas): NumberValue {
		const wrap = this.#wrap;
		return wrap((sum as number) + (wrap((first as number) - (last as number)) as number));
	}

	result({ sum }: Deltas, output: ColumnBuilder): void {
		output.append(sum);
	}

	serialize({ sum, first, last, from, to, hasSeen }: Deltas, output: ByteWriter): void {
		const time = this.#timeKind;
		writeNumber(this.#kind, sum, output);
		writeNumber(this.#kind, first, output);
		if (time) writeNumber(time, from, output);
		writeNumber(this.#kind, last, output);
		if (time) writeNumber(time, to, output);
		output.u8(hasSeen ? 1 : 0);
	}

	deserialize(input: ByteReader): Deltas {
		const state = this.create();
		const time = this.#timeKind;
		state.sum = readNumber(this.#kind, input);
		state.first = readNumber(this.#kind, input);
		if (time) state.from = readNumber(time, input);
		state.last = readNumber(this.#kind, input);
		if (time) state.to = readNumber(time, input);
		state.hasSeen = input.u8() !== 0;
		return state;
	}

	override clone(state: Deltas): Deltas {
		return { ...state };
	}
}

function isBefore(a: Deltas, b: Deltas): boolean {
	if (a.to < b.from) return true;
	return a.to === b.from && (a.to < b.to || a.from < b.from);
}

const isPlainNumber = (type: DataType): boolean => numericWidth(type) > 0 && !type.id.startsWith("enum");

export function registerDeltaSums(): void {
	const options = { defaultWhenEmpty: true, dependsOnOrder: true };
	const checkCount = ({ name, types }: Call, count: number) => {
		if (types.length !== count) wrongCount(`Incorrect number of arguments for aggregate function ${name}`);
	};
	defineAggregate(
		"delta_sum",
		(call) => {
			const { name, types } = call;
			noParameters(call);
			checkCount(call, 1);
			const [type] = types as [DataType];
			if (!isPlainNumber(type)) illegalType(`Illegal type ${type.name} of argument for aggregate function ${name}`);
			return new DeltaSumFunction(name, types);
		},
		options,
	);
	defineAggregate(
		"delta_sum_timestamp",
		(call) => {
			const { name, types } = call;
			noParameters(call);
			checkCount(call, 2);
			types.forEach((type, i) => {
				if (isPlainNumber(type) || type.id === "date" || type.id === "datetime") return;
				illegalType(
					`Illegal type ${type.name} of argument for aggregate function ${name}, must be int, float,${i === 0 ? " " : ""}date, datetime`,
				);
			});
			return new DeltaSumFunction(name, types);
		},
		options,
	);
}
