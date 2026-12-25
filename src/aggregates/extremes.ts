import type { Column, ColumnBuilder, Value } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { ColumnCodec } from "../serialization/column-codec.ts";
import { type DataType, NullableType } from "../types/index.ts";
import type { AggregateFunction, GroupedStates } from "./aggregate-function.ts";
import { type Choice, type ValueStore, valueStore } from "./single-values.ts";
import {
	BoundAggregate,
	BoundStates,
	type Call,
	checkNoneRemoved,
	defineAggregate,
	grown,
	illegalType,
	type MaskedStates,
	type NullOptions,
	noParameters,
	oneArgument,
	type RowStep,
	twoArguments,
} from "./support.ts";
import { type ValueCodec, valueCodec } from "./value-codec.ts";

/** A value or nothing. Null counts as nothing. */
export interface Single {
	has: boolean;
	value: Value;
}

const nothing = (): Single => ({ has: false, value: null });

export function setSingle(single: Single, value: Value): void {
	single.has = value !== null;
	single.value = value;
}

/** Strings stand in states with their length plus one, and a zero at the end. A length of 0 means that there is none. */
const zeroEnded = {
	write({ has, value }: Single, output: ByteWriter): void {
		if (!has) {
			output.u32(0);
			return;
		}
		output.u32((value as string).length + 1);
		output.text(value as string);
		output.u8(0);
	},
	read(input: ByteReader): Single {
		const size = input.u32();
		if (size === 0) return nothing();
		const value = input.text(size);
		// Some versions of ClickHouse write strings without the zero.
		return { has: true, value: value.endsWith("\0") ? value.slice(0, -1) : value };
	},
};

interface SingleCodec {
	write(single: Single, output: ByteWriter): void;
	read(input: ByteReader): Single;
}

function singleCodec(type: DataType): SingleCodec {
	if (type.id === "string") return zeroEnded;
	const codec = valueCodec(type);
	return {
		write({ has, value }, output) {
			output.u8(has ? 1 : 0);
			if (has) codec.write(value, output);
		},
		read(input) {
			const single = nothing();
			if (input.u8() !== 0) setSingle(single, codec.read(input));
			return single;
		},
	};
}

function appendSingle({ has, value }: Single, output: ColumnBuilder): void {
	if (has) output.append(value);
	else output.appendDefault();
}

/** Whether a new value takes the place of the one before. */
type Prefers = (value: Value, single: Single) => boolean;

function prefers(choice: Choice, codec: ValueCodec): Prefers {
	switch (choice) {
		case "min":
			return (value, single) => !single.has || codec.compare(value, single.value) < 0;
		case "max":
			return (value, single) => !single.has || codec.compare(value, single.value) > 0;
		case "any":
			return (_, single) => !single.has;
		case "any_last":
			return () => true;
	}
}

/** `min`, `max`, `any` and `any_last`. */
export class SingleValueFunction extends BoundAggregate<Single> {
	readonly resultType: DataType;
	readonly choice: Choice;
	readonly #codec: SingleCodec;
	readonly #prefers: Prefers;

	constructor(choice: Choice, type: DataType) {
		super(choice, [type]);
		this.choice = choice;
		this.resultType = type;
		this.#codec = singleCodec(type);
		this.#prefers = prefers(choice, valueCodec(type));
	}

	create(): Single {
		return nothing();
	}

	bind(args: readonly Column[]): RowStep<Single> {
		const [column] = args as [Column];
		if (this.choice === "any") {
			return (state, row) => {
				if (!state.has) setSingle(state, column.get(row));
			};
		}
		const isBetter = this.#prefers;
		return (state, row) => {
			const value = column.get(row);
			if (isBetter(value, state)) setSingle(state, value);
		};
	}

