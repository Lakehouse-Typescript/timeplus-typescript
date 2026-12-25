import type { Value } from "../../columns/index.ts";
import { ByteWriter } from "../../common/bytes.ts";
import { formatFloat, quoteString } from "../../parser/quoting.ts";
import { writeDecimal } from "../../serialization/write-text.ts";
import {
	type DataType,
	isArray,
	isDateTime64,
	isDecimal,
	isLowCardinality,
	isMap,
	isNullable,
	isTuple,
	removeLowCardinality,
	removeNullable,
} from "../../types/index.ts";

/** The kinds of values that Proton knows in places where a type is not at hand, with the numbers that go into hashes. */
export const fieldKinds = {
	null: 0,
	uint64: 1,
	int64: 2,
	float64: 3,
	uint128: 4,
	int128: 5,
	string: 16,
	array: 17,
	tuple: 18,
	decimal32: 19,
	decimal64: 20,
	decimal128: 21,
	aggregate_state: 22,
	decimal256: 23,
	uint256: 24,
	int256: 25,
	map: 26,
	uuid: 27,
	bool: 28,
	object: 29,
	ipv4: 30,
	ipv6: 31,
	custom: 32,
} as const;
export type FieldKind = keyof typeof fieldKinds;

const kindOfType: Partial<Record<DataType["id"], FieldKind>> = {
	uint8: "uint64",
	uint16: "uint64",
	uint32: "uint64",
	uint64: "uint64",
	bool: "uint64",
	date: "uint64",
	datetime: "uint64",
	int8: "int64",
	int16: "int64",
	int32: "int64",
	int64: "int64",
	date32: "int64",
	enum8: "int64",
	enum16: "int64",
	interval: "int64",
	float32: "float64",
	float64: "float64",
	uint128: "uint128",
	uint256: "uint256",
	int128: "int128",
	int256: "int256",
	decimal32: "decimal32",
	decimal64: "decimal64",
	datetime64: "decimal64",
	decimal128: "decimal128",
	decimal256: "decimal256",
	string: "string",
	fixed_string: "string",
	uuid: "uuid",
	ipv4: "ipv4",
	ipv6: "ipv6",
	array: "array",
	tuple: "tuple",
	map: "map",
	json: "object",
	aggregate_function: "aggregate_state",
};

/** The kind of the values of a type that are not null. */
export function fieldKind(type: DataType): FieldKind {
	return kindOfType[removeNullable(removeLowCardinality(type)).id] ?? "null";
}

/** Marks infinities, which are not values: strings are byte strings and never symbols. */
export const NEGATIVE: unique symbol = Symbol("-inf");
export const POSITIVE: unique symbol = Symbol("+inf");
/** A value, or something beyond all values. */
export type Bound = Value | typeof NEGATIVE | typeof POSITIVE;

export const isValue = (bound: Bound): bound is Value => typeof bound !== "symbol";

/** Null in keys stands for the greatest value. */
export const toBound = (value: Value): Bound => (value === null ? POSITIVE : value);

/** Compares two values of one type; 0 if one of them is nan. */
export function compareValues(a: Value, b: Value): number {
	if (a === b) return 0;
	if (Array.isArray(a) && Array.isArray(b)) {
		const length = Math.min(a.length, b.length);
		for (let i = 0; i < length; i++) {
			const order = compareBounds(a[i]!, b[i]!);
			if (order !== 0) return order;
		}
		return a.length - b.length;
	}
	if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
	return a < b ? -1 : a > b ? 1 : 0;
}

export function compareBounds(a: Bound, b: Bound): number {
	if (a === b) return 0;
	if (a === NEGATIVE || b === POSITIVE) return -1;
	if (a === POSITIVE || b === NEGATIVE) return 1;
	return compareValues(a as Value, b as Value);
}

const isNan = (bound: Bound): boolean => typeof bound === "number" && Number.isNaN(bound);
export const boundLess = (a: Bound, b: Bound): boolean => compareBounds(a, b) < 0;
export const boundEquals = (a: Bound, b: Bound): boolean => compareBounds(a, b) === 0 && !isNan(a) && !isNan(b);

