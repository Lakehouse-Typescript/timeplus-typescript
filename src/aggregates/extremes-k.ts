/** `min_k` and `max_k`: the rows with the least or greatest values, also for changelogs. */
import type { Column, ColumnBuilder, Value } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError, fail } from "../common/errors.ts";
import { ArrayType, type DataType, TupleType } from "../types/index.ts";
import { CountedMap } from "./counted-map.ts";
import { makeHeap, popHeap, pushHeap, sortHeap } from "./libcxx.ts";
import { BoundAggregate, type Call, defineAggregate, type RowStep, unsignedParameter, wrongCount } from "./support.ts";
import { stringCodec, type ValueCodec, valueCodec } from "./value-codec.ts";

const LARGEST = 0xffffff;

type Codec = Pick<ValueCodec, "write" | "read" | "compare">;

function compareFloats(a: number, b: number, nanLast: number): number {
	const noNumbers = Number(Number.isNaN(a)) - Number(Number.isNaN(b));
	return noNumbers === 0 ? (a < b ? -1 : a > b ? 1 : 0) : noNumbers * nanLast;
}

/** Fixed strings stand in states like other strings, and nan comes last. */
function partCodec(type: DataType, nanLast: number): Codec {
	switch (type.id) {
		case "tuple": {
			const elements = (type as TupleType).elements.map((element) => partCodec(element, nanLast));
			return tupleCodec(elements);
		}
		case "string":
		case "fixed_string":
			return stringCodec;
		case "float32":
		case "float64": {
			const codec = valueCodec(type);
			return { write: codec.write, read: codec.read, compare: (a, b) => compareFloats(a as number, b as number, nanLast) };
		}
	}
	if (!/^(bool|enum(8|16)|u?int\d+|date|date32|datetime|datetime64|decimal\d+|ipv4|ipv6)$/.test(type.id))
		fail("BAD_ARGUMENTS", `The min_k/max_k doesn't support argument type '${type.id}'`);
	return valueCodec(type);
}

function tupleCodec(elements: readonly Codec[]): Codec {
	return {
		write(value, output) {
			for (let i = 0; i < elements.length; i++) elements[i]!.write((value as Value[])[i]!, output);
		},
		read: (input) => elements.map((element) => element.read(input)),
		compare(a, b) {
			for (let i = 0; i < elements.length; i++) {
				const order = elements[i]!.compare((a as Value[])[i]!, (b as Value[])[i]!);
				if (order !== 0) return order;
			}
			return 0;
		},
	};
}

/** What both variants share: rows of arguments as arrays of values. */
abstract class RowsFunction<S> extends BoundAggregate<S> {
	readonly resultType: ArrayType;
	readonly limit: number;
	readonly sign: number;
	/** Only one argument that is no tuple: the result has the values themselves. */
	readonly isPlain: boolean;
	protected readonly rowTypes: readonly DataType[];
	/** Numbers of the arguments that are strings, which stand after each row in states. */
	readonly #strings: readonly bigint[];
	#codecs: Codec[] | undefined;

	constructor(name: "min_k" | "max_k", argumentTypes: readonly DataType[], rowTypes: readonly DataType[], call: Call, limit: number) {
		super(name, argumentTypes, call.parameters);
		this.limit = limit;
		this.sign = name === "min_k" ? 1 : -1;
		this.rowTypes = rowTypes;
		this.isPlain = rowTypes.length === 1 && rowTypes[0]!.id !== "tuple";
		this.resultType = new ArrayType(this.isPlain ? rowTypes[0]! : new TupleType(rowTypes));
		this.#strings = rowTypes.flatMap((type, i) => (/^(fixed_)?string$/.test(type.id) ? [BigInt(i)] : []));
	}

	/** Types are only looked at when there are states. */
	protected get codecs(): Codec[] {
		this.#codecs ??= this.rowTypes.map((type) => partCodec(type, this.sign));
		return this.#codecs;
	}

	protected reader(args: readonly Column[]): (row: number) => Value[] {
		const columns = args.slice(0, this.rowTypes.length);
		return (row) => columns.map((column) => column.get(row));
	}

