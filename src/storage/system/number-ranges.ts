import type { Value } from "../../columns/index.ts";
import { type Bound, isValue, NEGATIVE, type Range } from "../mergetree/fields.ts";
import type { Condition } from "../mergetree/filter-tree.ts";
import type { KeyCondition } from "../mergetree/key-condition.ts";

/** Whole numbers of 64 bits from `first` to `last`, both included. */
export interface NumberRange {
	readonly first: bigint;
	readonly last: bigint;
}

type Atom = KeyCondition["condition"] extends Condition<infer Part> ? Part : never;

const LAST = (1n << 64n) - 1n;
const everything: readonly NumberRange[] = [{ first: 0n, last: LAST }];

/** The numbers that are in both lists. Lists are sorted, and their ranges do not touch. */
export function intersect(a: readonly NumberRange[], b: readonly NumberRange[]): NumberRange[] {
	const result: NumberRange[] = [];
	for (let i = 0, j = 0; i < a.length && j < b.length; ) {
		const [left, right] = [a[i]!, b[j]!];
		const first = left.first > right.first ? left.first : right.first;
		const last = left.last < right.last ? left.last : right.last;
		if (first <= last) result.push({ first, last });
		if (left.last < right.last) i++;
		else j++;
	}
	return result;
}

/** Sorts ranges and joins those that touch. */
function unite(list: readonly NumberRange[]): NumberRange[] {
	const result: NumberRange[] = [];
	for (const range of [...list].sort((a, b) => (a.first < b.first ? -1 : a.first > b.first ? 1 : 0))) {
		const previous = result.at(-1);
		if (previous && range.first <= previous.last + 1n) {
			if (range.last > previous.last) result[result.length - 1] = { first: previous.first, last: range.last };
		} else result.push(range);
	}
	return result;
}

function invert(list: readonly NumberRange[]): NumberRange[] {
	const result: NumberRange[] = [];
	let next = 0n;
	for (const { first, last } of list) {
		if (first > next) result.push({ first: next, last: first - 1n });
		next = last + 1n;
	}
	if (next <= LAST) result.push({ first: next, last: LAST });
	return result;
}

/** The least whole number that is not below a value, or the greatest that is not above it; undefined for values that are no numbers. */
function toWhole(value: Value, up: boolean): bigint | undefined {
	if (typeof value === "bigint") return value;
	if (typeof value === "boolean") return value ? 1n : 0n;
	if (typeof value !== "number" || Number.isNaN(value)) return undefined;
	if (!Number.isFinite(value)) return value > 0 ? LAST + 1n : -1n;
	return BigInt(up ? Math.ceil(value) : Math.floor(value));
}

function fromRange({ left, leftIncluded, right, rightIncluded }: Range): NumberRange[] | undefined {
	const end = (bound: Bound, included: boolean, isLeft: boolean): bigint | undefined => {
		if (!isValue(bound)) return bound === NEGATIVE ? (isLeft ? 0n : -1n) : isLeft ? LAST + 1n : LAST;
		const whole = toWhole(bound, isLeft);
		if (whole === undefined || included || Number(whole) !== Number(bound)) return whole;
		return isLeft ? whole + 1n : whole - 1n;
	};
	const [first, last] = [end(left, leftIncluded, true), end(right, rightIncluded, false)];
	if (first === undefined || last === undefined) return undefined;
	return intersect([{ first, last }], first <= last ? everything : []);
}

/** The numbers for which a condition holds; undefined if it says more about them than ranges can. */
export function plainRanges(condition: Condition<Atom>): readonly NumberRange[] | undefined {
	switch (condition.kind) {
		case "unknown":
			return undefined;
		case "always":
			return condition.value ? everything : [];
		case "not": {
			const inner = plainRanges(condition.arg);
			return inner && invert(inner);
		}
		case "and":
		case "or": {
			const [left, right] = [plainRanges(condition.left), plainRanges(condition.right)];
			if (!left || !right) return undefined;
			return condition.kind === "and" ? intersect(left, right) : unite([...left, ...right]);
		}
		case "atom":
			return atomRanges(condition.atom);
	}
}

function atomRanges(atom: Atom): readonly NumberRange[] | undefined {
	if (atom.steps.length > 0) return undefined;
	let ranges: readonly NumberRange[] | undefined;
	if (atom.kind === "range") ranges = atom.argument === undefined ? fromRange(atom.range) : undefined;
	else if (atom.kind === "is_null") ranges = [];
	else if (atom.kind === "set" && !atom.set.hasSteps) {
		const points: NumberRange[] = [];
		for (const value of atom.set.values(0)) {
			const [first, last] = [toWhole(value, true), toWhole(value, false)];
			if (first === undefined || last === undefined) return undefined;
			if (first === last && first >= 0n && first <= LAST) points.push({ first, last });
		}
		ranges = unite(points);
	}
	return ranges && (atom.negated ? invert(ranges) : ranges);
}
