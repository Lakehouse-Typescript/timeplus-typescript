/** `group_uniq_array`, and the functions for changelogs that count how often each value came. */
import { type Column, ColumnArray, type ColumnBuilder, type Value } from "../columns/index.ts";
import { bytesToString, stringToBytes } from "../common/bstr.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError, fail } from "../common/errors.ts";
import { ArrayType, type DataType, DateTimeType } from "../types/index.ts";
import { arenaColumns, arenaRows, isPlain, plainColumn, plainRows } from "./arena-values.ts";
import { CountedMap } from "./counted-map.ts";
import { isNumberLike, optionalLimit } from "./group-array.ts";
import { numericWidth } from "./numbers.ts";
import { BoundAggregate, type Call, defineAggregate, oneArgument, type RowStep, twoArguments, wrongCount } from "./support.ts";
import { type ValueCodec, stringCodec, valueCodec } from "./value-codec.ts";
import { type RowSets, rowSets } from "./value-tables.ts";

class UniqueArrayFunction extends BoundAggregate<unknown> {
	readonly resultType: ArrayType;
	readonly #limit: number;
	readonly #sets: RowSets;

	constructor(type: DataType, parameters: readonly Value[], limit: number) {
		super("group_uniq_array", [type], parameters);
		// the time zone is lost
		this.resultType = new ArrayType(type.id === "datetime" ? new DateTimeType() : type);
		this.#limit = limit;
		this.#sets = rowSets([type], 3, type.id === "date" ? 2 : type.id === "datetime" ? 4 : numericWidth(type));
	}

	create(): unknown {
		return this.#sets.create();
	}