	merge(state: Single, other: Single): void {
		if (other.has && this.#prefers(other.value, state)) setSingle(state, other.value);
	}

	result(state: Single, output: ColumnBuilder): void {
		appendSingle(state, output);
	}

	serialize(state: Single, output: ByteWriter): void {
		this.#codec.write(state, output);
	}

	deserialize(input: ByteReader): Single {
		return this.#codec.read(input);
	}

	override clone(state: Single): Single {
		return { ...state };
	}

	override createGroups(): GroupedStates<Single> {
		const store = valueStore(this.argumentTypes[0]!, this.choice);
		return store ? new SingleValueGroups(this, store) : new BoundStates(this);
	}
}

/** Writes the values of those groups that have some. Groups have a value in all stores or in none. */
function saveValues(types: readonly DataType[], stores: readonly ValueStore[], groups: Uint32Array, output: ByteWriter): void {
	const [first] = stores;
	const has = new Uint8Array(groups.length);
	const some = new Uint32Array(groups.length);
	let count = 0;
	for (let i = 0; i < groups.length; i++) {
		if (!first!.has(groups[i]!)) continue;
		has[i] = 1;
		some[count++] = groups[i]!;
	}
	output.append(has);
	const columns = stores.map((store) => store.results(some.subarray(0, count)));
	new ColumnCodec(types).write(output, columns, 0, count);
}

/** Reads values as rows for the groups that have some. */
function readValues(
	types: readonly DataType[],
	input: ByteReader,
	groups: Uint32Array,
	size: number,
): { readonly groups: Uint32Array; readonly columns: readonly Column[] } {
	const has = input.take(size);
	const some = new Uint32Array(size);
	let count = 0;
	for (let i = 0; i < size; i++) if (has[i] !== 0) some[count++] = groups[i]!;
	return { groups: some.subarray(0, count), columns: new ColumnCodec(types).read(input, count) };
}

class SingleValueGroups implements MaskedStates<Single> {
	readonly #function: SingleValueFunction;
	readonly #store: ValueStore;

	constructor(aggregate: SingleValueFunction, store: ValueStore) {
		this.#function = aggregate;
		this.#store = store;
	}

	ensure(count: number): void {
		this.#store.ensure(count);
	}

