/** Boxes, and the pairs of items whose boxes meet: a port of `partition` of Boost.Geometry, that gives the pairs in the same order. */

/** The smallest and largest x, then those of y. */
export type Box = readonly [number, number, number, number];
export type Boxed = { readonly box: Box };

/** False stops the search. */
type Visit<T> = (a: T, b: T) => boolean;

const FEWEST = 16;
const DEEPEST = 100;

export const boxesMeet = (a: Box, b: Box) => a[1] >= b[0] && a[0] <= b[1] && a[3] >= b[2] && a[2] <= b[3];

export function boxAround(items: readonly Boxed[]): Box {
	let [left, right, bottom, top] = [Number.MAX_VALUE, -Number.MAX_VALUE, Number.MAX_VALUE, -Number.MAX_VALUE];
	for (const { box } of items) {
		left = Math.min(left, box[0]);
		right = Math.max(right, box[1]);
		bottom = Math.min(bottom, box[2]);
		top = Math.max(top, box[3]);
	}
	return [left, right, bottom, top];
}

/** Zero to zero for no points. */
export function boxAroundPoints(points: readonly { readonly x: number; readonly y: number }[]): Box {
	const { x = 0, y = 0 } = points[0] ?? {};
	let [left, right, bottom, top] = [x, x, y, y];
	for (const { x, y } of points) {
		left = Math.min(left, x);
		right = Math.max(right, x);
		bottom = Math.min(bottom, y);
		top = Math.max(top, y);
	}
	return [left, right, bottom, top];
}

/** Visits all pairs that may meet. */
export function forEachPair<T extends Boxed>(items: readonly T[], visit: Visit<T>): boolean {
	return items.length > FEWEST ? splitOne(boxAround(items), items, 0, visit) : visitAll(items, visit);
}

function visitAll<T>(items: readonly T[], visit: Visit<T>): boolean {
	return items.every((a, i) => items.slice(i + 1).every((b) => visit(a, b)));
}

const visitBoth = <T>(first: readonly T[], second: readonly T[], visit: Visit<T>) => first.every((a) => second.every((b) => visit(a, b)));

/** Whole numbers have a whole number in their middle. */
function middleOf(low: number, high: number): number {
	const middle = (low + high) / 2;
	return Number.isInteger(low) && Number.isInteger(high) ? Math.trunc(middle) : middle;
}

/** The even levels halve the box from left to right, the odd ones from bottom to top. */
function halve({ 0: left, 1: right, 2: bottom, 3: top }: Box, level: number): [Box, Box] {
	if (level % 2 === 0) {
		const middle = middleOf(left, right);
		return [
			[left, middle, bottom, top],
			[middle, right, bottom, top],
		];
	}
	const middle = middleOf(bottom, top);
	return [
		[left, right, bottom, middle],
		[left, right, middle, top],
	];
}

/** The items in the first half only, in the second half only, and in both. */
function divide<T extends Boxed>(items: readonly T[], [first, second]: readonly [Box, Box]): [T[], T[], T[]] {
	const parts: [T[], T[], T[]] = [[], [], []];
	for (const item of items) {
		const inFirst = boxesMeet(first, item.box);
		const inSecond = boxesMeet(second, item.box);
		if (inFirst || inSecond) parts[inFirst && inSecond ? 2 : inFirst ? 0 : 1].push(item);
	}
	return parts;
}

function splitOne<T extends Boxed>(box: Box, items: readonly T[], level: number, visit: Visit<T>): boolean {
	const halves = halve(box, level);
	const [lower, upper, both] = divide(items, halves);
	const one = (box: Box, items: T[]) =>
		items.length >= FEWEST && level < DEEPEST ? splitOne(box, items, level + 1, visit) : visitAll(items, visit);
	if (both.length > 0) {
		const around = boxAround(both);
		const withBoth = (items: T[]) =>
			both.length >= FEWEST && items.length >= FEWEST && level < DEEPEST
				? splitTwo(around, both, items, level + 1, visit)
				: visitBoth(both, items, visit);
		if (!one(around, both) || !withBoth(lower) || !withBoth(upper)) return false;
	}
	return one(halves[0], lower) && one(halves[1], upper);
}

function splitTwo<T extends Boxed>(box: Box, first: readonly T[], second: readonly T[], level: number, visit: Visit<T>): boolean {
	const halves = halve(box, level);
	const [lower1, upper1, both1] = divide(first, halves);
	const [lower2, upper2, both2] = divide(second, halves);
	const areMany = (...lists: T[][]) => level < DEEPEST && lists.every((list) => list.length >= FEWEST);
	const two = (isDeeper: boolean, box: () => Box, a: T[], b: T[]) =>
		isDeeper ? splitTwo(box(), a, b, level + 1, visit) : visitBoth(a, b, visit);
	if (both1.length > 0) {
		if (!two(areMany(both1, both2), () => boxAround([...both1, ...both2]), both1, both2)) return false;
		const isDeeper = areMany(lower2, upper2, both1);
		const around = () => boxAround(both1);
		if (!two(isDeeper, around, both1, lower2) || !two(isDeeper, around, both1, upper2)) return false;
	}
	if (both2.length > 0) {
		const isDeeper = areMany(lower1, upper1, both2);
		const around = () => boxAround(both2);
		if (!two(isDeeper, around, lower1, both2) || !two(isDeeper, around, upper1, both2)) return false;
	}
	return two(areMany(lower1, lower2), () => halves[0], lower1, lower2) && two(areMany(upper1, upper2), () => halves[1], upper1, upper2);
}