	bind(args: readonly Column[]): RowStep<unknown> {
		const add = this.#sets.bind(args);
		if (this.#limit === Number.POSITIVE_INFINITY) return add;
		return (state, row) => {
			if (this.#sets.sizeOf(state) < this.#limit) add(state, row);
		};
	}

	merge(state: unknown, other: unknown): void {
		const sets = this.#sets;
		if (this.#limit === Number.POSITIVE_INFINITY) {
			sets.addAll(state, other);
			return;
		}
		const [column] = sets.columns(other) as [Column];
		const add = this.bind([column]);
		for (let row = 0; row < column.size; row++) add(state, row);
	}

	result(state: unknown, output: ColumnBuilder): void {
		const [column] = this.#sets.columns(state) as [Column];
		output.appendFrom(new ColumnArray(new Uint32Array([0, column.size]), column), 0);
	}

	serialize(state: unknown, output: ByteWriter): void {
		this.#sets.write(state, output);
	}

	deserialize(input: ByteReader): unknown {
		return this.#sets.read(input);
	}

	override clone(state: unknown): unknown {
		return this.#sets.clone(state);
	}
}

/** How the values of a type stand in maps that count them: numbers as they are, others as strings of bytes. */
interface Keys {
	readonly codec: ValueCodec;
	read(column: Column): (row: number) => Value;
	column(keys: readonly Value[]): Column;
}

function keysOf(type: DataType): Keys {
	if (isNumberLike(type) || type.id === "ipv4") {
		return { codec: valueCodec(type), read: (column) => (row) => column.get(row), column: (keys) => type.columnOf(keys as Value[]) };
	}
	const plain = isPlain(type);
	return {
		codec: stringCodec,
		read(column) {
			const rows = plain ? plainRows(column) : arenaRows([column]);
			return (row) => {
				rows.load(row);
				return bytesToString(rows.bytes, rows.start, rows.end);
			};
		},
		column(keys) {
			const bytes = keys.map((key) => stringToBytes(key as string));
			return plain ? plainColumn(type, bytes) : arenaColumns([type], bytes)[0]!;
		},
	};
}

interface CountedValue {
	readonly key: Value;
	count: number;
}

/** Values with their counts. Proton gives them in the order of a hash table that starts at a random place; here they stay in the order they came in. */
class CountedValues {
	readonly #limit: number;
	readonly #entries = new Map<unknown, CountedValue>();

	constructor(limit: number) {
		this.#limit = limit;
	}

	get size(): number {
		return this.#entries.size;
	}

	/** Where a value stands in the map: nan is not the same as another nan, and -0 has another hash than 0. */
	static #place(key: Value): unknown {
		return Number.isNaN(key) ? {} : Object.is(key, -0) ? "-0" : key;
	}

	insert(key: Value, count: number): void {
		const place = CountedValues.#place(key);
		if (!this.#entries.has(place)) this.#entries.set(place, { key, count });
	}

	add(key: Value): void {
		const known = this.#entries.get(CountedValues.#place(key));
		if (known) known.count++;
		else if (this.#entries.size !== this.#limit) this.insert(key, 1);
	}

	remove(key: Value): void {
		const place = CountedValues.#place(key);
		const known = this.#entries.get(place);
		if (known && --known.count === 0) this.#entries.delete(place);
	}

	merge(other: CountedValues): void {
		const wasEmpty = this.size === 0;
		for (const [place, { key, count }] of other.#entries) {
			const known = this.#entries.get(place);
			if (known) known.count += count;
			// Proton counts values that are new here only once
			else this.#entries.set(place, { key, count: wasEmpty ? count : 1 });
		}
	}

	entries(): Iterable<CountedValue> {
		return this.#entries.values();
	}

	clone(): CountedValues {
		const copy = new CountedValues(this.#limit);
		copy.merge(this);
		return copy;
	}
}

type Counts = CountedValues | CountedMap<Value>;

function* entriesOf(state: Counts): Iterable<CountedValue> {
	if (state instanceof CountedValues) yield* state.entries();
	else for (let i = 0; i < state.size; i++) yield { key: state.keys[i]!, count: state.counts[i]! };
}

type Kind = "group_array" | "group_uniq_array" | "group_array_sorted";

/** The last argument tells how often a row came; only its sign counts here. */
class RetractableArrayFunction extends BoundAggregate<Counts> {
	readonly resultType: ArrayType;
	readonly #limit: number;
	readonly #keys: Keys;

	constructor(name: Kind, argumentTypes: readonly [DataType, DataType], parameters: readonly Value[], limit: number) {
		super(name, argumentTypes, parameters);
		this.resultType = new ArrayType(argumentTypes[0]);
		this.#limit = limit;
		this.#keys = keysOf(argumentTypes[0]);
	}

	create(): Counts {
		if (this.name === "group_array_sorted") return new CountedMap<Value>(this.#limit, this.#keys.codec.compare);
		return new CountedValues(this.#limit);
	}

	bind(args: readonly Column[]): RowStep<Counts> {
		const read = this.#keys.read(args[0]!);
		return (state, row) => state.add(read(row));
	}

	override bindNegate(args: readonly Column[]): RowStep<Counts> {
		const read = this.#keys.read(args[0]!);
		return (state, row) => state.remove(read(row));
	}

	merge(state: Counts, other: Counts): void {
		(state as CountedValues).merge(other as CountedValues);
	}

	result(state: Counts, output: ColumnBuilder): void {
		const keys: Value[] = [];
		const isUnique = this.name === "group_uniq_array";
		for (const { key, count } of entriesOf(state)) {
			const times = isUnique ? 1 : Math.min(count, this.#limit - keys.length);
			for (let i = 0; i < times; i++) keys.push(key);
		}
		output.appendFrom(new ColumnArray(new Uint32Array([0, keys.length]), this.#keys.column(keys)), 0);
	}

	serialize(state: Counts, output: ByteWriter): void {
		output.varUInt(state.size);
		for (const { key, count } of entriesOf(state)) {
			this.#keys.codec.write(key, output);
			output.varUInt(count);
		}
	}

	deserialize(input: ByteReader): Counts {
		const size = input.varUInt();
		if (size > this.#limit) throw new DbError("TOO_LARGE_ARRAY_SIZE", `Too large array size, it should not exceed ${this.#limit}`);
		const state = this.create();
		for (let i = 0; i < size; i++) state.insert(this.#keys.codec.read(input), input.varUInt());
		return state;
	}

	override clone(state: Counts): Counts {
		return state.clone();
	}
}

export function registerUniqueArrays(): void {
	defineAggregate("group_uniq_array", (call) => new UniqueArrayFunction(oneArgument(call), call.parameters, optionalLimit(call)), {
		dependsOnOrder: true,
	});
	for (const kind of ["group_array", "group_uniq_array", "group_array_sorted"] as const) {
		defineAggregate(`__${kind}_retract`, (call: Call) => {
			const argumentTypes = twoArguments(call);
			const { name, parameters } = call;
			if (kind === "group_array_sorted") {
				if (parameters.length === 0) fail("BAD_ARGUMENTS", `Parameter for aggregate function ${name} should have limit argument`);
				if (parameters.length > 1) wrongCount(`Incorrect number of parameters for aggregate function ${name}, should be 0 or 1`);
			}
			return new RetractableArrayFunction(kind, argumentTypes, parameters, optionalLimit(call));
		});
	}
}
