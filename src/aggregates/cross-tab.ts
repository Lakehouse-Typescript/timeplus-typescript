/** How much two arguments depend on each other, how much information there is in values, and which categories tell something. */
import type { ArrayBuilder, Column, ColumnBuilder, ColumnFixedString, ColumnVector } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { fail } from "../common/errors.ts";
import { hash128to64 } from "../common/hash/index.ts";
import { log, log2 } from "../common/log.ts";
import { ArrayType, type DataType, types } from "../types/index.ts";
import { type BytesHash, wordAt } from "./hash-tables.ts";
import { atLeastZero, numericWidth } from "./numbers.ts";
import { type Rows, SlotsFunction } from "./slots.ts";
import { BoundAggregate, defineAggregate, illegalType, noParameters, type RowStep, twoArguments, wrongCount } from "./support.ts";
import { cityHashes, isInOnePiece, numberWords, rowSipHashes } from "./unique-hashes.ts";
import { WeightTable, wideCrc } from "./weight-tables.ts";

/** `UInt128Hash` */
const pairHash: BytesHash = (bytes, start) =>
	hash128to64(wordAt(bytes, start), wordAt(bytes, start + 4), wordAt(bytes, start + 8), wordAt(bytes, start + 12));

interface CrossTab {
	count: number;
	/** How often there was each hash of the first argument, of the second, and of both. */
	readonly first: WeightTable;
	readonly second: WeightTable;
	readonly both: WeightTable;
}

/** The statistics that are made from the counts, by the names of the functions. */
const statistics: Record<string, (tab: CrossTab) => number> = {
	cramers_v: (tab) => Math.sqrt(phiSquared(tab) / (Math.min(tab.first.size, tab.second.size) - 1)),
	cramers_v_bias_corrected(tab) {
		const { count, first, second } = tab;
		const a = first.size - 1;
		const b = second.size - 1;
		const rest = count - 1;
		const phi = phiSquared(tab) - (a * b) / rest;
		return Math.sqrt(atLeastZero(phi) / (Math.min(first.size - (a * a) / rest, second.size - (b * b) / rest) - 1));
	},
	contingency(tab) {
		const phi = phiSquared(tab);
		return Math.sqrt(phi / (phi + tab.count));
	},
	theils_u({ count, first, second, both }) {
		let own = 0;
		for (const number of first.order()) {
			const share = first.weights.get(number) / count;
			own += share * log(share);
		}
		let together = 0;
		for (const number of both.order()) {
			const common = both.weights.get(number);
			together += (common / count) * log(common / countOf(second, both.bytes!.key(number), 8));
		}
		return (together - own) / own;
	},
};

/** How often there was the hash that lies in the bytes from `at` on. */
function countOf(table: WeightTable, key: Uint8Array, at: number): number {
	return table.weights.get(table.words!.numberOf(wordAt(key, at), wordAt(key, at + 4)));
}

function phiSquared({ count, first, second, both }: CrossTab): number {
	let sum = 0;
	for (const number of both.order()) {
		const key = both.bytes!.key(number);
		const expected = (countOf(first, key, 0) * countOf(second, key, 8)) / count;
		const difference = both.weights.get(number) - expected;
		sum += (difference * difference) / expected;
	}
	return sum / count;
}

/** The name of a column in the message for values that do not lie in memory in one piece. */
function checkOnePiece(type: DataType): void {
	if (!isInOnePiece(type)) fail("NOT_IMPLEMENTED", `Method getDataAt is not supported for ${type.name}`);
}

/** `cramers_v`, `cramers_v_bias_corrected`, `contingency` and `theils_u` */
class CrossTabFunction extends BoundAggregate<CrossTab> {
	readonly resultType = types.float64;

	create(): CrossTab {
		return { count: 0, first: new WeightTable(8, "self"), second: new WeightTable(8, "self"), both: new WeightTable(16, pairHash) };
	}

	bind(args: readonly Column[]): RowStep<CrossTab> {
		this.argumentTypes.forEach(checkOnePiece);
		const a = cityHashes(args[0]!);
		const b = cityHashes(args[1]!);
		const pair = new Int32Array(4);
		const bytes = new Uint8Array(pair.buffer);
		return (state, row) => {
			const low = a[2 * row]!;
			const top = a[2 * row + 1]!;
			state.count++;
			state.first.weights.add(state.first.words!.number(low, top), 1, 0);
			pair[0] = low;
			pair[1] = top;
			pair[2] = b[2 * row]!;
			pair[3] = b[2 * row + 1]!;
			state.second.weights.add(state.second.words!.number(pair[2]!, pair[3]!), 1, 0);
			state.both.weights.add(state.both.bytes!.number(bytes), 1, 0);
		};
	}

	merge(state: CrossTab, other: CrossTab): void {
		state.count += other.count;
		state.first.addAll(other.first);
		state.second.addAll(other.second);
		state.both.addAll(other.both);
	}

	result(state: CrossTab, output: ColumnBuilder): void {
		output.append(state.count < 2 ? Number.NaN : statistics[this.name]!(state));
	}

	serialize({ count, first, second, both }: CrossTab, output: ByteWriter): void {
		output.u64(BigInt(count));
		for (const table of [first, second, both]) table.write(output);
	}

	deserialize(input: ByteReader): CrossTab {
		const state = this.create();
		state.count = Number(input.u64());
		for (const table of [state.first, state.second, state.both]) table.read(input, true);
		return state;
	}

	override clone({ count, first, second, both }: CrossTab): CrossTab {
		return { count, first: first.clone(), second: second.clone(), both: both.clone() };
	}
}

