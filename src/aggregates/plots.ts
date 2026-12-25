/** `histogram` and `sparkbar` */
import { type ArrayBuilder, type Column, type ColumnBuilder, ColumnWide, type TupleBuilder, type Value } from "../columns/index.ts";
import { encodeUtf8 } from "../common/bstr.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { fail } from "../common/errors.ts";
import { type Order, unstableSort } from "../processors/sort/unstable.ts";
import { ArrayType, type DataType, TupleType, types } from "../types/index.ts";
import { plainRows } from "./arena-values.ts";
import { BytesTable, columnWords, wideHash, WordTable, writeWords } from "./hash-tables.ts";
import { popHeap, pushHeap } from "./libcxx.ts";
import { floatReader, numericWidth } from "./numbers.ts";
import {
	BoundAggregate,
	type Call,
	defineAggregate,
	getUnsigned,
	illegalType,
	isIntegerParameter,
	oneArgument,
	parameterKind,
	plainParameter,
	type RowStep,
	twoArguments,
	wrongCount,
} from "./support.ts";
import {
	type NumberKind,
	type NumberValue,
	numberKindOf,
	numberValues,
	readNumber,
	toFloat,
	wrapperOf,
	writeNumber,
} from "./value-list.ts";

const MAX_BINS = 250;

/** Points in order after each compression; between them new ones come at the end. */
interface Histogram {
	size: number;
	lower: number;
	upper: number;
	readonly means: Float64Array;
	readonly weights: Float64Array;
}

/** `histogram(bins)(x)`, which joins the nearest points until few enough are left. */
class HistogramFunction extends BoundAggregate<Histogram> {
	readonly resultType = new ArrayType(new TupleType([types.float64, types.float64, types.float64]));
	readonly #bins: number;

