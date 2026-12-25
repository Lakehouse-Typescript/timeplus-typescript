/** The functions that count unique values: `unique`, `unique_exact`, `unique_combined`, `unique_hll12` and `unique_up_to`. */
import { type Column, type ColumnBuilder, ColumnTuple, ColumnVector, type Value } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError, fail } from "../common/errors.ts";
import { high, intHash32Words, intHash64Words, joinWords } from "../common/hash/index.ts";
import { type DataType, TupleType, types } from "../types/index.ts";
import type { GroupedStates } from "./aggregate-function.ts";
import { BytesTable, WordTable, writeWords } from "./hash-tables.ts";
import {
	BoundAggregate,
	BoundStates,
	type Call,
	defineAggregate,
	type MaskedStates,
	noParameters,
	type RowStep,
	unsignedParameter,
	wrongCount,
} from "./support.ts";
import {
	cityHashes,
	exactRowHashes,
	numberWords,
	rowHashes,
	type Shape,
	shapeOf,
	textSipHashes,
	valueWords,
	wideSipHashes,
	wideWords,
} from "./unique-hashes.ts";
import { HashKeyTable, HyperLogLog, UniqueSets } from "./unique-sets.ts";
import { wideCrc } from "./weight-tables.ts";

const JS_SAFE = 2 ** 32;

/** Base of the functions that hash all rows of their columns at once. */
abstract class HashedFunction<S> extends BoundAggregate<S> {
	readonly resultType = types.uint64;
	readonly shape: Shape;
	#args: readonly Column[] = [];
	#keys: Int32Array = new Int32Array(0);

	constructor(name: string, argumentTypes: readonly DataType[], parameters: readonly Value[] = []) {
		super(name, argumentTypes, parameters);
		this.shape = shapeOf(this.shapeTypes());
	}

	/** The types of the arguments that are counted. */
	protected shapeTypes(): readonly DataType[] {
		return this.argumentTypes;
	}

	/** What {@link keys} gives. */
	protected abstract makeKeys(args: readonly Column[]): Int32Array;

	/** The keys of all rows. They are kept, since rows of the same columns may be asked for in many small parts. */
	keys(args: readonly Column[]): Int32Array {
		if (args.length !== this.#args.length || args.some((column, i) => column !== this.#args[i])) {
			this.#keys = this.makeKeys(args);
			this.#args = args.slice();
		}
		return this.#keys;
	}

	abstract size(state: S): number;

	result(state: S, output: ColumnBuilder): void {
		output.append(BigInt(this.size(state)));
	}
}

/** The low words of the hashes of `unique`. */
function uniqueHashes(args: readonly Column[], argumentTypes: readonly DataType[], shape: Shape): Int32Array {
	const { size } = args[0]!;
	const hashes = new Int32Array(size);
	if (shape.kind === "row") {
		const words = rowHashes(args, argumentTypes, shape);
		for (let row = 0; row < size; row++) hashes[row] = words[2 * row]!;
		return hashes;
	}
	if (shape.kind === "number" && shape.width < 8 && !shape.signed) {
		const { data } = args[0] as ColumnVector;
		const values = shape.float ? new Int32Array(data.buffer, data.byteOffset, size) : (data as Uint32Array);
		for (let row = 0; row < size; row++) hashes[row] = intHash64Words(values[row]! | 0, 0);
		return hashes;
	}
	const words = valueWords(args, argumentTypes, shape);
	for (let row = 0; row < size; row++) hashes[row] = intHash64Words(words[2 * row]!, words[2 * row + 1]!);
	return hashes;
}

/** `unique`: an estimate from up to 65536 hashes. A state is a set on its own. */
class UniqueFunction extends HashedFunction<UniqueSets> {
	constructor(argumentTypes: readonly DataType[]) {
		super("unique", argumentTypes);
	}

	protected makeKeys(args: readonly Column[]): Int32Array {
		return uniqueHashes(args, this.argumentTypes, this.shape);
	}

	create(): UniqueSets {
		return new UniqueSets(1);
	}

