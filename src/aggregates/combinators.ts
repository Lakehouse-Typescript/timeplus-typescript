import {
	type AggregateStateValue,
	type ArrayBuilder,
	type Column,
	type ColumnAggregateState,
	type ColumnArray,
	type ColumnBuilder,
	type ColumnMap,
	ColumnNullable,
	type ColumnVector,
	type MapBuilder,
	type NullableBuilder,
	type TupleBuilder,
	type Value,
} from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError, fail } from "../common/errors.ts";
import { ArrayType, type DataType, MapType, NullableType, types } from "../types/index.ts";
import {
	type AggregateFunction,
	type AggregateFunctionType,
	createGroups,
	type GroupedStates,
	restoreState,
	wrapState,
} from "./aggregate-function.ts";
import { LibcxxMap } from "./hash-map-order.ts";
import { stateKeyOf, stateTypeOf } from "./state-types.ts";
import { BoundAggregate, BoundStates, bindAdd, bindNegate, grown, type MaskedStates, nestedGroups, type RowStep } from "./support.ts";
import { type ValueCodec, valueCodec } from "./value-codec.ts";

/** A function that keeps the states of another one and only takes its rows in differently. */
abstract class SameStateFunction<S> extends BoundAggregate<S> {
	readonly nested: AggregateFunction<S>;

	constructor(nested: AggregateFunction<S>, name: string, argumentTypes: readonly DataType[], parameters: readonly Value[]) {
		super(name, argumentTypes, parameters);
		this.nested = nested;
	}

	override get stateKey(): string {
		return stateKeyOf(this.nested as AggregateFunction);
	}

	create(): S {
		return this.nested.create();
	}

	merge(state: S, other: S): void {
		this.nested.merge(state, other);
	}

	serialize(state: S, output: ByteWriter): void {
		this.nested.serialize(state, output);
	}

	deserialize(input: ByteReader): S {
		return this.nested.deserialize(input);
	}

	override clone(state: S): S {
		return this.nested.clone(state);
	}
}

/** The elements of arrays in one row, for each argument. */
function arraysOf(
	args: readonly Column[],
	name: string,
	message = `the arrays passed to ${name} aggregate function have different sizes`,
): { data: Column[]; range: (row: number) => [start: number, end: number] } {
	const [first, ...others] = args as unknown as readonly ColumnArray[];
	const base = first!.offsets;
	const aligned: Column[] = [first!.data];
	for (const other of others) {
		if (other.offsets === base) {
			aligned.push(other.data);
			continue;
		}
		// arrays of the same sizes may still start at different places
		const { offsets } = other;
		let same = true;
		for (let i = 0; i < base.length && same; i++) same = offsets[i] === base[i];
		if (same) {
			aligned.push(other.data);
			continue;
		}
		const rows = new Int32Array(base[base.length - 1]!).fill(-1);
		for (let row = 0; row + 1 < base.length; row++) {
			const size = Math.min(base[row + 1]! - base[row]!, offsets[row + 1]! - offsets[row]!);
			for (let i = 0; i < size; i++) rows[base[row]! + i] = offsets[row]! + i;
		}
		aligned.push(other.data.gather(rows));
	}
	const range = (row: number): [number, number] => {
		const size = base[row + 1]! - base[row]!;
		for (const { offsets } of others) {
			if (offsets[row + 1]! - offsets[row]! !== size) throw new DbError("SIZES_OF_ARRAYS_DOESNT_MATCH", message);
		}
		return [base[row]!, base[row + 1]!];
	};
	return { data: aligned, range };
}

/** `_array`: takes the elements of arrays as rows. */
export class ArrayFunction<S> extends SameStateFunction<S> {
	readonly resultType: DataType;

	constructor(nested: AggregateFunction<S>, argumentTypes: readonly DataType[], parameters: readonly Value[]) {
		super(nested, `${nested.name}_array`, argumentTypes, parameters);
		this.resultType = nested.resultType;
		if (!nested.negate) delete this.negate;
	}

