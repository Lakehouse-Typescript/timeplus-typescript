/** Functions whose states are a few floats, which lie side by side for all groups. */
import type { Column, ColumnVector } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { type DataType, isDecimal } from "../types/index.ts";
import type { GroupedStates } from "./aggregate-function.ts";
import { scaledReader } from "./numbers.ts";
import { BoundAggregate, BoundStates, grown, type MaskedStates, type RowStep } from "./support.ts";

/** Which rows to add and where. Row `i` belongs to group `groups[i]`, or all of them to `group`. */
export interface Rows {
	readonly start: number;
	readonly end: number;
	readonly groups: Uint32Array | undefined;
	readonly group: number;
	/** Rows with a zero are left out; the first byte is for row `start`. */
	readonly mask?: Uint8Array | undefined;
}

export abstract class SlotsFunction extends BoundAggregate<Float64Array> {
	/** How many floats a state has. */
	abstract readonly width: number;
	readonly #columns: (Column | undefined)[] = [];
	readonly #floats: Float64Array[] = [];

	/** Adds rows to the states, which start at `width` times the number of their group. */
	abstract addRows(slots: Float64Array, args: readonly Column[], rows: Rows): void;

	/** An argument as floats. Blocks are often taken in by parts, so the last one is kept. */
	protected floats(args: readonly Column[], index: number): Float64Array {
		const column = args[index]!;
		if (this.#columns[index] !== column) {
			this.#columns[index] = column;
			this.#floats[index] = floatsOfColumn(this.argumentTypes[index]!, column);
		}
		return this.#floats[index]!;
	}

	create(): Float64Array {
		return new Float64Array(this.width);
	}

	bind(args: readonly Column[]): RowStep<Float64Array> {
		return (state, row) => this.addRows(state, args, { start: row, end: row + 1, groups: undefined, group: 0 });
	}

	merge(state: Float64Array, other: Float64Array): void {
		for (let i = 0; i < this.width; i++) state[i]! += other[i]!;
	}

	serialize(state: Float64Array, output: ByteWriter): void {
		for (let i = 0; i < this.width; i++) output.f64(state[i]!);
	}

	deserialize(input: ByteReader): Float64Array {
		const state = this.create();
		for (let i = 0; i < this.width; i++) state[i] = input.f64();
		return state;
	}

	override clone(state: Float64Array): Float64Array {
		return state.slice();
	}

	override createGroups(): GroupedStates<Float64Array> {
		return new SlotGroups(this);
	}
}

function floatsOfColumn(type: DataType, column: Column): Float64Array {
	const { data } = column as ColumnVector;
	if (data instanceof Float64Array) return data;
	if (data.BYTES_PER_ELEMENT < 8 && !isDecimal(type) && type.id !== "ipv4") return new Float64Array(data as Float32Array);
	const read = scaledReader(type, column);
	const floats = new Float64Array(column.size);
	for (let i = 0; i < floats.length; i++) floats[i] = read(i);
	return floats;
}

class SlotGroups implements MaskedStates<Float64Array> {
	readonly #function: SlotsFunction;
	readonly #width: number;
	readonly #empty: Float64Array;
	#slots: Float64Array;
	#count = 0;

	constructor(aggregate: SlotsFunction) {
		this.#function = aggregate;
		this.#width = aggregate.width;
		this.#empty = aggregate.create();
		this.#slots = new Float64Array(this.#width);
	}

	ensure(count: number): void {
		if (count <= this.#count) return;
		this.#slots = grown(this.#slots, count * this.#width);
		if (this.#empty.some((value) => !Object.is(value, 0))) {
			for (let group = this.#count; group < count; group++) this.#slots.set(this.#empty, group * this.#width);
		}
		this.#count = count;
	}

	add(groups: Uint32Array, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		if (delta) this.#oneByOne((states) => states.add(groups, args, start, end, delta));
		else if (start < end) this.#function.addRows(this.#slots, args, { start, end, groups, group: 0 });
	}

	addToOne(group: number, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		if (delta) this.#oneByOne((states) => states.addToOne(group, args, start, end, delta));
		else if (start < end) this.#function.addRows(this.#slots, args, { start, end, groups: undefined, group });
	}

	addToOneWhere(group: number, args: readonly Column[], start: number, end: number, mask: Uint8Array, delta?: Int8Array): void {
		if (delta) this.#oneByOne((states) => states.addToOne(group, args, start, end, delta));
		else if (start < end) this.#function.addRows(this.#slots, args, { start, end, groups: undefined, group, mask });
	}

	/** These functions cannot take rows out; what is common to all functions tells so. */
	#oneByOne(take: (states: BoundStates<Float64Array>) => void): void {
		const states = new BoundStates(this.#function);
		states.ensure(this.#count);
		take(states);
	}

	results(groups: Uint32Array): Column {
		const output = this.#function.resultType.builder(groups.length);
		const width = this.#width;
		for (const group of groups) this.#function.result(this.#slots.subarray(group * width, (group + 1) * width), output);
		return output.finish();
	}

	get(group: number): Float64Array {
		return this.#slots.slice(group * this.#width, (group + 1) * this.#width);
	}

	merge(group: number, state: Float64Array): void {
		this.#function.merge(this.#slots.subarray(group * this.#width, (group + 1) * this.#width), state);
	}

	reset(group: number): void {
		this.#slots.set(this.#empty, group * this.#width);
	}
}