	protected writeRow(row: readonly Value[], output: ByteWriter): void {
		const { codecs } = this;
		for (let i = 0; i < codecs.length; i++) codecs[i]!.write(row[i]!, output);
		output.varUInt(this.#strings.length);
		for (const index of this.#strings) output.u64(index);
	}

	protected readRow(input: ByteReader): Value[] {
		const row = this.codecs.map((codec) => codec.read(input));
		input.take(8 * input.varUInt());
		return row;
	}

	protected appendRows(rows: Iterable<readonly Value[]>, output: ColumnBuilder): void {
		output.append(Array.from(rows, (row) => (this.isPlain ? row[0]! : (row as Value[]))));
	}
}

interface HeapState {
	rows: Value[][];
	isSorted: boolean;
}

class ExtremeRowsFunction extends RowsFunction<HeapState> {
	readonly #less = (a: Value[], b: Value[]): boolean => this.sign * this.codecs[0]!.compare(a[0]!, b[0]!) < 0;

	create(): HeapState {
		void this.codecs;
		return { rows: [], isSorted: false };
	}

	#add(state: HeapState, row: Value[]): void {
		const { rows } = state;
		const less = this.#less;
		if (state.isSorted) {
			makeHeap(rows, less);
			state.isSorted = false;
		}
		if (rows.length < this.limit) {
			rows.push(row);
			pushHeap(rows, less);
		} else if (less(row, rows[0]!)) {
			rows.push(row);
			pushHeap(rows, less);
			popHeap(rows, less);
			rows.pop();
		}
	}

	bind(args: readonly Column[]): RowStep<HeapState> {
		const read = this.reader(args);
		return (state, row) => this.#add(state, read(row));
	}

	merge(state: HeapState, other: HeapState): void {
		for (const row of other.rows) this.#add(state, row);
	}

	result(state: HeapState, output: ColumnBuilder): void {
		if (!state.isSorted) {
			sortHeap(state.rows, this.#less);
			state.isSorted = true;
		}
		this.appendRows(state.rows, output);
	}

	serialize(state: HeapState, output: ByteWriter): void {
		output.varUInt(state.rows.length);
		for (const row of state.rows) this.writeRow(row, output);
		output.text(state.isSorted ? "1" : "0");
	}

	deserialize(input: ByteReader): HeapState {
		const rows = Array.from({ length: input.varUInt() }, () => this.readRow(input));
		return { rows, isSorted: input.text(1) === "1" };
	}

	override clone(state: HeapState): HeapState {
		return { rows: state.rows.slice(), isSorted: state.isSorted };
	}
}

/** Keeps more rows than asked for, so that some can go away again. The last argument says how often a row came. */
class RetractableRowsFunction extends RowsFunction<CountedMap<Value[]>> {
	readonly #size: number;
	readonly #compare = (a: Value[], b: Value[]): number => {
		const { codecs } = this;
		for (let i = 0; i < codecs.length; i++) {
			const order = codecs[i]!.compare(a[i]!, b[i]!);
			if (order !== 0) return this.sign * order;
		}
		return 0;
	};

	constructor(name: "min_k" | "max_k", call: Call, limit: number) {
		super(name, call.types, call.types.slice(0, -1), call, limit);
		this.#size = limit * (call.settings?.number("retract_k_multiplier") ?? 100);
	}

	create(): CountedMap<Value[]> {
		void this.codecs;
		return new CountedMap(this.#size, this.#compare);
	}

	bind(args: readonly Column[]): RowStep<CountedMap<Value[]>> {
		const read = this.reader(args);
		return (state, row) => state.add(read(row));
	}

	override bindNegate(args: readonly Column[]): RowStep<CountedMap<Value[]>> {
		const read = this.reader(args);
		return (state, row) => state.remove(read(row));
	}

	merge(state: CountedMap<Value[]>, other: CountedMap<Value[]>): void {
		state.merge(other);
	}

	result(state: CountedMap<Value[]>, output: ColumnBuilder): void {
		const rows: Value[][] = [];
		for (let i = 0; i < state.size && rows.length < this.limit; i++) {
			for (let n = 0; n < state.counts[i]! && rows.length < this.limit; n++) rows.push(state.keys[i]!);
		}
		this.appendRows(rows, output);
	}

	serialize(state: CountedMap<Value[]>, output: ByteWriter): void {
		output.varUInt(state.size);
		for (let i = 0; i < state.size; i++) {
			this.writeRow(state.keys[i]!, output);
			output.varUInt(state.counts[i]!);
		}
	}

	deserialize(input: ByteReader): CountedMap<Value[]> {
		const state = this.create();
		const size = input.varUInt();
		state.limit = Math.max(size, state.limit);
		for (let i = 0; i < size; i++) state.insert(this.readRow(input), input.varUInt());
		return state;
	}

	override clone(state: CountedMap<Value[]>): CountedMap<Value[]> {
		return state.clone();
	}
}

function rowLimit({ name, parameters }: Call): number {
	if (parameters.length === 0) return 10;
	if (parameters.length > 1) wrongCount(`Aggregate function ${name} requires one parameter.`);
	const limit = unsignedParameter(parameters[0]);
	if (limit > LARGEST)
		throw new DbError("ARGUMENT_OUT_OF_BOUND", `Too large parameter(s) for aggregate function ${name}. Maximum: ${LARGEST}`);
	if (limit === 0) throw new DbError("ARGUMENT_OUT_OF_BOUND", `Parameter 0 is illegal for aggregate function ${name}`);
	return limit;
}

export function registerExtremeRows(): void {
	for (const name of ["min_k", "max_k"] as const) {
		defineAggregate(
			name,
			(call) => {
				if (call.types.length === 0) wrongCount(`Aggregate function ${name} requires at least one argument.`);
				return new ExtremeRowsFunction(name, call.types, call.types, call, rowLimit(call));
			},
			{ dependsOnOrder: true },
		);
		defineAggregate(
			`__${name}_retract`,
			(call) => {
				if (call.types.length < 2) wrongCount(`Aggregate function ${call.name} requires at least two argument.`);
				return new RetractableRowsFunction(name, call, rowLimit(call));
			},
			{ dependsOnOrder: true },
		);
	}
}
