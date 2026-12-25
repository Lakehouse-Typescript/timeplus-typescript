/** `group_array`, `group_array_last` and `group_array_sample`. */
import type { Column, ColumnBuilder, Value } from "../columns/index.ts";
import { ColumnArray } from "../columns/index.ts";
import { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError, fail } from "../common/errors.ts";
import { ColumnCodec } from "../serialization/column-codec.ts";
import { ArrayType, type DataType } from "../types/index.ts";
import type { GroupedStates } from "./aggregate-function.ts";
import { arenaReader, arenaWriter } from "./arena-values.ts";
import { alignedBytes, numericWidth } from "./numbers.ts";
import { Pcg32, randomSeed } from "./random.ts";
import {
	BoundAggregate,
	type Call,
	defineAggregate,
	grown,
	isIntegerParameter,
	type MaskedStates,
	oneArgument,
	type RowStep,
	wrongCount,
} from "./support.ts";
import { type ValueCodec, valueCodec } from "./value-codec.ts";

const LARGEST = 0xffffff;

type Name = "group_array" | "group_array_last" | "group_array_sample";

export interface Collected {
	values: Value[];
	/** How many rows came, also those that are not kept. */
	total: number;
	random: Pcg32 | undefined;
}

/** How the elements of a list stand in states. */
interface ElementsCodec {
	write(values: readonly Value[], output: ByteWriter): void;
	read(count: number, input: ByteReader): Value[];
	/** Without elements the state ends after their number when it is read. */
	readonly endsWhenEmpty: boolean;
}

function plainElements(codec: ValueCodec, endsWhenEmpty: boolean): ElementsCodec {
	return {
		write(values, output) {
			for (const value of values) codec.write(value, output);
		},
		read: (count, input) => Array.from({ length: count }, () => codec.read(input)),
		endsWhenEmpty,
	};
}

/** Each element is the length and the bytes of the value as it stands in tables. */
function arenaElements(type: DataType): ElementsCodec {
	const read = arenaReader(type);
	return {
		write(values, output) {
			const write = arenaWriter(type.columnOf(values as Value[]));
			const bytes = new ByteWriter();
			for (let i = 0; i < values.length; i++) {
				bytes.clear();
				write(i, bytes);
				output.varUInt(bytes.length);
				output.append(bytes.view());
			}
		},
		read(count, input) {
			const builder = type.builder(count);
			for (let i = 0; i < count; i++) read(new ByteReader(input.take(input.varUInt())), builder);
			const column = builder.finish();
			return Array.from({ length: count }, (_, i) => column.get(i));
		},
		endsWhenEmpty: true,
	};
}

/** Whether Proton keeps values of this type as they are, and not each as a string of bytes. */
export function isNumberLike(type: DataType): boolean {
	return numericWidth(type) > 0 || type.id === "date" || type.id === "datetime";
}

function elementsCodec(type: DataType): ElementsCodec {
	if (isNumberLike(type)) return plainElements(valueCodec(type), false);
	return type.id === "string" ? plainElements(valueCodec(type), true) : arenaElements(type);
}

class GroupArrayFunction extends BoundAggregate<Collected> {
	readonly resultType: ArrayType;
	readonly #limit: number;
	readonly #isLast: boolean;
	readonly #isSample: boolean;
	readonly #seed: bigint | undefined;
	#codec: ElementsCodec | undefined;

	constructor(name: Name, type: DataType, parameters: readonly Value[], limit: number, seed?: bigint) {
		super(name, [type], parameters);
		this.resultType = new ArrayType(type);
		this.#limit = limit;
		this.#isLast = name === "group_array_last";
		this.#isSample = name === "group_array_sample";
		this.#seed = seed;
	}

