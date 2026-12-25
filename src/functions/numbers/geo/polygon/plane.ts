/** Points, rings and polygons in the plane, with the tolerances of Boost.Geometry. */

export interface Point {
	readonly x: number;
	readonly y: number;
	/** The point itself, if these are its numbers on a grid. */
	readonly real?: Point;
}
export type Ring = Point[];

/** A closed outer ring that runs counter-clockwise and closed holes that run clockwise. */
export type Polygon = { outer: Ring; readonly holes: Ring[] };

/** The numbers that points have. */
export interface Precision {
	/** The nearest number that there is. */
	readonly round: (value: number) => number;
	/** The distance of two numbers near 1. */
	readonly step: number;
}

export const DOUBLE: Precision = { round: (value) => value, step: Number.EPSILON };
/** The polygons of dictionaries have numbers of 32 bits. */
export const SINGLE: Precision = { round: Math.fround, step: 2 ** -23 };

/** The point itself, if it stands for a place on a grid. */
export const real = (point: Point): Point => point.real ?? point;

/** Equal but for the last digits: numbers up to 1 are compared absolutely, larger ones relatively. */
export function nearly(a: number, b: number, { round, step } = DOUBLE): boolean {
	return a === b || Math.abs(round(a - b)) <= step * Math.max(Math.abs(a), Math.abs(b), 1);
}

export const samePoint = (a: Point, b: Point, precision = DOUBLE) => nearly(a.x, b.x, precision) && nearly(a.y, b.y, precision);

export function isBefore(a: Point, b: Point, precision = DOUBLE): boolean {
	if (!nearly(a.x, b.x, precision)) return a.x < b.x;
	return !nearly(a.y, b.y, precision) && a.y < b.y;
}

/** Zero but for the last digits, for a product of the four lengths. */
export function isTiny(value: number, a: number, b: number, c: number, d: number): boolean {
	return Math.abs(value) <= Number.EPSILON * Math.max(Math.abs(a), Math.abs(b), Math.abs(c), Math.abs(d), 1);
}

function turn(a: Point, b: Point, c: Point, { round }: Precision): number {
	const dx = round(b.x - a.x);
	const dy = round(b.y - a.y);
	const px = round(c.x - a.x);
	const py = round(c.y - a.y);
	// The products always have 64 bits.
	const value = dx * py - dy * px;
	return isTiny(value, dx, dy, px, py) ? 0 : value > 0 ? 1 : -1;
}

/** 1 if the point is left of the line from a to b, -1 if it is right of it, 0 on it. The order of the three does not change the rounding. */
export function sideOf(a: Point, b: Point, point: Point, precision = DOUBLE): number {
	if (samePoint(a, b, precision) || samePoint(a, point, precision) || samePoint(b, point, precision)) return 0;
	if (isBefore(point, a, precision)) return isBefore(point, b, precision) ? turn(point, a, b, precision) : turn(b, point, a, precision);
	return isBefore(a, b, precision) ? turn(a, b, point, precision) : turn(b, point, a, precision);
}

/** Three points in a row of which the last goes back or stays, or lies on the second. */
export function isSpike(previous: Point, tip: Point, next: Point, precision = DOUBLE): boolean {
	if (sideOf(previous, tip, next, precision) !== 0) return false;
	const { round } = precision;
	// Which side of the line that crosses the segment at its tip?
	const a = round(tip.x - previous.x);
	const b = round(tip.y - previous.y);
	if (nearly(a, 0, precision) && nearly(b, 0, precision)) return true;
	const c = round(round(-a * tip.x) - round(b * tip.y));
	return round(round(round(a * next.x) + round(b * next.y)) + c) <= 0;
}

/** Positive for a closed ring that runs counter-clockwise. */
export function areaOf(ring: Ring): number {
	let sum = 0;
	for (let i = ring.length - 1; i > 0; i--) {
		const from = ring[i] as Point;
		const to = ring[i - 1] as Point;
		sum += (from.x + to.x) * (from.y - to.y);
	}
	return sum / 2;
}

/** The index of the next point that differs from the one at `from`, or the length. */
export function nextDifferent(ring: Ring, from: number): number {
	const point = ring[from] as Point;
	let i = from + 1;
	while (i < ring.length && samePoint(ring[i] as Point, point)) i++;
	return i;
}

/** Closes the rings and gives them the directions that are expected. */
export function normalize(polygon: Polygon): void {
	const close = (ring: Ring) => {
		const first = ring[0];
		if (first && ring.length > 2 && !samePoint(first, ring[ring.length - 1] as Point)) ring.push(first);
	};
	close(polygon.outer);
	if (areaOf(polygon.outer) < 0) polygon.outer.reverse();
	for (const hole of polygon.holes) {
		close(hole);
		if (areaOf(hole) > 0) hole.reverse();
	}
}

/** 1 inside, 0 on the border, -1 outside, by the number of times the ring winds around the point. */
export function whereInRing(ring: Ring, x: number, y: number): number {
	if (ring.length < 4) return -1;
	const point = { x, y };
	let winds = 0;
	for (let i = ring.length - 1; i > 0; i--) {
		const from = ring[i] as Point;
		const to = ring[i - 1] as Point;
		const atFrom = nearly(from.x, x);
		const atTo = nearly(to.x, x);
		if (atFrom && atTo) {
			if ((from.y <= y && to.y >= y) || (to.y <= y && from.y >= y)) return 0;
			continue;
		}
		if (atFrom || atTo) {
			const [end, other] = atFrom ? [from, to] : [to, from];
			if (nearly(y, end.y)) return 0;
			if (y > end.y) winds += atFrom === other.x > x ? 1 : -1;
			continue;
		}
		const count = from.x < x && to.x > x ? 2 : to.x < x && from.x > x ? -2 : 0;
		if (count === 0) continue;
		const side = sideOf(from, to, point);
		if (side === 0) return 0;
		if (side * count > 0) winds += count;
	}
	return winds === 0 ? -1 : 1;
}

/** Inside the polygon and not on its border. */
export function isWithin(polygon: Polygon, x: number, y: number): boolean {
	return whereInRing(polygon.outer, x, y) > 0 && polygon.holes.every((hole) => whereInRing(hole, x, y) < 0);
}