/** `entropy`: of numbers themselves, else of hashes with 128 bits. */
class EntropyFunction extends BoundAggregate<WeightTable> {
	readonly resultType = types.float64;
	readonly #width: number;
	readonly #isHashed: boolean;

	constructor(name: string, argumentTypes: readonly DataType[]) {
		super(name, argumentTypes);
		const width = argumentTypes.length === 1 ? keyWidth(argumentTypes[0]!) : 0;
		this.#isHashed = width === 0;
		this.#width = width || 16;
	}

	create(): WeightTable {
		return new WeightTable(this.#width, this.#isHashed ? wordAt : this.#width <= 8 ? "crc32" : wideCrc);
	}

	bind(args: readonly Column[]): RowStep<WeightTable> {
		const [column] = args as [Column];
		const width = this.#width;
		if (this.#isHashed || width > 8) {
			const data = this.#isHashed
				? rowSipHashes(args, this.argumentTypes, column.size)
				: column.kind === "fixed_string"
					? (column as ColumnFixedString).chars
					: (column as ColumnVector).data;
			const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
			return (state, row) => state.weights.add(state.bytes!.number(bytes, row * width, (row + 1) * width), 1, 0);
		}
		const words = numberWords(column, false);
		if (!this.argumentTypes[0]!.id.startsWith("float")) {
			return (state, row) => state.weights.add(state.words!.number(words[2 * row]!, words[2 * row + 1]!), 1, 0);
		}
		const { data } = column as ColumnVector;
		return (state, row) => {
			const value = data[row] as number;
			if (Number.isNaN(value)) return;
			// -0 is the same key as 0
			const number = value === 0 ? state.words!.number(0, 0) : state.words!.number(words[2 * row]!, words[2 * row + 1]!);
			state.weights.add(number, 1, 0);
		};
	}

	merge(state: WeightTable, other: WeightTable): void {
		state.addAll(other);
	}

	result(state: WeightTable, output: ColumnBuilder): void {
		const order = state.order();
		let total = 0;
		for (const number of order) total += state.weights.get(number);
		let sum = 0;
		for (const number of order) {
			const share = state.weights.get(number) / total;
			sum -= share * log2(share);
		}
		output.append(sum);
	}

	serialize(state: WeightTable, output: ByteWriter): void {
		state.write(output);
	}

	deserialize(input: ByteReader): WeightTable {
		return this.create().read(input);
	}

	override clone(state: WeightTable): WeightTable {
		return state.clone();
	}
}

/** The bytes of the types whose values are keys themselves. Those of `uint128` are taken for hashes and hashed. */
function keyWidth({ id }: DataType): number {
	if (id === "uint128") return 0;
	const others: Record<string, number> = { date: 2, datetime: 4, uuid: 16, ipv4: 4, ipv6: 16 };
	return others[id] ?? numericWidth({ id } as DataType);
}

/** `categorical_information_value(category, …, yes or no)`: for each category and at the end for all rows, how many were no and yes. */
class CategoricalFunction extends SlotsFunction {
	readonly width: number;
	readonly resultType: DataType = new ArrayType(types.float64);

	constructor(name: string, argumentTypes: readonly DataType[]) {
		super(name, argumentTypes);
		this.width = 2 * argumentTypes.length;
	}

	addRows(slots: Float64Array, args: readonly Column[], { start, end, groups, group, mask }: Rows): void {
		const columns = args.map((column) => (column as ColumnVector).data as Uint8Array);
		const count = columns.length - 1;
		const answers = columns[count]!;
		for (let row = start; row < end; row++) {
			if (mask && mask[row - start] === 0) continue;
			const at = this.width * (groups ? groups[row]! : group) + (answers[row] === 0 ? 0 : 1);
			for (let i = 0; i < count; i++) if (columns[i]![row] !== 0) slots[at + 2 * i]!++;
			slots[at + 2 * count]!++;
		}
	}

	result(state: Float64Array, output: ColumnBuilder): void {
		const array = output as ArrayBuilder;
		const all = this.width - 2;
		for (let i = 0; i < all; i += 2) {
			const no = state[i]! / state[all]!;
			const yes = state[i + 1]! / state[all + 1]!;
			array.data.append((no - yes) * log(no / yes));
		}
		array.commit();
	}

	override serialize(state: Float64Array, output: ByteWriter): void {
		for (const count of state) output.u64(BigInt(count));
	}

	override deserialize(input: ByteReader): Float64Array {
		return this.create().map(() => Number(input.u64()));
	}
}

export function registerCrossTab(): void {
	for (const name of Object.keys(statistics)) {
		defineAggregate(name, (call) => {
			twoArguments(call);
			noParameters(call);
			return new CrossTabFunction(name, call.types);
		});
	}
	defineAggregate("entropy", (call) => {
		noParameters(call);
		if (call.types.length === 0) wrongCount(`Incorrect number of arguments for aggregate function ${call.name}`);
		return new EntropyFunction(call.name, call.types);
	});
	defineAggregate(
		"categorical_information_value",
		(call) => {
			noParameters(call);
			if (call.types.length < 2) wrongCount(`Aggregate function ${call.name} requires two or more arguments`);
			if (!call.types.every(({ id }) => id === "uint8" || id === "bool")) {
				illegalType(`All the arguments of aggregate function ${call.name} should be UInt8`);
			}
			return new CategoricalFunction(call.name, call.types);
		},
		{ defaultWhenEmpty: true },
	);
}