	get #elements(): ElementsCodec {
		this.#codec ??= elementsCodec(this.argumentTypes[0]!);
		return this.#codec;
	}

	create(): Collected {
		return { values: [], total: 0, random: this.#isSample ? new Pcg32(this.#seed ?? randomSeed()) : undefined };
	}

	#add(state: Collected, value: Value): void {
		const { values, random } = state;
		state.total++;
		if (values.length < this.#limit) {
			values.push(value);
			return;
		}
		if (this.#isLast) values[(state.total - 1) % this.#limit] = value;
		else if (random) {
			const place = random.below(state.total);
			if (place < this.#limit) values[place] = value;
		}
	}

	bind(args: readonly Column[]): RowStep<Collected> {
		const [column] = args as [Column];
		return (state, row) => this.#add(state, column.get(row));
	}

	merge(state: Collected, other: Collected): void {
		if (other.values.length === 0) return;
		if (this.#isLast) this.#mergeLast(state, other);
		else if (state.random) this.#mergeSample(state, other, state.random);
		else {
			const count = Math.min(other.values.length, this.#limit - state.values.length);
			for (let i = 0; i < count; i++) state.values.push(other.values[i]!);
		}
	}

	#mergeLast(state: Collected, other: Collected): void {
		for (const value of other.values) {
			state.values[state.total % this.#limit] = value;
			state.total++;
		}
		state.total += other.total - other.values.length;
	}

	#mergeSample(state: Collected, other: Collected, random: Pcg32): void {
		if (other.total <= this.#limit) {
			for (const value of other.values) this.#add(state, value);
			return;
		}
		if (state.total <= this.#limit) {
			const before = state.values;
			state.values = other.values.slice();
			state.total = other.total;
			for (const value of before) this.#add(state, value);
			return;
		}
		const { values } = state;
		for (let i = 1; i < values.length; i++) {
			const j = random.below(i + 1);
			const value = values[i]!;
			values[i] = values[j]!;
			values[j] = value;
		}
		state.total += other.total;
		for (let i = 0; i < this.#limit; i++) {
			if (random.below(state.total) < other.total) values[i] = other.values[i]!;
		}
	}

	result(state: Collected, output: ColumnBuilder): void {
		output.append(state.values);
	}

	serialize(state: Collected, output: ByteWriter): void {
		output.varUInt(state.values.length);
		this.#elements.write(state.values, output);
		if (this.#isLast || this.#isSample) output.u64(BigInt(state.total));
		state.random?.write(output);
	}

	deserialize(input: ByteReader): Collected {
		const state = this.create();
		const count = input.varUInt();
		if (count === 0 && this.#elements.endsWhenEmpty) return state;
		if (count > LARGEST) throw new DbError("TOO_LARGE_ARRAY_SIZE", "Too large array size");
		if (count > this.#limit) throw new DbError("TOO_LARGE_ARRAY_SIZE", `Too large array size, it should not exceed ${this.#limit}`);
		state.values = this.#elements.read(count, input);
		if (this.#isLast || this.#isSample) state.total = Number(input.u64());
		state.random?.read(input);
		return state;
	}

	override clone({ values, total, random }: Collected): Collected {
		return { values: values.slice(), total, random: random?.clone() };
	}

	override createGroups(): GroupedStates<Collected> {
		if (this.name === "group_array" && this.#limit === Number.POSITIVE_INFINITY) return new ArrayGroups(this.argumentTypes[0]!);
		return super.createGroups();
	}
}

/** Takes the values of all groups as they come, and only puts them in the order of the groups when someone asks for them. */
class ArrayGroups implements MaskedStates<Collected> {
	readonly #type: DataType;
	/** The values of all groups, in the order of {@link #owners}. */
	#values: Column;
	#fresh: ColumnBuilder;
	#owners = new Uint32Array(16);
	#size = 0;
	#count = 0;
	/** For each group, the place from which on its values count. */
	#starts = new Float64Array(16);
	#dropped = 0;
	/** Places of the values group after group, and where each group starts there. */
	#order: { places: Uint32Array; offsets: Uint32Array } | undefined;

	constructor(type: DataType) {
		this.#type = type;
		this.#values = type.createColumn();
		this.#fresh = type.builder();
	}

	ensure(count: number): void {
		this.#starts = grown(this.#starts, count);
		this.#count = Math.max(this.#count, count);
	}

	#reserve(count: number): Uint32Array {
		this.#order = undefined;
		this.#owners = grown(this.#owners, this.#size + count);
		return this.#owners;
	}

	add(groups: Uint32Array, args: readonly Column[], start: number, end: number): void {
		if (start >= end) return;
		const owners = this.#reserve(end - start);
		if (start === 0 && end === groups.length) owners.set(groups, this.#size);
		else owners.set(groups.subarray(start, end), this.#size);
		this.#fresh.appendRange(args[0]!, start, end);
		this.#size += end - start;
	}

	addToOne(group: number, args: readonly Column[], start: number, end: number): void {
		if (start >= end) return;
		this.#reserve(end - start).fill(group, this.#size, this.#size + end - start);
		this.#fresh.appendRange(args[0]!, start, end);
		this.#size += end - start;
	}

	addToOneWhere(group: number, args: readonly Column[], start: number, end: number, mask: Uint8Array): void {
		const count = end - start;
		const owners = this.#reserve(count);
		const column = args[0]!;
		let size = this.#size;
		let row = 0;
		while (row < count) {
			while (row < count && mask[row] === 0) row++;
			const from = row;
			while (row < count && mask[row] !== 0) row++;
			if (row > from) this.#fresh.appendRange(column, start + from, start + row);
			owners.fill(group, size, size + row - from);
			size += row - from;
		}
		this.#size = size;
	}

	/** All values in one column. */
	#all(): Column {
		if (this.#fresh.size > 0) {
			if (this.#values.size === 0) {
				this.#values = this.#fresh.finish();
				this.#fresh = this.#type.builder();
			} else {
				const all = this.#type.builder(this.#size);
				all.appendRange(this.#values, 0, this.#values.size);
				const fresh = this.#fresh.finish();
				all.appendRange(fresh, 0, fresh.size);
				this.#values = all.finish();
				this.#fresh = this.#type.builder();
			}
		}
		return this.#values;
	}

	#sorted(): { places: Uint32Array; offsets: Uint32Array } {
		if (this.#order) return this.#order;
		if (this.#dropped > this.#count) this.#compact();
		const owners = this.#owners;
		const starts = this.#starts;
		const hasDropped = this.#dropped > 0;
		const offsets = new Uint32Array(this.#count + 1);
		for (let i = 0; i < this.#size; i++) {
			const group = owners[i]!;
			if (!hasDropped || i >= starts[group]!) offsets[group + 1]!++;
		}
		for (let i = 0; i < this.#count; i++) offsets[i + 1]! += offsets[i]!;
		const next = offsets.slice();
		const places = new Uint32Array(offsets[this.#count]!);
		for (let i = 0; i < this.#size; i++) {
			const group = owners[i]!;
			if (!hasDropped || i >= starts[group]!) places[next[group]!++] = i;
		}
		this.#order = { places, offsets };
		return this.#order;
	}

	save(groups: Uint32Array, output: ByteWriter): void {
		const { places, offsets } = this.#sorted();
		const sizes = new Uint32Array(groups.length);
		let count = 0;
		for (let i = 0; i < groups.length; i++) count += sizes[i] = offsets[groups[i]! + 1]! - offsets[groups[i]!]!;
		const rows = new Uint32Array(count);
		let at = 0;
		for (const group of groups) {
			for (let i = offsets[group]!; i < offsets[group + 1]!; i++) rows[at++] = places[i]!;
		}
		output.raw(sizes);
		new ColumnCodec([this.#type]).write(output, [this.#all().gather(rows)], 0, count);
	}

	mergeSaved(input: ByteReader, groups: Uint32Array, count: number): void {
		const sizes = new Uint32Array(alignedBytes(input, 4 * count));
		const rows = sizes.reduce((sum, size) => sum + size, 0);
		const owners = new Uint32Array(rows);
		let at = 0;
		for (let i = 0; i < count; i++) owners.fill(groups[i]!, at, (at += sizes[i]!));
		this.add(owners, new ColumnCodec([this.#type]).read(input, rows), 0, rows);
	}

	/** Forgets the values of groups that were reset. */
	#compact(): void {
		const all = this.#all();
		const mask = new Uint8Array(this.#size);
		const owners = this.#owners;
		let kept = 0;
		for (let i = 0; i < this.#size; i++) {
			const group = owners[i]!;
			if (i < this.#starts[group]!) continue;
			mask[i] = 1;
			owners[kept++] = group;
		}
		this.#values = all.filter(mask, kept);
		this.#size = kept;
		this.#starts.fill(0);
		this.#dropped = 0;
	}

	results(groups: Uint32Array): Column {
		const { places, offsets } = this.#sorted();
		const all = this.#all();
		const lengths = new Uint32Array(groups.length + 1);
		let isWhole = groups.length === this.#count;
		for (let i = 0; i < groups.length; i++) {
			const group = groups[i]!;
			if (group !== i) isWhole = false;
			lengths[i + 1] = lengths[i]! + offsets[group + 1]! - offsets[group]!;
		}
		if (isWhole) return new ColumnArray(lengths, this.#count === 1 && places.length === all.size ? all : all.gather(places));
		const chosen = new Uint32Array(lengths[groups.length]!);
		for (let i = 0; i < groups.length; i++) chosen.set(places.subarray(offsets[groups[i]!]!, offsets[groups[i]! + 1]!), lengths[i]!);
		return new ColumnArray(lengths, all.gather(chosen));
	}

	get(group: number): Collected {
		const { places, offsets } = this.#sorted();
		const all = this.#all();
		const values: Value[] = [];
		for (let i = offsets[group]!; i < offsets[group + 1]!; i++) values.push(all.get(places[i]!));
		return { values, total: values.length, random: undefined };
	}

	merge(group: number, { values }: Collected): void {
		if (values.length === 0) return;
		this.#reserve(values.length).fill(group, this.#size, this.#size + values.length);
		for (const value of values) this.#fresh.append(value);
		this.#size += values.length;
	}

	reset(group: number): void {
		this.#starts[group] = this.#size;
		this.#dropped++;
		this.#order = undefined;
	}
}

/** A parameter that limits the number of elements. */
export function limitParameter({ name, parameters }: Call, index = 0, kind = "number"): number {
	const value = parameters[index]!;
	if (!isIntegerParameter(value) || value <= 0)
		fail("BAD_ARGUMENTS", `Parameter for aggregate function ${name} should be positive ${kind}`);
	return Number(value);
}

/** The limit for functions where it can be left out. */
export function optionalLimit(call: Call, kind = "number"): number {
	const { name, parameters } = call;
	if (parameters.length > 1) wrongCount(`Incorrect number of parameters for aggregate function ${name}, should be 0 or 1`);
	return parameters.length === 0 ? Number.POSITIVE_INFINITY : limitParameter(call, 0, kind);
}

export function registerGroupArrays(): void {
	for (const name of ["group_array", "group_array_last"] as const) {
		defineAggregate(name, (call) => new GroupArrayFunction(name, oneArgument(call), call.parameters, optionalLimit(call)), {
			dependsOnOrder: true,
		});
	}
	defineAggregate(
		"group_array_sample",
		(call) => {
			const { name, parameters } = call;
			const type = oneArgument(call);
			if (parameters.length !== 1 && parameters.length !== 2)
				wrongCount(`Incorrect number of parameters for aggregate function ${name}, should be 1 or 2`);
			const limit = limitParameter(call);
			if (parameters.length === 2) limitParameter(call, 1);
			const seed = parameters.length === 2 ? BigInt(parameters[1] as number | bigint) : undefined;
			return new GroupArrayFunction("group_array_sample", type, parameters, limit, seed);
		},
		{ dependsOnOrder: true },
	);
}