	add(groups: Uint32Array, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		if (delta) checkNoneRemoved(this.#function.name, delta, start, end);
		this.#store.take(groups, args[0]!, start, end);
	}

	/** As in Proton, rows to take out count like the others here. */
	addToOne(group: number, args: readonly Column[], start: number, end: number): void {
		this.#store.takeOne(group, args[0]!, start, end);
	}

	addToOneWhere(group: number, args: readonly Column[], start: number, end: number, mask: Uint8Array): void {
		this.#store.takeOne(group, args[0]!, start, end, mask);
	}

	results(groups: Uint32Array): Column {
		return this.#store.results(groups);
	}

	get(group: number): Single {
		return this.#store.has(group) ? { has: true, value: this.#store.get(group) } : nothing();
	}

	merge(group: number, state: Single): void {
		if (!state.has) return;
		const own = this.get(group);
		this.#function.merge(own, state);
		if (Object.is(own.value, state.value)) this.#store.set(group, own.value);
	}

	save(groups: Uint32Array, output: ByteWriter): void {
		saveValues(this.#function.argumentTypes, [this.#store], groups, output);
	}

	mergeSaved(input: ByteReader, groups: Uint32Array, count: number): void {
		const saved = readValues(this.#function.argumentTypes, input, groups, count);
		this.add(saved.groups, saved.columns, 0, saved.groups.length);
	}

	reset(group: number): void {
		this.#store.clear(group);
	}
}

interface Heavy extends Single {
	counter: bigint;
}

/** `any_heavy`: a value that more than half of the rows have, if there is one. */
class HeavyFunction extends BoundAggregate<Heavy> {
	readonly resultType: DataType;
	readonly #codec: SingleCodec;
	readonly #equals: ValueCodec["equals"];

	constructor(type: DataType) {
		super("any_heavy", [type]);
		this.resultType = type;
		this.#codec = singleCodec(type);
		this.#equals = valueCodec(type).equals;
	}

	create(): Heavy {
		return { ...nothing(), counter: 0n };
	}

	bind(args: readonly Column[]): RowStep<Heavy> {
		const [column] = args as [Column];
		return (state, row) => {
			const value = column.get(row);
			if (state.has && this.#equals(state.value, value)) state.counter++;
			else if (state.counter === 0n) {
				setSingle(state, value);
				state.counter = 1n;
			} else state.counter--;
		};
	}

	merge(state: Heavy, other: Heavy): void {
		if (!other.has) return;
		if (state.has && this.#equals(state.value, other.value)) state.counter = BigInt.asUintN(64, state.counter + other.counter);
		// the counter stays as it was, as in Proton
		else if (!state.has || state.counter < other.counter) setSingle(state, other.value);
		else state.counter -= other.counter;
	}

	result(state: Heavy, output: ColumnBuilder): void {
		appendSingle(state, output);
	}

	serialize(state: Heavy, output: ByteWriter): void {
		this.#codec.write(state, output);
		output.u64(state.counter);
	}

	deserialize(input: ByteReader): Heavy {
		return { ...this.#codec.read(input), counter: input.u64() };
	}

	override clone(state: Heavy): Heavy {
		return { ...state };
	}
}

interface OnlyValue extends Single {
	/** No value came yet. States do not say so, and a state that was read counts as empty. */
	isFirst: boolean;
	hasOthers: boolean;
}

/** `single_value_or_null`: the value of all rows, or null if there are different ones. */
class OnlyValueFunction extends BoundAggregate<OnlyValue> {
	readonly resultType: DataType;
	readonly #codec: SingleCodec;
	readonly #equals: ValueCodec["equals"];

	constructor(type: DataType) {
		super("single_value_or_null", [type]);
		this.resultType = type.id === "nullable" ? type : new NullableType(type);
		this.#codec = singleCodec(type);
		this.#equals = valueCodec(type).equals;
	}

	create(): OnlyValue {
		return { ...nothing(), isFirst: true, hasOthers: false };
	}

	#take(state: OnlyValue, value: Value): void {
		if (state.isFirst) {
			state.isFirst = false;
			setSingle(state, value);
		} else if (!state.has || !this.#equals(state.value, value)) state.hasOthers = true;
	}

	bind(args: readonly Column[]): RowStep<OnlyValue> {
		const [column] = args as [Column];
		return (state, row) => this.#take(state, column.get(row));
	}

	merge(state: OnlyValue, other: OnlyValue): void {
		if (other.has) this.#take(state, other.value);
	}

	result(state: OnlyValue, output: ColumnBuilder): void {
		output.append(state.hasOthers || state.isFirst || !state.has ? null : state.value);
	}

	serialize(state: OnlyValue, output: ByteWriter): void {
		this.#codec.write(state, output);
	}

	deserialize(input: ByteReader): OnlyValue {
		return { ...this.#codec.read(input), isFirst: true, hasOthers: false };
	}

	override clone(state: OnlyValue): OnlyValue {
		return { ...state };
	}
}

export interface Extreme {
	argument: Single;
	extreme: Single;
}

/** `arg_min` and `arg_max`. */
export class ArgumentFunction extends BoundAggregate<Extreme> {
	readonly resultType: DataType;
	readonly choice: "min" | "max";
	readonly #argument: SingleCodec;
	readonly #extreme: SingleCodec;
	readonly #prefers: Prefers;

	constructor(choice: "min" | "max", argument: DataType, value: DataType) {
		super(`arg_${choice}`, [argument, value]);
		if (!value.isComparable) notComparable(value, "second argument", this.name);
		this.choice = choice;
		this.resultType = argument;
		this.#argument = singleCodec(argument);
		this.#extreme = singleCodec(value);
		this.#prefers = prefers(choice, valueCodec(value));
	}

	/** Nulls of the first argument can be the result. */
	override withNulls({ argumentTypes }: NullOptions): AggregateFunction | undefined {
		const [argument, value] = argumentTypes as [DataType, DataType];
		return argument.id === "nullable" ? (new ArgumentFunction(this.choice, argument, value) as AggregateFunction) : undefined;
	}

	create(): Extreme {
		return { argument: nothing(), extreme: nothing() };
	}

	bind(args: readonly Column[]): RowStep<Extreme> {
		const [argument, values] = args as [Column, Column];
		const isBetter = this.#prefers;
		return (state, row) => {
			const value = values.get(row);
			if (!isBetter(value, state.extreme)) return;
			setSingle(state.extreme, value);
			setSingle(state.argument, argument.get(row));
		};
	}

	merge(state: Extreme, other: Extreme): void {
		if (!other.extreme.has || !this.#prefers(other.extreme.value, state.extreme)) return;
		state.extreme = { ...other.extreme };
		state.argument = { ...other.argument };
	}

	result(state: Extreme, output: ColumnBuilder): void {
		appendSingle(state.argument, output);
	}

	serialize(state: Extreme, output: ByteWriter): void {
		this.#argument.write(state.argument, output);
		this.#extreme.write(state.extreme, output);
	}

	deserialize(input: ByteReader): Extreme {
		const argument = this.#argument.read(input);
		const extreme = this.#extreme.read(input);
		if (argument.has !== extreme.has) {
			throw new DbError(
				"CORRUPTED_DATA",
				`Invalid state of the aggregate function ${this.name}: has_value (${extreme.has}) != has_result (${argument.has})`,
			);
		}
		return { argument, extreme };
	}

	override clone(state: Extreme): Extreme {
		return { argument: { ...state.argument }, extreme: { ...state.extreme } };
	}

	override createGroups(): GroupedStates<Extreme> {
		const [argument, value] = this.argumentTypes as [DataType, DataType];
		const extremes = valueStore(value, this.choice);
		const found = valueStore(argument, "any_last");
		return extremes && found ? new ArgumentGroups(this, extremes, found) : new BoundStates(this);
	}
}

class ArgumentGroups implements MaskedStates<Extreme> {
	readonly #function: ArgumentFunction;
	readonly #extremes: ValueStore;
	readonly #arguments: ValueStore;
	/** The row of the block that has set the value of a group, or -1. */
	#rows = new Int32Array(16).fill(-1);

	constructor(aggregate: ArgumentFunction, extremes: ValueStore, found: ValueStore) {
		this.#function = aggregate;
		this.#extremes = extremes;
		this.#arguments = found;
	}

	ensure(count: number): void {
		this.#extremes.ensure(count);
		this.#arguments.ensure(count);
		const before = this.#rows.length;
		if (count > before) this.#rows = grown(this.#rows, count).fill(-1, before);
	}

	add(groups: Uint32Array, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		if (delta) checkNoneRemoved(this.#function.name, delta, start, end);
		const rows = this.#rows;
		this.#extremes.take(groups, args[1]!, start, end, rows);
		const changed = new Uint32Array(end - start);
		const found = new Int32Array(end - start);
		let count = 0;
		for (let row = start; row < end; row++) {
			const group = groups[row]!;
			if (rows[group] !== row) continue;
			rows[group] = -1;
			changed[count] = group;
			found[count++] = row;
		}
		if (count === end - start) this.#arguments.take(groups, args[0]!, start, end);
		else if (count > 0) this.#arguments.take(changed, args[0]!.gather(found.subarray(0, count)), 0, count);
	}

	#one(group: number, args: readonly Column[], start: number, end: number, mask?: Uint8Array): void {
		const row = this.#extremes.takeOne(group, args[1]!, start, end, mask);
		if (row >= 0) this.#arguments.set(group, args[0]!.get(row));
	}

	addToOne(group: number, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		if (delta) checkNoneRemoved(this.#function.name, delta, start, end);
		this.#one(group, args, start, end);
	}

	addToOneWhere(group: number, args: readonly Column[], start: number, end: number, mask: Uint8Array, delta?: Int8Array): void {
		if (delta) checkNoneRemoved(this.#function.name, delta, start, end, mask);
		this.#one(group, args, start, end, mask);
	}

	results(groups: Uint32Array): Column {
		return this.#arguments.results(groups);
	}

	get(group: number): Extreme {
		const one = (store: ValueStore): Single => (store.has(group) ? { has: true, value: store.get(group) } : nothing());
		return { argument: one(this.#arguments), extreme: one(this.#extremes) };
	}

	merge(group: number, state: Extreme): void {
		if (!state.extreme.has) return;
		const own = this.get(group);
		this.#function.merge(own, state);
		if (own.extreme.has) this.#extremes.set(group, own.extreme.value);
		if (own.argument.has) this.#arguments.set(group, own.argument.value);
	}

	save(groups: Uint32Array, output: ByteWriter): void {
		saveValues(this.#function.argumentTypes, [this.#arguments, this.#extremes], groups, output);
	}

	mergeSaved(input: ByteReader, groups: Uint32Array, count: number): void {
		const saved = readValues(this.#function.argumentTypes, input, groups, count);
		this.add(saved.groups, saved.columns, 0, saved.groups.length);
	}

	reset(group: number): void {
		this.#extremes.clear(group);
		this.#arguments.clear(group);
	}
}

export function notComparable(type: DataType, argument: string, name: string): never {
	return illegalType(
		`Illegal type ${type.name} of ${argument} of aggregate function ${name} because the values of that data type are not comparable`,
	);
}

export function registerExtremes(): void {
	const unary = (call: Call): DataType => {
		noParameters(call);
		return oneArgument(call);
	};
	for (const choice of ["min", "max"] as const) {
		defineAggregate(choice, (call) => {
			const type = unary(call);
			if (!type.isComparable) notComparable(type, "argument", choice);
			return new SingleValueFunction(choice, type);
		});
		defineAggregate(
			`arg_${choice}`,
			(call) => {
				noParameters(call);
				const [argument, value] = twoArguments(call);
				return new ArgumentFunction(choice, argument, value);
			},
			{ dependsOnOrder: true },
		);
	}
	for (const name of ["any", "first_value", "earliest"])
		defineAggregate(name, (call) => new SingleValueFunction("any", unary(call)), { dependsOnOrder: true });
	for (const name of ["any_last", "last_value", "latest"])
		defineAggregate(name, (call) => new SingleValueFunction("any_last", unary(call)), { dependsOnOrder: true });
	defineAggregate("any_heavy", (call) => new HeavyFunction(unary(call)), { dependsOnOrder: true });
	defineAggregate("single_value_or_null", (call) => new OnlyValueFunction(unary(call)));
}