	#each(args: readonly Column[], bindStep: typeof bindAdd): RowStep<S> {
		const { data, range } = arraysOf(args, this.name);
		const step = bindStep(this.nested, data);
		return (state, row) => {
			const [start, end] = range(row);
			for (let i = start; i < end; i++) step(state, i);
		};
	}

	bind(args: readonly Column[]): RowStep<S> {
		return this.#each(args, bindAdd);
	}

	override bindNegate(args: readonly Column[]): RowStep<S> {
		return this.#each(args, bindNegate);
	}

	result(state: S, output: ColumnBuilder): void {
		this.nested.result(state, output);
	}

	override createGroups(): GroupedStates<S> {
		return new ArrayGroups(this);
	}

	override createNestedGroups(): GroupedStates<S> {
		return new BoundStates(this);
	}
}

/** Takes the elements of a whole block of arrays as one block of rows. */
class ArrayGroups<S> implements GroupedStates<S> {
	readonly #name: string;
	readonly #nested: GroupedStates<S>;

	constructor(aggregate: ArrayFunction<S>) {
		this.#name = aggregate.name;
		this.#nested = aggregate.nested.isUserDefined ? createGroups(aggregate.nested) : nestedGroups(aggregate.nested);
	}

	ensure(count: number): void {
		this.#nested.ensure(count);
	}

	/** Elements of rows `[start, end)`. The first array says where they are. */
	#elements(args: readonly Column[], start: number, end: number) {
		const { data, range } = arraysOf(args, this.#name, "Lengths of all arrays passed to aggregate function must be equal.");
		for (let row = start; args.length > 1 && row < end; row++) range(row);
		return { data, offsets: (args[0] as ColumnArray).offsets };
	}

	add(groups: Uint32Array, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		const { data, offsets } = this.#elements(args, start, end);
		const expanded = new Uint32Array(offsets[end]!);
		for (let row = start; row < end; row++) expanded.fill(groups[row]!, offsets[row]!, offsets[row + 1]!);
		this.#nested.add(expanded, data, offsets[start]!, offsets[end]!, expandDelta(delta, offsets, start, end));
	}

	addToOne(group: number, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		const { data, offsets } = this.#elements(args, start, end);
		this.#nested.addToOne(group, data, offsets[start]!, offsets[end]!, expandDelta(delta, offsets, start, end));
	}

	results(groups: Uint32Array): Column {
		return this.#nested.results(groups);
	}

	get(group: number): S {
		return this.#nested.get(group);
	}

	merge(group: number, state: S): void {
		this.#nested.merge(group, state);
	}
	restore(group: number, state: S): void {
		restoreState(this.#nested, group, state);
	}

	reset(group: number): void {
		this.#nested.reset(group);
	}
}

function expandDelta(delta: Int8Array | undefined, offsets: ArrayLike<number>, start: number, end: number): Int8Array | undefined {
	if (!delta) return undefined;
	const expanded = new Int8Array(offsets[end]!);
	for (let row = start; row < end; row++) expanded.fill(delta[row]!, offsets[row]!, offsets[row + 1]!);
	return expanded;
}

/** `_state`: gives the state itself as the result. */
export class StateFunction<S> extends SameStateFunction<S> {
	readonly resultType: DataType;
	override readonly stateType: DataType;

	constructor(nested: AggregateFunction<S>, argumentTypes: readonly DataType[], parameters: readonly Value[]) {
		super(nested, `${nested.name}_state`, argumentTypes, parameters);
		this.resultType = stateTypeOf(nested as AggregateFunction);
		this.stateType = this.resultType;
		if (!nested.negate) delete this.negate;
	}

	bind(args: readonly Column[]): RowStep<S> {
		return bindAdd(this.nested, args);
	}

	override bindNegate(args: readonly Column[]): RowStep<S> {
		return bindNegate(this.nested, args);
	}

	result(state: S, output: ColumnBuilder): void {
		output.append(wrapState(this.nested.giveAway?.(state) ?? this.nested.clone(state)));
	}

	override createGroups(): GroupedStates<S> {
		return new StateGroups(this);
	}
}

class StateGroups<S> implements MaskedStates<S> {
	readonly #function: StateFunction<S>;
	readonly #nested: MaskedStates<S>;