/** A value as it stands in descriptions of conditions, and in names. */
export function printValue(value: Bound, type: DataType): string {
	if (value === NEGATIVE) return "-inf";
	if (value === POSITIVE) return "+inf";
	if (value === null) return "NULL";
	if (isNullable(type) || isLowCardinality(type)) return printValue(value, type.nested);
	if (isArray(type)) return `[${(value as Value[]).map((element) => printValue(element, type.nested)).join(", ")}]`;
	if (isTuple(type)) {
		const elements = (value as Value[]).map((element, i) => printValue(element, type.elements[i]!));
		return `${elements.length > 1 ? "" : "tuple"}(${elements.join(", ")})`;
	}
	if (isMap(type)) {
		const pairs = (value as [Value, Value][]).map(([key, inner]) => `(${printValue(key, type.key)}, ${printValue(inner, type.value)})`);
		return `(${pairs.join(", ")})`;
	}
	if (isDecimal(type) || isDateTime64(type)) {
		const text = new ByteWriter(32);
		writeDecimal(text, BigInt(value as number | bigint), type.scale, false);
		return `'${text}'`;
	}
	switch (type.id) {
		case "float32":
		case "float64":
			return formatFloat(value as number);
		case "uuid":
			return `'${(((value as bigint) & 0xffffffffffffffffn) * 2n ** 64n + ((value as bigint) >> 64n))
				.toString(16)
				.padStart(32, "0")
				.replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-")}'`;
		case "ipv4":
			return `'${[24, 16, 8, 0].map((shift) => ((value as number) >>> shift) & 255).join(".")}'`;
		case "ipv6":
			return `'${printIpv6(value as string)}'`;
		case "bool":
			return String(Number(value));
	}
	return typeof value === "string" ? quoteString(value) : String(value);
}

/** 16 bytes as the usual text, with `::` in place of the longest run of zeros. */
function printIpv6(bytes: string): string {
	const words = Array.from({ length: 8 }, (_, i) => (bytes.charCodeAt(2 * i) << 8) | bytes.charCodeAt(2 * i + 1));
	let best = -1;
	let bestLength = 1;
	for (let i = 0; i < 8; i++) {
		let end = i;
		while (end < 8 && words[end] === 0) end++;
		if (end - i > bestLength) [best, bestLength] = [i, end - i];
		i = Math.max(i, end - 1);
	}
	const hex = (part: number[]): string => part.map((word) => word.toString(16)).join(":");
	if (best === 0 && (bestLength === 6 || (bestLength === 5 && words[5] === 0xffff))) {
		const ipv4 = [12, 13, 14, 15].map((i) => bytes.charCodeAt(i)).join(".");
		return bestLength === 6 ? `::${ipv4}` : `::ffff:${ipv4}`;
	}
	return best < 0 ? hex(words) : `${hex(words.slice(0, best))}::${hex(words.slice(best + bestLength))}`;
}

/** An interval of values of one type. */
export class Range {
	readonly left: Bound;
	readonly right: Bound;
	readonly leftIncluded: boolean;
	readonly rightIncluded: boolean;

	private constructor(left: Bound, leftIncluded: boolean, right: Bound, rightIncluded: boolean) {
		this.left = left;
		this.leftIncluded = leftIncluded;
		this.right = right;
		this.rightIncluded = rightIncluded;
	}

	static readonly everything = new Range(NEGATIVE, true, POSITIVE, true);
	/** Everything but null, which stands at one of the ends. */
	static readonly notNull = new Range(NEGATIVE, false, POSITIVE, false);

	static all(withNull: boolean): Range {
		return withNull ? Range.everything : Range.notNull;
	}

	static point(value: Bound): Range {
		return Range.closed(value, value);
	}

	/** Both ends belong to it. */
	static closed(left: Bound, right: Bound): Range {
		return new Range(left, true, right, true);
	}