	bind(args: readonly Column[]): RowStep<UniqueSets> {
		const hashes = this.keys(args);
		return (state, row) => state.add(0, hashes[row]!);
	}

	merge(state: UniqueSets, other: UniqueSets): void {
		state.merge(0, other, 0);
	}

	size(state: UniqueSets): number {
		return state.size(0);
	}

	serialize(state: UniqueSets, output: ByteWriter): void {
		state.write(0, output);
	}

	deserialize(input: ByteReader): UniqueSets {
		const state = new UniqueSets(1);
		state.read(0, input);
		return state;
	}

	override clone(state: UniqueSets): UniqueSets {
		return state.extract(0);
	}

	override createGroups(): GroupedStates<UniqueSets> {
		return new UniqueGroups(this);
	}
}

class UniqueGroups implements MaskedStates<UniqueSets> {
	readonly #function: UniqueFunction;
	readonly #sets = new UniqueSets();

	constructor(aggregate: UniqueFunction) {
		this.#function = aggregate;
	}

	ensure(count: number): void {
		this.#sets.ensure(count);
	}

	add(groups: Uint32Array, args: readonly Column[], start: number, end: number): void {
		if (start >= end) return;
		const hashes = this.#function.keys(args);
		for (let row = start; row < end; row++) this.#sets.add(groups[row]!, hashes[row]!);
	}

	addToOne(group: number, args: readonly Column[], start: number, end: number): void {
		if (start < end) this.#sets.addToOne(group, this.#function.keys(args), start, end);
	}

	addToOneWhere(group: number, args: readonly Column[], start: number, end: number, mask: Uint8Array): void {
		if (start < end) this.#sets.addToOne(group, this.#function.keys(args), start, end, mask);
	}

	results(groups: Uint32Array): Column {
		return countColumn(groups, (group) => this.#sets.size(group));
	}

	get(group: number): UniqueSets {
		return this.#sets.extract(group);
	}

	merge(group: number, state: UniqueSets): void {
		this.#sets.merge(group, state, 0);
	}

	reset(group: number): void {
		this.#sets.reset(group);
	}
}

function countColumn(groups: Uint32Array, sizeOf: (group: number) => number): Column {
	const words = new Uint32Array(2 * groups.length);
	for (let i = 0; i < groups.length; i++) {
		const size = sizeOf(groups[i]!);
		words[2 * i] = size;
		words[2 * i + 1] = Math.floor(size / JS_SAFE);
	}
	return new ColumnVector("u64", new BigUint64Array(words.buffer));
}

/** A set of small size that takes keys in the order they come, up to 16. */
interface SmallKeys {
	/** Two words for each key. */
	readonly words: Int32Array;
	size: number;
}

const SMALL_SIZE = 16;

function smallKeys(): SmallKeys {
	return { words: new Int32Array(2 * SMALL_SIZE), size: 0 };
}

/** Whether the key is there now; it is not if there is no room for it. */
function addSmall(small: SmallKeys, low: number, top: number): boolean {
	const { words, size } = small;
	for (let i = 0; i < size; i++) if (words[2 * i] === low && words[2 * i + 1] === top) return true;
	if (size === SMALL_SIZE) return false;
	words[2 * size] = low;
	words[2 * size + 1] = top;
	small.size++;
	return true;
}

function writeSmall(small: SmallKeys, output: ByteWriter, width: number): void {
	output.varUInt(small.size);
	for (let i = 0; i < small.size; i++) {
		writeWords(output, small.words[2 * i]!, small.words[2 * i + 1]!, Math.min(width, 8));
		for (let k = 8; k < width; k++) output.u8(0);
	}
}

function readSmall(input: ByteReader, width: number): SmallKeys {
	const small = smallKeys();
	const size = input.varUInt();
	if (size > SMALL_SIZE) fail("INCORRECT_DATA", "Illegal size");
	for (let i = 0; i < size; i++) {
		small.words[2 * i] = width === 1 ? input.u8() : width === 2 ? input.u16() : input.i32();
		if (width >= 8) small.words[2 * i + 1] = input.i32();
		if (width > 8) input.take(width - 8);
	}
	small.size = size;
	return small;
}

function copySmall({ words, size }: SmallKeys): SmallKeys {
	return { words: words.slice(), size };
}

interface LogState {
	small: SmallKeys;
	large?: HyperLogLog;
}

/** `unique_hll12`: up to 16 values as they are, then HyperLogLog with 4096 cells. */
class HyperLogLogFunction extends HashedFunction<LogState> {
	/** The bytes of a value that is kept as it is. */
	readonly #width: number;