	constructor(aggregate: StateFunction<S>) {
		this.#function = aggregate;
		this.#nested = createGroups(aggregate.nested);
		if (this.#nested.addToOneWhere) this.addToOneWhere = this.#nested.addToOneWhere.bind(this.#nested);
	}

	addToOneWhere?: NonNullable<MaskedStates<S>["addToOneWhere"]>;

	ensure(count: number): void {
		this.#nested.ensure(count);
	}
	add(groups: Uint32Array, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		this.#nested.add(groups, args, start, end, delta);
	}
	addToOne(group: number, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		this.#nested.addToOne(group, args, start, end, delta);
	}
	results(groups: Uint32Array): Column {
		const output = this.#function.resultType.builder(groups.length);
		for (let i = 0; i < groups.length; i++) this.#function.result(this.#nested.get(groups[i]!), output);
		return output.finish();
	}
	get(group: number): S {
		return this.#nested.get(group);
	}
	merge(group: number, state: S): void {
		this.#nested.merge(group, state);
	}
	restore(group: number, state: S): void {
		restoreState(this.#nested, group, state);
	}
	reset(group: number): void {
		this.#nested.reset(group);
	}
}

/** `_simple_state`: only the type of the result tells it from the function itself. */
export class SimpleStateFunction<S> extends SameStateFunction<S> {
	readonly resultType: DataType;

	constructor(nested: AggregateFunction<S>, argumentTypes: readonly DataType[], parameters: readonly Value[], resultType: DataType) {
		super(nested, `${nested.name}_simple_state`, argumentTypes, parameters);
		this.resultType = resultType;
		if (!nested.negate) delete this.negate;
	}

	bind(args: readonly Column[]): RowStep<S> {
		return bindAdd(this.nested, args);
	}

	override bindNegate(args: readonly Column[]): RowStep<S> {
		return bindNegate(this.nested, args);
	}

	result(state: S, output: ColumnBuilder): void {
		this.nested.result(state, output);
	}
}

/** `_merge`: takes states as rows. */
export class MergeFunction<S> extends SameStateFunction<S> {
	readonly resultType: DataType;
	override readonly stateType: DataType;

	constructor(nested: AggregateFunction<S>, argumentType: AggregateFunctionType, parameters: readonly Value[]) {
		super(nested, `${nested.name}_merge`, [argumentType], parameters);
		this.resultType = nested.resultType;
		this.stateType = stateTypeOf(nested as AggregateFunction);
	}

	bind(args: readonly Column[]): RowStep<S> {
		const { states } = args[0] as ColumnAggregateState;
		return (state, row) => this.nested.merge(state, (states[row] as AggregateStateValue).state as S);
	}

	result(state: S, output: ColumnBuilder): void {
		this.nested.result(state, output);
	}

	giveAway(state: S): S {
		return this.nested.giveAway?.(state) ?? this.nested.clone(state);
	}

	override createGroups(): GroupedStates<S> {
		return new MergeGroups(this.nested);
	}
}

class MergeGroups<S> implements GroupedStates<S> {
	readonly #nested: GroupedStates<S>;

	constructor(nested: AggregateFunction<S>) {
		this.#nested = nestedGroups(nested);
	}

	ensure(count: number): void {
		this.#nested.ensure(count);
	}
	add(groups: Uint32Array, args: readonly Column[], start: number, end: number): void {
		const { states } = args[0] as ColumnAggregateState;
		for (let row = start; row < end; row++) this.#nested.merge(groups[row]!, states[row]!.state as S);
	}
	addToOne(group: number, args: readonly Column[], start: number, end: number): void {
		const { states } = args[0] as ColumnAggregateState;
		for (let row = start; row < end; row++) this.#nested.merge(group, states[row]!.state as S);
	}
	results(groups: Uint32Array): Column {
		return this.#nested.results(groups);
	}
	get(group: number): S {
		return this.#nested.get(group);
	}
	merge(group: number, state: S): void {
		this.#nested.merge(group, state);
	}
	restore(group: number, state: S): void {
		restoreState(this.#nested, group, state);
	}
	reset(group: number): void {
		this.#nested.reset(group);
	}
}

/** `_for_each`: one state for each position in the arrays. */
export class ForEachFunction<S> extends BoundAggregate<S[]> {
	readonly resultType: ArrayType;
	readonly nested: AggregateFunction<S>;

	constructor(nested: AggregateFunction<S>, argumentTypes: readonly DataType[], parameters: readonly Value[]) {
		super(`${nested.name}_for_each`, argumentTypes, parameters);
		this.nested = nested;
		this.resultType = new ArrayType(nested.resultType);
	}

	create(): S[] {
		return [];
	}

	#grow(state: S[], size: number): void {
		while (state.length < size) state.push(this.nested.create());
	}

	bind(args: readonly Column[]): RowStep<S[]> {
		const { data, range } = arraysOf(args, this.name);
		const step = bindAdd(this.nested, data);
		return (state, row) => {
			const [start, end] = range(row);
			this.#grow(state, end - start);
			for (let i = start; i < end; i++) step(state[i - start]!, i);
		};
	}

	merge(state: S[], other: S[]): void {
		this.#grow(state, other.length);
		for (let i = 0; i < other.length; i++) this.nested.merge(state[i]!, other[i]!);
	}

	result(state: S[], output: ColumnBuilder): void {
		const array = output as ArrayBuilder;
		for (const one of state) this.nested.result(one, array.data);
		array.commit();
	}

	serialize(state: S[], output: ByteWriter): void {
		output.u64(BigInt(state.length));
		for (const one of state) this.nested.serialize(one, output);
	}

	deserialize(input: ByteReader): S[] {
		const size = Number(input.u64());
		const state: S[] = [];
		for (let i = 0; i < size; i++) state.push(this.nested.deserialize(input));
		return state;
	}

	override clone(state: S[]): S[] {
		return state.map((one) => this.nested.clone(one));
	}
}

export type MapState<S> = LibcxxMap<S>;

function wideHash(bits: number): (key: string | number | bigint) => bigint {
	return (key) => {
		let hash = 0n;
		for (let rest = BigInt.asUintN(bits, key as bigint), i = 0; i < bits; i += 64, rest >>= 64n) hash ^= rest & 0xffffffffffffffffn;
		return hash;
	};
}

const mapKeyIds = /^(bool|enum8|enum16|u?int(8|16|32|64|128|256)|date|datetime|uuid|string|fixed_string)$/;

/** `_map`: one state for each key of the maps. */
export class MapFunction<S> extends BoundAggregate<MapState<S>> {
	readonly resultType: MapType;
	readonly nested: AggregateFunction<S>;
	readonly #keys: ValueCodec;
	readonly #hash: ((key: string | number | bigint) => bigint) | undefined;

	constructor(nested: AggregateFunction<S>, argumentType: MapType) {
		super(`${nested.name}_map`, [argumentType], nested.parameters);
		this.nested = nested;
		const { key } = argumentType;
		if (!mapKeyIds.test(key.id)) fail("ILLEGAL_TYPE_OF_ARGUMENT", `map key type ${key.name} is not is not supported by combinator _map`);
		this.resultType = new MapType(key, nested.resultType);
		this.#keys = key.id === "fixed_string" ? valueCodec(types.string) : valueCodec(key);
		const wide = /^u?int(128|256)$/.exec(key.id);
		if (wide || key.id === "uuid") this.#hash = wideHash(wide ? Number(wide[1]) : 128);
	}

	create(): MapState<S> {
		return this.#hash ? new LibcxxMap(this.#hash) : new LibcxxMap();
	}

	#stateOf(state: MapState<S>, key: string | number | bigint): S {
		let nested = state.get(key);
		if (nested === undefined) state.add(key, (nested = this.nested.create()));
		return nested;
	}

	bind(args: readonly Column[]): RowStep<MapState<S>> {
		const map = args[0] as ColumnMap;
		const { offsets, keys } = map;
		const step = bindAdd(this.nested, [map.values]);
		return (state, row) => {
			for (let i = offsets[row]!; i < offsets[row + 1]!; i++) step(this.#stateOf(state, keys.get(i) as string), i);
		};
	}

	merge(state: MapState<S>, other: MapState<S>): void {
		for (const [key, nested] of other.entries()) this.nested.merge(this.#stateOf(state, key), nested);
	}

	result(state: MapState<S>, output: ColumnBuilder): void {
		const { nested: pairs } = output as MapBuilder;
		const tuple = pairs.data as TupleBuilder;
		const [keys, values] = tuple.elements;
		const entries = [...state.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
		for (const [key, nested] of entries) {
			keys!.append(key);
			this.nested.result(nested, values!);
			tuple.commit();
		}
		pairs.commit();
	}

	serialize(state: MapState<S>, output: ByteWriter): void {
		output.varUInt(state.size);
		for (const [key, nested] of state.entries()) {
			this.#keys.write(key, output);
			this.nested.serialize(nested, output);
		}
	}

	deserialize(input: ByteReader): MapState<S> {
		const state = this.create();
		const size = input.varUInt();
		for (let i = 0; i < size; i++) {
			const key = this.#keys.read(input) as string;
			state.add(key, this.nested.deserialize(input));
		}
		return state;
	}

	override clone(state: MapState<S>): MapState<S> {
		return state.clone((nested) => this.nested.clone(nested));
	}
}

interface FilledState<S> {
	nested: S;
	filled: number;
}

/** `_or_null` and `_or_default`: null or the default value if there were no rows. */
export class OrFillFunction<S> extends BoundAggregate<FilledState<S>> {
	readonly resultType: DataType;
	readonly nested: AggregateFunction<S>;
	readonly nullForEmpty: boolean;
	readonly #innerNullable: boolean;

	constructor(nested: AggregateFunction<S>, argumentTypes: readonly DataType[], parameters: readonly Value[], useNull: boolean) {
		super(`${nested.name}${useNull ? "_or_null" : "_or_default"}`, argumentTypes, parameters);
		this.nested = nested;
		this.nullForEmpty = useNull;
		this.#innerNullable = nested.resultType.id === "nullable";
		this.resultType = useNull && !this.#innerNullable ? new NullableType(nested.resultType) : nested.resultType;
		if (!nested.negate) delete this.negate;
	}

	create(): FilledState<S> {
		return { nested: this.nested.create(), filled: 0 };
	}

	bind(args: readonly Column[]): RowStep<FilledState<S>> {
		const step = bindAdd(this.nested, args);
		return (state, row) => {
			step(state.nested, row);
			state.filled = 1;
		};
	}

	override bindNegate(args: readonly Column[]): RowStep<FilledState<S>> {
		const step = bindNegate(this.nested, args);
		return (state, row) => {
			step(state.nested, row);
			state.filled = 1;
		};
	}

	merge(state: FilledState<S>, other: FilledState<S>): void {
		this.nested.merge(state.nested, other.nested);
		state.filled |= other.filled;
	}

	result(state: FilledState<S>, output: ColumnBuilder): void {
		if (state.filled === 0) {
			output.appendDefault();
			return;
		}
		if (!this.nullForEmpty || this.#innerNullable) {
			this.nested.result(state.nested, output);
			return;
		}
		const nullable = output as NullableBuilder;
		this.nested.result(state.nested, nullable.nested);
		nullable.commit(false);
	}

	serialize(state: FilledState<S>, output: ByteWriter): void {
		this.nested.serialize(state.nested, output);
		output.u8(state.filled);
	}

	deserialize(input: ByteReader): FilledState<S> {
		return { nested: this.nested.deserialize(input), filled: input.u8() };
	}

	override clone(state: FilledState<S>): FilledState<S> {
		return { nested: this.nested.clone(state.nested), filled: state.filled };
	}

	override createGroups(): GroupedStates<FilledState<S>> {
		return new OrFillGroups(this);
	}

	/** Puts nulls or default values where nothing was taken in. */
	fill(column: Column, filled: Uint8Array, missing: number): Column {
		if (this.nullForEmpty && !this.#innerNullable)
			return new ColumnNullable(
				column,
				filled.map((flag) => flag ^ 1),
			);
		if (missing === 0) return column;
		const output = this.resultType.builder(filled.length);
		for (let i = 0; i < filled.length; i++) {
			if (filled[i] !== 0) output.appendFrom(column, i);
			else output.appendDefault();
		}
		return output.finish();
	}
}

class OrFillGroups<S> implements MaskedStates<FilledState<S>> {
	readonly #function: OrFillFunction<S>;
	readonly #nested: MaskedStates<S>;
	#filled = new Uint8Array(0);

	constructor(aggregate: OrFillFunction<S>) {
		this.#function = aggregate;
		this.#nested = nestedGroups(aggregate.nested);
		if (this.#nested.addToOneWhere) {
			this.addToOneWhere = (group, args, start, end, mask, delta) => {
				this.#nested.addToOneWhere!(group, args, start, end, mask, delta);
				if (mask.some((byte) => byte !== 0)) this.#filled[group] = 1;
			};
		}
	}

	addToOneWhere?: NonNullable<MaskedStates<S>["addToOneWhere"]>;

	ensure(count: number): void {
		this.#nested.ensure(count);
		this.#filled = grown(this.#filled, count);
	}
	add(groups: Uint32Array, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		this.#nested.add(groups, args, start, end, delta);
		for (let row = start; row < end; row++) this.#filled[groups[row]!] = 1;
	}
	addToOne(group: number, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		if (start >= end) return;
		this.#nested.addToOne(group, args, start, end, delta);
		this.#filled[group] = 1;
	}
	results(groups: Uint32Array): Column {
		const filled = new Uint8Array(groups.length);
		let missing = 0;
		for (let i = 0; i < groups.length; i++) {
			filled[i] = this.#filled[groups[i]!]!;
			if (filled[i] === 0) missing++;
		}
		return this.#function.fill(this.#nested.results(groups), filled, missing);
	}
	get(group: number): FilledState<S> {
		return { nested: this.#nested.get(group), filled: this.#filled[group]! };
	}
	merge(group: number, state: FilledState<S>): void {
		this.#nested.merge(group, state.nested);
		this.#filled[group]! |= state.filled;
	}
	restore(group: number, state: FilledState<S>): void {
		restoreState(this.#nested, group, state.nested);
		this.#filled[group] = state.filled;
	}
	reset(group: number): void {
		this.#nested.reset(group);
		this.#filled[group] = 0;
	}
}

const RESAMPLE_LIMIT = 1048576n;

/** `_resample`: splits the range of the last argument into parts of the same size, each with a state of its own. */
export class ResampleFunction<S> extends BoundAggregate<S[]> {
	readonly resultType: ArrayType;
	readonly nested: AggregateFunction<S>;
	readonly #begin: bigint;
	readonly #end: bigint;
	readonly #step: bigint;
	readonly #total: number;

	constructor(
		nested: AggregateFunction<S>,
		argumentTypes: readonly DataType[],
		parameters: readonly Value[],
		range: readonly bigint[],
		signed: boolean,
	) {
		super(`${nested.name}Resample`, argumentTypes, parameters);
		this.nested = nested;
		this.resultType = new ArrayType(nested.resultType);
		const [begin, end, step] = range as [bigint, bigint, bigint];
		if (step === 0n) fail("ARGUMENT_OUT_OF_BOUND", `The step given in function ${this.name} should not be zero`);
		let total = 0n;
		if (end >= begin) {
			const sum = end - begin + step;
			if ((signed && end - begin >= 1n << 63n) || sum >= 1n << 64n)
				fail("ARGUMENT_OUT_OF_BOUND", `Overflow in internal computations in function ${this.name}. Too large arguments`);
			total = (sum - 1n) / step;
		}
		if (total > RESAMPLE_LIMIT) fail("ARGUMENT_OUT_OF_BOUND", `The range given in function ${this.name} contains too many elements`);
		this.#begin = begin;
		this.#end = end;
		this.#step = step;
		this.#total = Number(total);
	}

	create(): S[] {
		return Array.from({ length: this.#total }, () => this.nested.create());
	}

	bind(args: readonly Column[]): RowStep<S[]> {
		const step = bindAdd(this.nested, args.slice(0, -1));
		const keys = args[args.length - 1] as ColumnVector;
		const { data } = keys;
		const last = this.#begin + BigInt(this.#total) * this.#step;
		if (keys.kind !== "u64" && keys.kind !== "i64" && last < 9007199254740992n && this.#begin > -9007199254740992n) {
			const begin = Number(this.#begin);
			const end = Number(this.#end);
			const width = Number(this.#step);
			return (state, row) => {
				const key = data[row] as number;
				if (key >= begin && key < end) step(state[Math.floor((key - begin) / width)]!, row);
			};
		}
		return (state, row) => {
			const key = BigInt(data[row]!);
			if (key >= this.#begin && key < this.#end) step(state[Number((key - this.#begin) / this.#step)]!, row);
		};
	}

	merge(state: S[], other: S[]): void {
		for (let i = 0; i < state.length; i++) this.nested.merge(state[i]!, other[i]!);
	}

	result(state: S[], output: ColumnBuilder): void {
		const array = output as ArrayBuilder;
		for (const one of state) this.nested.result(one, array.data);
		array.commit();
	}

	serialize(state: S[], output: ByteWriter): void {
		for (const one of state) this.nested.serialize(one, output);
	}

	deserialize(input: ByteReader): S[] {
		return Array.from({ length: this.#total }, () => this.nested.deserialize(input));
	}

	override clone(state: S[]): S[] {
		return state.map((one) => this.nested.clone(one));
	}
}