	/** For whole numbers, ends that do not belong to the range move by one so that they do. */
	static between(left: Bound, leftIncluded: boolean, right: Bound, rightIncluded: boolean, type: DataType): Range {
		if (leftIncluded && rightIncluded) return Range.closed(left, right);
		const kind = fieldKind(type);
		if (kind === "uint64" || kind === "int64") {
			const [least, most] = kind === "uint64" ? [0n, 18446744073709551615n] : [-9223372036854775808n, 9223372036854775807n];
			if (!leftIncluded && isValue(left) && left !== null && BigInt(left as bigint) !== most) {
				return Range.between(step(left as number | bigint, 1), true, right, rightIncluded, type);
			}
			if (!rightIncluded && isValue(right) && right !== null && BigInt(right as bigint) !== least) {
				return new Range(left, leftIncluded, step(right as number | bigint, -1), true);
			}
		}
		return new Range(left, leftIncluded, right, rightIncluded);
	}

	static from(left: Bound, included: boolean, withNull: boolean, type: DataType): Range {
		return Range.between(left, included, POSITIVE, withNull || (left === POSITIVE && included), type);
	}

	static upTo(right: Bound, included: boolean, withNull: boolean, type: DataType): Range {
		return Range.between(NEGATIVE, withNull || (right === NEGATIVE && included), right, included, type);
	}

	get isPoint(): boolean {
		return this.leftIncluded && this.rightIncluded && boundEquals(this.left, this.right);
	}

	get isInfinite(): boolean {
		return this.left === NEGATIVE && this.right === POSITIVE;
	}

	get isEmpty(): boolean {
		return boundLess(this.right, this.left) || (!(this.leftIncluded && this.rightIncluded) && !boundLess(this.left, this.right));
	}

	intersects(other: Range): boolean {
		if (boundLess(other.right, this.left) || (!(this.leftIncluded && other.rightIncluded) && boundEquals(other.right, this.left)))
			return false;
		return !(boundLess(this.right, other.left) || (!(this.rightIncluded && other.leftIncluded) && boundEquals(other.left, this.right)));
	}

	contains(other: Range): boolean {
		if (boundLess(other.left, this.left) || (other.leftIncluded && !this.leftIncluded && boundEquals(other.left, this.left))) return false;
		return !(boundLess(this.right, other.right) || (other.rightIncluded && !this.rightIncluded && boundEquals(other.right, this.right)));
	}

	containsValue(value: Bound): boolean {
		return this.contains(Range.point(value));
	}

	/** The range after a function that turns the order around. */
	reversed(): Range {
		const left = this.right === POSITIVE ? NEGATIVE : this.right;
		const right = this.left === NEGATIVE ? POSITIVE : this.left;
		return new Range(left, this.rightIncluded, right, this.leftIncluded);
	}

	/** What is in both; an empty range if nothing is. */
	intersect(other: Range): Range {
		const byLeft = compareBounds(this.left, other.left);
		const byRight = compareBounds(this.right, other.right);
		const left = byLeft < 0 ? other.left : this.left;
		const right = byRight < 0 ? this.right : other.right;
		const leftIncluded = byLeft < 0 ? other.leftIncluded : byLeft > 0 ? this.leftIncluded : this.leftIncluded && other.leftIncluded;
		const rightIncluded = byRight < 0 ? this.rightIncluded : byRight > 0 ? other.rightIncluded : this.rightIncluded && other.rightIncluded;
		const both = new Range(left, leftIncluded, right, rightIncluded);
		return both.isEmpty ? new Range(left, false, left, false) : both;
	}

	/** The same range with included ends where the type has a next value. */
	shrink(type: DataType): Range {
		return Range.between(this.left, this.leftIncluded, this.right, this.rightIncluded, type);
	}

	/** Applies a function to both ends, which are included after that since the function may give one value for many. */
	map(change: (value: Value) => Value): Range {
		const left = isValue(this.left) ? toBound(change(this.left)) : this.left;
		const right = isValue(this.right) ? toBound(change(this.right)) : this.right;
		return new Range(left, this.leftIncluded || isValue(this.left), right, this.rightIncluded || isValue(this.right));
	}

	print(type: DataType): string {
		const open = this.leftIncluded ? "[" : "(";
		return `${open}${printValue(this.left, type)}, ${printValue(this.right, type)}${this.rightIncluded ? "]" : ")"}`;
	}
}

function step(value: number | bigint, by: 1 | -1): number | bigint {
	return typeof value === "bigint" ? value + BigInt(by) : value + by;
}