	constructor(call: Call) {
		const { name, types: argumentTypes, parameters } = call;
		super(name, argumentTypes, parameters);
		if (parameters.length !== 1) wrongCount(`Function ${name} requires single parameter: bins count`);
		const [bins] = parameters as [Value];
		if (!isIntegerParameter(bins) || bins < 0) fail("UNSUPPORTED_PARAMETER", "Invalid type for bins count");
		this.#bins = Number(BigInt.asUintN(32, BigInt(bins)));
		if (this.#bins > MAX_BINS) fail("PARAMETER_OUT_OF_BOUND", `Unsupported bins count. Should not be greater than ${MAX_BINS}`);
		if (this.#bins === 0) fail("BAD_ARGUMENTS", "Bin count should be positive");
		const type = oneArgument(call);
		if (numericWidth(type) === 0) illegalType(`Illegal type ${type.name} of argument for aggregate function ${name}`);
	}

	create(): Histogram {
		const places = 2 * this.#bins;
		return {
			size: 0,
			lower: Number.MAX_VALUE,
			upper: -Number.MAX_VALUE,
			means: new Float64Array(places),
			weights: new Float64Array(places),
		};
	}

	bind(args: readonly Column[]): RowStep<Histogram> {
		const read = floatReader(this.argumentTypes[0]!, args[0]!);
		return (state, row) => this.#add(state, read(row), 1);
	}

	#add(state: Histogram, value: number, weight: number): void {
		if (!Number.isFinite(value)) fail("INCORRECT_DATA", "Invalid value (inf or nan) for aggregation by 'histogram' function");
		state.means[state.size] = value;
		state.weights[state.size++] = weight;
		if (value < state.lower) state.lower = value;
		if (value > state.upper) state.upper = value;
		if (state.size >= 2 * this.#bins) this.#compress(state);
	}

	#compress(state: Histogram): void {
		const { size } = state;
		sortPoints(state);
		if (size <= this.#bins) return;
		const { means, weights } = state;
		// neighbours in a ring that has one empty place between its ends
		const previous = Int32Array.from({ length: size + 1 }, (_, i) => (i === 0 ? size : i - 1));
		const next = Int32Array.from({ length: size + 1 }, (_, i) => (i === size ? 0 : i + 1));
		const active = new Uint8Array(size + 1).fill(1, 0, size);
		const distance = (i: number) => means[next[i]!]! - means[i]!;
		type Item = readonly [distance: number, index: number];
		const isLater = (a: Item, b: Item) => b[0] < a[0] || (!(a[0] < b[0]) && b[1] < a[1]);
		const queue: Item[] = [];
		const push = (i: number) => {
			queue.push([distance(i), i]);
			pushHeap(queue, isLater);
		};
		for (let i = 0; i + 1 < size; i++) push(i);
		let left = size;
		while (left > this.#bins && queue.length > 0) {
			popHeap(queue, isLater);
			const [least, i] = queue.pop()!;
			const right = next[i]!;
			if (active[i] === 0 || active[right] === 0 || distance(i) > least) continue;
			join(state, i, right);
			const after = next[right]!;
			previous[after] = i;
			next[i] = after;
			active[right] = 0;
			if (active[after] !== 0) push(i);
			if (active[previous[i]!] !== 0) push(previous[i]!);
			left--;
		}
		let at = 0;
		for (let i = 0; i < size; i++) {
			if (active[i] === 0) continue;
			means[at] = means[i]!;
			weights[at++] = weights[i]!;
		}
		state.size = left;
	}

	merge(state: Histogram, other: Histogram): void {
		if (other.lower < state.lower) state.lower = other.lower;
		if (other.upper > state.upper) state.upper = other.upper;
		for (let i = 0; i < other.size; i++) this.#add(state, other.means[i]!, other.weights[i]!);
	}

	result(state: Histogram, output: ColumnBuilder): void {
		this.#compress(state);
		joinEqual(state);
		const { size, means, weights, lower, upper } = state;
		const array = output as ArrayBuilder;
		const tuple = array.data as TupleBuilder;
		const last = size - 1;
		for (let i = 0; i < size; i++) {
			const mean = means[i]!;
			const weight = weights[i]!;
			const before = i === 0 ? weight : (weights[i - 1]! + weight * 3) / 4;
			const after = i === last ? weight : (weights[i + 1]! + weight * 3) / 4;
			tuple.append([i === 0 ? lower : (mean + means[i - 1]!) / 2, i === last ? upper : (mean + means[i + 1]!) / 2, (before + after) / 2]);
		}
		array.commit();
	}

	serialize({ size, lower, upper, means, weights }: Histogram, output: ByteWriter): void {
		output.f64(lower);
		output.f64(upper);
		output.varUInt(size);
		for (let i = 0; i < size; i++) {
			output.f64(means[i]!);
			output.f64(weights[i]!);
		}
	}

	deserialize(input: ByteReader): Histogram {
		const state = this.create();
		state.lower = input.f64();
		state.upper = input.f64();
		state.size = Number(BigInt.asUintN(32, input.varUInt64()));
		if (state.size > 2 * this.#bins) fail("TOO_LARGE_ARRAY_SIZE", "Too many bins");
		for (let i = 0; i < state.size; i++) {
			state.means[i] = input.f64();
			state.weights[i] = input.f64();
		}
		return state;
	}
}

function sortPoints({ size, means, weights }: Histogram): void {
	const order: Order = Uint32Array.from({ length: size }, (_, i) => i);
	unstableSort(order, 0, size, (a, b) => means[a]! < means[b]!);
	const sortedMeans = Float64Array.from(order, (i) => means[i]!);
	const sortedWeights = Float64Array.from(order, (i) => weights[i]!);
	means.set(sortedMeans);
	weights.set(sortedWeights);
}

/** Moves the point `i` to where it stands for both points. */
function join({ means, weights }: Histogram, i: number, other: number): void {
	const weight = weights[other]! + weights[i]!;
	means[i]! += (weights[other]! * (means[other]! - means[i]!)) / weight;
	weights[i] = weight;
}

/** Joins points that only differ in their last digits. */
function joinEqual(state: Histogram): void {
	const { size, means, weights } = state;
	if (size === 0) return;
	let left = 0;
	for (let right = 1; right < size; right++) {
		if (means[left]! + 10 * (means[left]! + means[right]!) * Number.EPSILON >= means[right]!) join(state, left, right);
		else {
			left++;
			means[left] = means[right]!;
			weights[left] = weights[right]!;
		}
	}
	state.size = left + 1;
}

const BARS = [..."▁▂▃▄▅▆▇█"].map(encodeUtf8);

function barOf(height: number): string {
	return height >= 1 && height <= 8 ? BARS[Math.trunc(height) - 1]! : " ";
}

/** `std::round`: halves go away from zero. */
function round(value: number): number {
	const whole = Math.trunc(value);
	return Math.abs(value - whole) >= 0.5 ? whole + Math.sign(value) : whole;
}

interface Points {
	/** Both have the number of each key: one is for up to 64 bits, and the other for more. */
	readonly words: WordTable;
	readonly bytes: BytesTable;
	/** The sums of the points of each key. */
	readonly sums: NumberValue[];
	minX: bigint;
	maxX: bigint;
	minY: NumberValue;
	maxY: NumberValue;
}

function limitsOf(kind: NumberKind): [NumberValue, NumberValue] {
	if (kind === "f64") return [-Number.MAX_VALUE, Number.MAX_VALUE];
	if (kind === "f32") return [-3.4028234663852886e38, 3.4028234663852886e38];
	const bits = BigInt(kind.slice(1));
	const [least, most] = kind.startsWith("u") ? [0n, 2n ** bits - 1n] : [-(2n ** (bits - 1n)), 2n ** (bits - 1n) - 1n];
	return bits < 64 ? [Number(least), Number(most)] : [least, most];
}

/** `sparkbar(width[, min_x, max_x])(x, y)`, which draws a line of bars. */
class SparkbarFunction extends BoundAggregate<Points> {
	readonly resultType = types.string;
	readonly #width: number;
	readonly #range: readonly [bigint, bigint] | undefined;
	readonly #xWidth: number;
	readonly #xKind: NumberKind;
	readonly #yKind: NumberKind;
	readonly #cut: (value: NumberValue) => NumberValue;

	constructor({ name, types: argumentTypes, parameters }: Call, xWidth: number) {
		super(name, argumentTypes, parameters);
		this.#width = Number(getUnsigned(parameters[0]!));
		this.#xWidth = xWidth;
		this.#xKind = `u${8 * xWidth}` as NumberKind;
		this.#yKind = numberKindOf(argumentTypes[1]!);
		this.#cut = wrapperOf(this.#yKind);
		if (parameters.length === 3) {
			const [from, to] = parameters.slice(1).map((value) => BigInt.asUintN(8 * xWidth, BigInt(plainParameter(value) as number)));
			this.#range = [from!, to!];
		}
	}

	create(): Points {
		const [least, most] = limitsOf(this.#yKind);
		const wide = this.#xWidth > 8;
		return {
			words: new WordTable(8, "intHash64", true),
			bytes: new BytesTable(wide ? 8 : 0, wideHash(this.#xWidth as 16 | 32, false), this.#xWidth),
			sums: [],
			minX: BigInt(limitsOf(this.#xKind)[1]),
			maxX: 0n,
			minY: most,
			maxY: least,
		};
	}

	/** Adds to the sum of the key with this number, which may be a new one. */
	#addSum({ sums }: Points, number: number, y: NumberValue): void {
		if (number === sums.length) sums.push(y);
		else sums[number] = this.#cut(((sums[number] as number) + (y as number)) as NumberValue);
	}

	#addPoint(state: Points, number: number, x: bigint, y: NumberValue): void {
		this.#addSum(state, number, y);
		widen(state, x, x, y, y);
	}

	bind(args: readonly Column[]): RowStep<Points> {
		const [xs, ys] = args as [Column, Column];
		const valueOf = numberValues(ys, this.#yKind);
		const [from, to] = this.#range ?? [0n, BigInt(limitsOf(this.#xKind)[1])];
		if (xs instanceof ColumnWide) {
			const rows = plainRows(xs);
			return (state, row) => {
				const x = xs.get(row) as bigint;
				if (x < from || x > to) return;
				rows.load(row);
				this.#addPoint(state, state.bytes.number(rows.bytes, rows.start, rows.end), x, valueOf(row));
			};
		}
		const { words, wide } = columnWords(xs);
		return (state, row) => {
			const low = wide ? words[2 * row]! : words[row]!;
			const top = wide ? words[2 * row + 1]! : 0;
			const x = (BigInt(top >>> 0) << 32n) | BigInt(low >>> 0);
			if (x >= from && x <= to) this.#addPoint(state, state.words.number(low, top), x, valueOf(row));
		};
	}

	/** Calls `take` for each point in the order of the table. */
	#each({ words, bytes, sums }: Points, take: (x: bigint, y: NumberValue, write: (output: ByteWriter) => void) => void): void {
		if (this.#xWidth <= 8) {
			words.each((low, top, number) => {
				const x = (BigInt(top >>> 0) << 32n) | BigInt(low >>> 0);
				take(x, sums[number]!, (output) => writeWords(output, low, top, this.#xWidth));
			});
			return;
		}
		for (const number of bytes.order()) {
			const key = bytes.key(number);
			let x = 0n;
			for (let i = key.length - 1; i >= 0; i--) x = (x << 8n) | BigInt(key[i]!);
			take(x, sums[number]!, (output) => output.append(key));
		}
	}

	merge(state: Points, other: Points): void {
		if (other.sums.length === 0) return;
		if (this.#xWidth <= 8) {
			other.words.each((low, top, number) => this.#addSum(state, state.words.number(low, top), other.sums[number]!));
		} else for (const number of other.bytes.order()) this.#addSum(state, state.bytes.number(other.bytes.key(number)), other.sums[number]!);
		widen(state, other.minX, other.maxX, other.minY, other.maxY);
	}

	serialize(state: Points, output: ByteWriter): void {
		writeNumber(this.#xKind, this.#xOf(state.minX), output);
		writeNumber(this.#xKind, this.#xOf(state.maxX), output);
		writeNumber(this.#yKind, state.minY, output);
		writeNumber(this.#yKind, state.maxY, output);
		output.varUInt(state.sums.length);
		this.#each(state, (_x, y, writeKey) => {
			writeKey(output);
			writeNumber(this.#yKind, y, output);
		});
	}

	#xOf(x: bigint): NumberValue {
		return this.#xWidth < 8 ? Number(x) : x;
	}

	deserialize(input: ByteReader): Points {
		const state = this.create();
		state.minX = BigInt(readNumber(this.#xKind, input));
		state.maxX = BigInt(readNumber(this.#xKind, input));
		state.minY = readNumber(this.#yKind, input);
		state.maxY = readNumber(this.#yKind, input);
		for (let count = input.varUInt(); count > 0; count--) {
			let number: number;
			if (this.#xWidth > 8) number = state.bytes.number(input.take(this.#xWidth));
			else {
				const x = BigInt(readNumber(this.#xKind, input));
				number = state.words.number(Number(BigInt.asIntN(32, x)), Number(BigInt.asIntN(32, x >> 32n)));
			}
			this.#addSum(state, number, readNumber(this.#yKind, input));
		}
		return state;
	}

	override clone(state: Points): Points {
		return { ...state, words: state.words.clone(), bytes: state.bytes.clone(), sums: state.sums.slice() };
	}

	result(state: Points, output: ColumnBuilder): void {
		output.append(this.#render(state));
	}

	#render(state: Points): string {
		const width = this.#width;
		if (state.sums.length === 0 || width === 0) return "";
		const [from, to] = this.#range ?? [state.minX, state.maxX];
		const last = BigInt.asUintN(64, to - from);
		const points: Point[] = [];
		this.#each(state, (x, y) => {
			const place = BigInt.asUintN(8 * this.#xWidth, x - from);
			if (place <= last) points.push({ place: Number(place), y });
			// the end of the last bucket is behind the last place, and may be the first one again
			if (place === BigInt.asUintN(8 * this.#xWidth, last + 1n)) points.push({ place: Number(last) + 1, y });
		});
		points.sort((a, b) => a.place - b.place);
		const count = Number(BigInt.asUintN(64, last + 1n));
		return count <= width ? this.#renderPlaces(state, points, Number(last)) : renderBuckets(points, count, width);
	}

	/** One bar for each place. */
	#renderPlaces({ minY, maxY }: Points, points: readonly Point[], last: number): string {
		// integers with 32 bits and more wrap around when they are subtracted
		const cut = /^[ui](8|16)$/.test(this.#yKind) ? (value: NumberValue) => value : this.#cut;
		const difference = (a: NumberValue, b: NumberValue) => toFloat(cut(((a as number) - (b as number)) as NumberValue));
		const range = difference(maxY, minY);
		let text = "";
		let next = 0;
		for (const { place, y } of points) {
			if (place > last) break;
			text += " ".repeat(place - next);
			text += barOf(range === 0 ? 1 : round((difference(y, minY) / range) * 7) + 1);
			next = place + 1;
		}
		return text + " ".repeat(last + 1 - next);
	}
}

interface Point {
	/** The distance from the start. */
	readonly place: number;
	readonly y: NumberValue;
}

/** A bar for the average of each bucket, where a point at the end of a bucket is divided between it and the next one. */
function renderBuckets(points: readonly Point[], count: number, width: number): string {
	const size = count / width;
	const averages: (number | undefined)[] = [];
	let least: number | undefined;
	let most: number | undefined;
	let sum: number | undefined;
	let at = 0;
	for (let bucket = 1; ; bucket++) {
		const bound = bucket * size;
		const place = Math.floor(bound);
		if (place > count) break;
		for (; at < points.length && points[at]!.place < place; at++) sum = (sum ?? 0) + toFloat(points[at]!.y);
		const y = points[at]?.place === place ? toFloat(points[at++]!.y) : undefined;
		const part = bound - place;
		if (y !== undefined && part > 0) sum = (sum ?? 0) + y * part;
		if (sum === undefined) averages.push(undefined);
		else {
			const average = sum / size;
			averages.push(average);
			if (least === undefined || average < least) least = average;
			if (most === undefined || average > most) most = average;
		}
		sum = y === undefined ? undefined : (1 - part) * y;
	}
	if (least === undefined || most === undefined) return "";
	const range = most - least;
	const heightOf = (average: number) => (range === 0 ? 1 : round(((average - least) / range) * 7) + 1);
	return averages.map((average) => barOf(average === undefined ? 0 : heightOf(average))).join("");
}

/** Takes other limits in, as `std::min` and `std::max` do with nan. */
function widen(state: Points, minX: bigint, maxX: bigint, minY: NumberValue, maxY: NumberValue): void {
	if (minX < state.minX) state.minX = minX;
	if (maxX > state.maxX) state.maxX = maxX;
	if (!(state.minY < minY)) state.minY = minY;
	if (!(maxY < state.maxY)) state.maxY = maxY;
}

/** The width of what a type of points in x is stored as, if it can be one. */
const widthsOfX: Readonly<Record<string, number>> = {
	uint8: 1,
	bool: 1,
	uint16: 2,
	date: 2,
	uint32: 4,
	datetime: 4,
	uint64: 8,
	uint128: 16,
	uint256: 32,
};

/** The kind of the default value of a type as parameters have it. */
function kindOfDefault(type: DataType): string {
	if (/^(int(8|16|32|64)|enum.*|date32)$/.test(type.id)) return "int64";
	if (/^float/.test(type.id)) return "float64";
	if (/^u?int(128|256)$/.test(type.id)) return type.id;
	if (/string$/.test(type.id)) return "string";
	return (widthsOfX[type.id] ?? 0) > 0 ? "uint64" : type.id;
}

function makeSparkbar(call: Call): SparkbarFunction {
	const [x, y] = twoArguments(call);
	const { name, parameters } = call;
	if (parameters.length !== 1 && parameters.length !== 3) wrongCount(`The number of params does not match for aggregate function ${name}`);
	if (parameters.slice(1).some((value) => parameterKind(value) !== kindOfDefault(x))) {
		illegalType(`The second and third parameters are not the same type as the first arguments for aggregate function ${name}`);
	}
	if (numericWidth(y) === 0 || y.id.startsWith("enum"))
		illegalType(`The second argument type must be numeric for aggregate function ${name}`);
	const width = widthsOfX[x.id];
	if (!width) illegalType(`The first argument type must be uint or date or datetime for aggregate function ${name}`);
	return new SparkbarFunction(call, width!);
}

export function registerPlots(): void {
	defineAggregate("histogram", (call) => new HistogramFunction(call));
	defineAggregate("sparkbar", makeSparkbar);
}