	constructor(argumentTypes: readonly DataType[]) {
		super("unique_hll12", argumentTypes);
		this.#width = this.shape.kind === "number" ? this.shape.width : 8;
	}

	protected makeKeys(args: readonly Column[]): Int32Array {
		const { shape } = this;
		const words = valueWords(args, this.argumentTypes, shape);
		if (shape.kind !== "number" || shape.width > 8 || !(shape.float || shape.signed)) return words;
		if (shape.float) {
			// the bits of a float are read as an integer, which is then converted to a float
			const keys = new Int32Array(words.length);
			const single = new Float32Array(keys.buffer);
			const double = new Float64Array(keys.buffer);
			for (let i = 0; i < words.length; i += 2) {
				const value = (words[i + 1]! >>> 0) * JS_SAFE + (words[i]! >>> 0);
				if (shape.width === 4) single[i] = value;
				else double[i >> 1] = value;
			}
			return keys;
		}
		return numberWords(args[0]!, false);
	}

	create(): LogState {
		return { small: smallKeys() };
	}

	/** Puts a key into the big set. */
	#addLarge(large: HyperLogLog, low: number, top: number): void {
		large.add(this.shape.kind === "row" ? low : intHash32Words(low, top), 0);
	}

	#insert(state: LogState, low: number, top: number): void {
		if (state.large) this.#addLarge(state.large, low, top);
		else if (!addSmall(state.small, low, top)) this.#addLarge(this.#enlarge(state), low, top);
	}

	#enlarge(state: LogState): HyperLogLog {
		const { small } = state;
		const large = new HyperLogLog(12, false);
		for (let i = 0; i < small.size; i++) this.#addLarge(large, small.words[2 * i]!, small.words[2 * i + 1]!);
		state.large = large;
		return large;
	}

	bind(args: readonly Column[]): RowStep<LogState> {
		const keys = this.keys(args);
		return (state, row) => this.#insert(state, keys[2 * row]!, keys[2 * row + 1]!);
	}

	merge(state: LogState, { small, large }: LogState): void {
		if (large) (state.large ?? this.#enlarge(state)).merge(large);
		else for (let i = 0; i < small.size; i++) this.#insert(state, small.words[2 * i]!, small.words[2 * i + 1]!);
	}

	size({ small, large }: LogState): number {
		return large ? large.size(false) : small.size;
	}

	serialize({ small, large }: LogState, output: ByteWriter): void {
		output.u8(large ? 1 : 0);
		if (large) large.write(output);
		else writeSmall(small, output, this.#width);
	}

	deserialize(input: ByteReader): LogState {
		if (input.u8() === 0) return { small: readSmall(input, this.#width) };
		return { small: smallKeys(), large: new HyperLogLog(12, false).read(input) };
	}

	override clone({ small, large }: LogState): LogState {
		return { small: copySmall(small), ...(large ? { large: large.clone() } : {}) };
	}
}

interface CombinedState {
	small: SmallKeys;
	medium?: WordTable;
	large?: HyperLogLog;
}

/** `unique_combined` and `unique_combined64`: up to 16 hashes in a list, then a hash table, then HyperLogLog. */
class CombinedFunction extends HashedFunction<CombinedState> {
	readonly #precision: number;
	/** Hashes with 64 bits. Strings and such always have them. */
	readonly #isWide: boolean;
	readonly #mediumSize: number;

	constructor(name: string, argumentTypes: readonly DataType[], parameters: readonly Value[], precision: number) {
		super(name, argumentTypes, parameters);
		this.#precision = precision;
		this.#isWide = name === "unique_combined64" || this.shape.kind === "text";
		this.#mediumSize = 1 << (precision - 5 + (this.#isWide ? 0 : 1));
	}

	protected makeKeys(args: readonly Column[]): Int32Array {
		const { shape } = this;
		if (shape.kind !== "number" || shape.width > 8) {
			const isUnsigned128 = shape.kind === "number" && this.argumentTypes[0]!.id === "uint128";
			const keys = isUnsigned128 ? wideSipHashes(args[0]!) : valueWords(args, this.argumentTypes, shape);
			if (!this.#isWide) {
				const hashes = keys.slice();
				for (let i = 1; i < hashes.length; i += 2) hashes[i] = 0;
				return hashes;
			}
			return keys;
		}
		const words = numberWords(args[0]!, true);
		const keys = new Int32Array(words.length);
		for (let i = 0; i < words.length; i += 2) {
			keys[i] = intHash64Words(words[i]!, words[i + 1]!);
			if (this.#isWide) keys[i + 1] = high;
		}
		return keys;
	}

	create(): CombinedState {
		return { small: smallKeys() };
	}

	#insert(state: CombinedState, low: number, top: number): void {
		if (state.large) state.large.add(low, top);
		else if (state.medium) {
			if (state.medium.size < this.#mediumSize) state.medium.add(low, top);
			else this.#toLarge(state).add(low, top);
		} else if (!addSmall(state.small, low, top)) this.#toMedium(state).add(low, top);
	}

	#toMedium(state: CombinedState): WordTable {
		const { words, size } = state.small;
		const medium = new WordTable(8, "none");
		for (let i = 0; i < size; i++) medium.add(words[2 * i]!, words[2 * i + 1]!);
		state.medium = medium;
		return medium;
	}

	#toLarge(state: CombinedState): HyperLogLog {
		const { words, size } = state.small;
		const large = new HyperLogLog(this.#precision, this.#isWide);
		if (state.medium) state.medium.each((low, top) => large.add(low, top));
		else for (let i = 0; i < size; i++) large.add(words[2 * i]!, words[2 * i + 1]!);
		delete state.medium;
		state.large = large;
		return large;
	}

	bind(args: readonly Column[]): RowStep<CombinedState> {
		const keys = this.keys(args);
		return (state, row) => this.#insert(state, keys[2 * row]!, keys[2 * row + 1]!);
	}

	merge(state: CombinedState, { small, medium, large }: CombinedState): void {
		if (large) (state.large ?? this.#toLarge(state)).merge(large);
		else if (medium) {
			if (!state.large && !state.medium) this.#toMedium(state);
			medium.each((low, top) => this.#insert(state, low, top));
		} else for (let i = 0; i < small.size; i++) this.#insert(state, small.words[2 * i]!, small.words[2 * i + 1]!);
	}

	size({ small, medium, large }: CombinedState): number {
		return large ? large.size(this.#precision === 17) : medium ? medium.size : small.size;
	}

	serialize({ small, medium, large }: CombinedState, output: ByteWriter): void {
		output.u8(large ? 3 : medium ? 2 : 1);
		const width = this.#isWide ? 8 : 4;
		if (large) large.write(output);
		else if (medium) medium.write(output, width);
		else writeSmall(small, output, width);
	}

	deserialize(input: ByteReader): CombinedState {
		const kind = input.u8();
		const width = this.#isWide ? 8 : 4;
		if (kind === 1) return { small: readSmall(input, width) };
		if (kind === 2) return { small: smallKeys(), medium: new WordTable(8, "none").read(input, width) };
		if (kind === 3) return { small: smallKeys(), large: new HyperLogLog(this.#precision, this.#isWide).read(input) };
		return this.create();
	}

	override clone({ small, medium, large }: CombinedState): CombinedState {
		return { small: copySmall(small), ...(medium ? { medium: medium.clone() } : {}), ...(large ? { large: large.clone() } : {}) };
	}
}

type ExactSet = WordTable | BytesTable | HashKeyTable;

/** `unique_exact`: all values, or hashes with 128 bits of strings and of several values. */
class ExactFunction extends HashedFunction<ExactSet> {
	/** The bytes of a number, or 0 for hashes. */
	readonly width: number;

	constructor(argumentTypes: readonly DataType[]) {
		super("unique_exact", argumentTypes);
		const { shape } = this;
		this.width = shape.kind === "number" ? shape.width : shape.kind === "uuid" ? 16 : 0;
	}

	protected makeKeys(args: readonly Column[]): Int32Array {
		const { shape } = this;
		const column = args[0]!;
		if (this.width > 8) return wideWords(column);
		if (shape.kind === "row") return exactRowHashes(args, this.argumentTypes, shape);
		if (shape.kind === "text") return textSipHashes(column);
		const words = numberWords(column, false);
		if (shape.kind !== "number" || !shape.float) return words;
		// -0 is the zero that is kept apart
		const keys = words.slice();
		const sign = shape.width === 4 ? 0 : 1;
		for (let i = 0; i < keys.length; i += 2) if (keys[i + sign] === -0x80000000 && keys[i + 1 - sign] === 0) keys[i + sign] = 0;
		return keys;
	}

	create(): ExactSet {
		if (this.width === 0) return new HashKeyTable();
		return this.width > 8 ? new BytesTable(4, wideCrc, this.width) : new WordTable(4, "crc32");
	}

	bind(args: readonly Column[]): RowStep<ExactSet> {
		const keys = this.keys(args);
		const { width } = this;
		if (width === 0) {
			return (state, row) => (state as HashKeyTable).add(keys[4 * row]!, keys[4 * row + 1]!, keys[4 * row + 2]!, keys[4 * row + 3]!);
		}
		if (width <= 8) return (state, row) => (state as WordTable).add(keys[2 * row]!, keys[2 * row + 1]!);
		const bytes = new Uint8Array(keys.buffer, keys.byteOffset, keys.byteLength);
		return (state, row) => (state as BytesTable).add(bytes, row * width, (row + 1) * width);
	}

	merge(state: ExactSet, other: ExactSet): void {
		if (state instanceof HashKeyTable) state.merge(other as HashKeyTable);
		else if (state instanceof WordTable) state.addAll(other as WordTable);
		else state.addAll(other as BytesTable);
	}

	size(state: ExactSet): number {
		return state.size;
	}

	serialize(state: ExactSet, output: ByteWriter): void {
		if (state instanceof WordTable) state.write(output, this.width);
		else state.write(output);
	}

	deserialize(input: ByteReader): ExactSet {
		const state = this.create();
		return state instanceof WordTable ? state.read(input, this.width) : state.read(input);
	}

	override clone(state: ExactSet): ExactSet {
		return state.clone();
	}

	override createGroups(): GroupedStates<ExactSet> {
		return this.width <= 8 ? new ExactGroups(this) : super.createGroups();
	}
}

/** Sets of hashes and of numbers with up to 64 bits. */
class ExactGroups extends BoundStates<ExactSet> {
	override addToOne(group: number, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		if (delta) super.addToOne(group, args, start, end, delta);
		else if (start < end)
			(this.states[group] as WordTable | HashKeyTable).addRows((this.aggregate as ExactFunction).keys(args), start, end);
	}
}

/** Counts of up to 255 values and the values themselves, or hashes of them. */
interface UpToState {
	count: number;
	/** Some words for each value. */
	readonly words: Int32Array;
}

/** `unique_up_to`: counts up to a limit, and one more if there are more values. */
class UpToFunction extends HashedFunction<UpToState> {
	readonly #limit: number;
	/** The bytes of a value in a state. */
	readonly #width: number;
	/** How many words of a value are kept: 2 or 4. */
	readonly #step: number;

	constructor(argumentTypes: readonly DataType[], parameters: readonly Value[], limit: number) {
		super("unique_up_to", argumentTypes, parameters);
		this.#limit = limit;
		const { shape } = this;
		const isWhole = shape.kind === "uuid" || argumentTypes[0]!.id === "int128";
		this.#width = isWhole ? 16 : shape.kind === "number" && shape.width < 8 ? shape.width : 8;
		this.#step = isWhole ? 4 : 2;
	}

	protected makeKeys(args: readonly Column[]): Int32Array {
		const { shape } = this;
		const column = args[0]!;
		if (this.#step === 4) return wideWords(column);
		if (shape.kind === "number") return shape.width > 8 ? wideSipHashes(column) : numberWords(column, false);
		return shape.kind === "text" ? cityHashes(column) : valueWords(args, this.argumentTypes, shape);
	}

	create(): UpToState {
		return { count: 0, words: new Int32Array(this.#limit * this.#step) };
	}

	/** Whether two values are the same number; nan is not, and -0 is 0. */
	#sameFloat(a: Int32Array, i: number, b: Int32Array, k: number): boolean {
		const single = this.#width === 4;
		const low = a[i]! === b[k]!;
		const top = a[i + 1]! === b[k + 1]!;
		const [first, rest] = single ? [a[i]!, 0] : [a[i + 1]!, a[i]!];
		const size = first & 0x7fffffff;
		const infinity = single ? 0x7f800000 : 0x7ff00000;
		if (size > infinity || (size === infinity && rest !== 0)) return false;
		if (low && top) return true;
		return size === 0 && rest === 0 && ((single ? b[k]! : b[k + 1]!) & 0x7fffffff) === 0 && (single || b[k]! === 0);
	}

	#insert(state: UpToState, keys: Int32Array, at: number): void {
		const { count, words } = state;
		const step = this.#step;
		if (count > this.#limit) return;
		const isFloat = this.shape.kind === "number" && this.shape.float;
		for (let i = 0; i < count; i++) {
			const own = i * step;
			if (isFloat) {
				if (this.#sameFloat(words, own, keys, at)) return;
			} else if (words[own] === keys[at] && words[own + 1] === keys[at + 1]) {
				if (step === 2 || (words[own + 2] === keys[at + 2] && words[own + 3] === keys[at + 3])) return;
			}
		}
		if (count < this.#limit) for (let i = 0; i < step; i++) words[count * step + i] = keys[at + i]!;
		state.count++;
	}

	bind(args: readonly Column[]): RowStep<UpToState> {
		const keys = this.keys(args);
		const step = this.#step;
		return (state, row) => this.#insert(state, keys, row * step);
	}

	merge(state: UpToState, other: UpToState): void {
		if (state.count > this.#limit) return;
		if (other.count > this.#limit) state.count = other.count;
		else for (let i = 0; i < other.count; i++) this.#insert(state, other.words, i * this.#step);
	}

	size({ count }: UpToState): number {
		return count;
	}

	serialize({ count, words }: UpToState, output: ByteWriter): void {
		output.u8(count);
		if (count > this.#limit) return;
		for (let i = 0; i < count; i++) {
			for (let at = i * this.#step; at < (i + 1) * this.#step; at += 2)
				writeWords(output, words[at]!, words[at + 1]!, Math.min(this.#width, 8));
		}
	}

	deserialize(input: ByteReader): UpToState {
		const state = this.create();
		state.count = input.u8();
		if (state.count > this.#limit) return state;
		const width = this.#width;
		for (let at = 0; at < state.count * this.#step; at += 2) {
			state.words[at] = width === 1 ? input.u8() : width === 2 ? input.u16() : input.i32();
			if (width >= 8) state.words[at + 1] = input.i32();
		}
		return state;
	}

	override clone({ count, words }: UpToState): UpToState {
		return { count, words: words.slice() };
	}
}

/** Values with how often they came, for changelogs. Proton gives them in the order of a hash table that starts at a random place. */
type Counts = Map<unknown, KeyCount>;

interface KeyCount {
	readonly words: Int32Array;
	count: number;
}

/** For a block in one group Proton looks only at the first row to see whether all rows come or go. */
class RetractableUniqueStates extends BoundStates<Counts> {
	override addToOne(group: number, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		if (delta && start < end) super.addToOne(group, args, start, end, new Int8Array(end).fill(delta[start] === 1 ? 1 : -1));
		else super.addToOne(group, args, start, end);
	}
}

/** `__unique_retract` and `__unique_exact_retract`. The last argument tells whether a row comes or goes. */
class RetractableUniqueFunction extends HashedFunction<Counts> {
	readonly #isExact: boolean;
	/** Words and bytes of a key. */
	readonly #step: number;
	readonly #width: number;

	constructor(name: "unique" | "unique_exact", argumentTypes: readonly DataType[]) {
		super(name, argumentTypes);
		this.#isExact = name === "unique_exact";
		const { shape } = this;
		const width = !this.#isExact ? 8 : shape.kind === "number" ? shape.width : 16;
		this.#width = width;
		this.#step = Math.max(2, width / 4);
	}

	protected override shapeTypes(): readonly DataType[] {
		const valueTypes = this.argumentTypes.slice(0, -1);
		const [type] = valueTypes;
		return valueTypes.length === 1 && type instanceof TupleType ? [new TupleType(type.elements.slice(0, -1))] : valueTypes;
	}

	/** Proton leaves out the last value of a tuple, in place of the change. */
	protected makeKeys(args: readonly Column[]): Int32Array {
		const isTuple = this.shape.kind === "row" && this.shape.tuple;
		const shape: Shape = isTuple ? { kind: "row", tuple: true, sip: true } : this.shape;
		const values = args.slice(0, -1);
		if (isTuple) values[0] = new ColumnTuple((values[0] as ColumnTuple).elements.slice(0, -1), values[0]!.size);
		const valueTypes = this.shapeTypes();
		if (!this.#isExact) return valueWords(values, valueTypes, shape);
		if (shape.kind === "number") return shape.width > 8 ? wideWords(values[0]!) : numberWords(values[0]!, false);
		if (shape.kind === "uuid") return wideWords(values[0]!);
		return shape.kind === "text" ? textSipHashes(values[0]!) : exactRowHashes(values, valueTypes, shape);
	}

	#keyOf(words: Int32Array): unknown {
		if (words.length === 2) {
			if (this.#isExact && this.shape.kind === "number" && this.shape.float) {
				// a nan is not the same as any other
				const bits = this.shape.width === 4 ? words[0]! : words[1]!;
				const infinity = this.shape.width === 4 ? 0x7f800000 : 0x7ff00000;
				const size = bits & 0x7fffffff;
				if (size > infinity || (size === infinity && this.shape.width === 8 && words[0] !== 0)) return words;
			}
			return words[1] === 0 ? words[0]! : joinWords(words[0]!, words[1]!);
		}
		let key = 0n;
		for (let i = words.length - 2; i >= 0; i -= 2) key = (key << 64n) | joinWords(words[i]!, words[i + 1]!);
		return key;
	}

	create(): Counts {
		return new Map();
	}

	bind(args: readonly Column[]): RowStep<Counts> {
		const keys = this.keys(args);
		const step = this.#step;
		return (state, row) => this.#insert(state, keys.slice(row * step, (row + 1) * step));
	}

	override createGroups(): GroupedStates<Counts> {
		return new RetractableUniqueStates(this);
	}

	#insert(state: Counts, words: Int32Array): void {
		const key = this.#keyOf(words);
		const known = state.get(key);
		if (known) known.count++;
		else state.set(key, { words, count: 1 });
	}

	override bindNegate(args: readonly Column[]): RowStep<Counts> {
		const keys = this.keys(args);
		const step = this.#step;
		return (state, row) => {
			const key = this.#keyOf(keys.slice(row * step, (row + 1) * step));
			const known = state.get(key);
			if (known && --known.count === 0) state.delete(key);
		};
	}

	merge(state: Counts, other: Counts): void {
		const wasEmpty = state.size === 0;
		for (const [key, { words, count }] of other) {
			const known = state.get(key);
			if (known) known.count += count;
			// Proton counts values that are new here only once
			else state.set(key, { words, count: wasEmpty ? count : 1 });
		}
	}

	size(state: Counts): number {
		return state.size;
	}

	serialize(state: Counts, output: ByteWriter): void {
		output.varUInt(state.size);
		for (const { words, count } of state.values()) {
			for (let i = 0; i < words.length; i += 2) writeWords(output, words[i]!, words[i + 1]!, Math.min(this.#width, 8));
			output.u32(count);
		}
	}

	/** Proton does not take over the counts. */
	deserialize(input: ByteReader): Counts {
		const state: Counts = new Map();
		const size = input.varUInt();
		if (size > 65536) throw new DbError("POCO_EXCEPTION", "Cannot read UniquesHashSet: too large size_degree.");
		const width = this.#width;
		for (let k = 0; k < size; k++) {
			const words = new Int32Array(this.#step);
			for (let i = 0; i < words.length; i += 2) {
				words[i] = width === 1 ? input.u8() : width === 2 ? input.u16() : input.i32();
				if (width >= 8) words[i + 1] = input.i32();
			}
			input.u32();
			this.#insert(state, words);
		}
		return state;
	}

	override clone(state: Counts): Counts {
		const copy: Counts = new Map();
		this.merge(copy, state);
		return copy;
	}
}

function someArguments(name: string, count: number, least = 1): void {
	if (count < least) wrongCount(`Incorrect number of arguments for aggregate function ${name}`);
}

/** The parameter that some of these functions may have, as a number. */
function optionalParameter({ name, parameters }: Call, byDefault: number): number {
	if (parameters.length === 0) return byDefault;
	if (parameters.length !== 1) wrongCount(`Aggregate function ${name} requires one parameter or less.`);
	return unsignedParameter(parameters[0]);
}

export function registerUnique(): void {
	const options = { defaultWhenEmpty: true };
	const define = (name: string, aliases: string | undefined, make: (types: readonly DataType[]) => HashedFunction<never>) =>
		defineAggregate(
			name,
			(call) => {
				noParameters(call);
				someArguments(call.name, call.types.length);
				return make(call.types);
			},
			{ ...options, ...(aliases ? { aliases } : {}) },
		);
	define("unique", "uniq", (types) => new UniqueFunction(types) as unknown as HashedFunction<never>);
	define("unique_exact", "uniq_exact", (types) => new ExactFunction(types) as unknown as HashedFunction<never>);
	define("unique_hll12", "uniq_hll12", (types) => new HyperLogLogFunction(types) as unknown as HashedFunction<never>);
	for (const name of ["unique_combined", "unique_combined64"]) {
		defineAggregate(name, (call) => {
			const precision = optionalParameter(call, 17);
			if (precision > 20 || precision < 12)
				fail("ARGUMENT_OUT_OF_BOUND", `Parameter for aggregate function ${call.name} is out of range: [12, 20].`);
			someArguments(call.name, call.types.length);
			return new CombinedFunction(name, call.types, call.parameters, precision);
		});
	}
	defineAggregate(
		"unique_up_to",
		(call) => {
			const limit = optionalParameter(call, 5);
			if (limit > 100) fail("ARGUMENT_OUT_OF_BOUND", `Too large parameter for aggregate function ${call.name}. Maximum: 100`);
			someArguments(call.name, call.types.length);
			return new UpToFunction(call.types, call.parameters, limit);
		},
		options,
	);
	for (const name of ["unique", "unique_exact"] as const) {
		defineAggregate(
			`__${name}_retract`,
			(call) => {
				noParameters(call);
				someArguments(call.name, call.types.length, 2);
				return new RetractableUniqueFunction(name, call.types);
			},
			options,
		);
	}
}
