/** How two segments meet: a port of the strategy `cartesian_segments` of Boost.Geometry, with the same rounding. */
import { DOUBLE, isTiny, nearly, type Point, type Precision, real, samePoint, sideOf } from "./plane.ts";

/**
 * - cross: in the middle of both
 * - interior: one ends in the middle of the other
 * - start: one starts in the middle of the other
 * - touch: both end there; fork: both start there; angle: one ends where the other one starts
 * - equal, collinear: they share a part
 */
export type MeetingKind = "cross" | "interior" | "start" | "touch" | "fork" | "angle" | "equal" | "collinear";

export interface Meeting {
	readonly kind: MeetingKind;
	/** Segments that share a part and run in opposite directions. */
	readonly opposite: boolean;
	/** For the first and second segment: 1 if it ends at the point, -1 if it starts there, 0 for neither or both. */
	readonly arrival: readonly [number, number];
	/** Sides of the start of the first segment along the second one, and of the start of the second along the first. */
	readonly startSides: readonly [number, number];
	readonly points: readonly Point[];
	/** The later one of two points along the second segment. */
	readonly later: number;
}

/** A place along a segment, 0 at its start and 1 at its end. */
class Ratio {
	readonly numerator: number;
	readonly denominator: number;
	readonly value: number;

	constructor(numerator: number, denominator: number) {
		this.numerator = denominator < 0 ? -numerator : numerator;
		this.denominator = denominator < 0 ? -denominator : denominator;
		this.value = denominator === 0 ? 0 : (this.numerator * 1e6) / this.denominator;
	}

	isBefore(other: Ratio): boolean {
		if (Math.abs(this.value - other.value) >= 50) return this.value < other.value;
		const a = this.numerator / this.denominator;
		const b = other.numerator / other.denominator;
		return !nearly(a, b) && a < b;
	}

	/** 0 in the middle, 1 at the ends. */
	get closenessToEnds(): number {
		return Math.min(2 * Math.abs(0.5 - this.value / 1e6), 1);
	}
}

const START = new Ratio(0, 1);
const END = new Ratio(1, 1);

const isBelow = (a: number, b: number) => a < b && !nearly(a, b);

function areApart(p1: number, p2: number, q1: number, q2: number): boolean {
	return isBelow(Math.max(p1, p2), Math.min(q1, q2)) || isBelow(Math.max(q1, q2), Math.min(p1, p2));
}

/** Undefined if the segments have no common point, or if one of them is a point. The precision is that of the points not on a grid. */
export function meet(p1: Point, p2: Point, q1: Point, q2: Point, precision = DOUBLE): Meeting | undefined {
	if (samePoint(p1, p2) || samePoint(q1, q2)) return undefined;
	if (areApart(p1.x, p2.x, q1.x, q2.x) || areApart(p1.y, p2.y, q1.y, q2.y)) return undefined;
	const p1Side = sideOf(q1, q2, p1);
	const p2Side = sideOf(q1, q2, p2);
	if (p1Side * p2Side === 1) return undefined;
	const q1Side = sideOf(p1, p2, q1);
	const q2Side = sideOf(p1, p2, q2);
	if (q1Side * q2Side === 1) return undefined;

	const px = p2.x - p1.x;
	const py = p2.y - p1.y;
	const qx = q2.x - q1.x;
	const qy = q2.y - q1.y;
	if (p1Side !== 0 || p2Side !== 0 || q1Side !== 0 || q2Side !== 0) {
		const alongP = new Ratio(qx * (p1.y - q1.y) - qy * (p1.x - q1.x), px * qy - py * qx);
		const alongQ = new Ratio(px * (q1.y - p1.y) - py * (q1.x - p1.x), qx * py - qy * px);
		if (!isTiny(alongP.denominator, px, py, qx, qy) && !isTiny(alongQ.denominator, px, py, qx, qy)) {
			return cross(p1Side, p2Side, q1Side, q2Side, crossingPoint(p1, p2, q1, q2, alongP, alongQ, precision));
		}
	}

	const dx = Math.min(Math.abs(px), Math.abs(qx));
	const dy = Math.min(Math.abs(py), Math.abs(qy));
	if (dx === 0 && dy === 0) return cross(0, 0, 0, 0, p1);
	return dx >= dy ? overlap(p1, p2, q1, q2, p1.x, p2.x, q1.x, q2.x) : overlap(p1, p2, q1, q2, p1.y, p2.y, q1.y, q2.y);
}

/** The point is computed along the segment that it divides better. */
function crossingPoint(p1: Point, p2: Point, q1: Point, q2: Point, alongP: Ratio, alongQ: Ratio, { round }: Precision): Point {
	const [a1, a2, b1, b2] = [real(p1), real(p2), real(q1), real(q2)];
	const px = round(a2.x - a1.x);
	const py = round(a2.y - a1.y);
	const qx = round(b2.x - b1.x);
	const qy = round(b2.y - b1.y);
	const lengthP = round(round(px * px) + round(py * py));
	const lengthQ = round(round(qx * qx) + round(qy * qy));
	const longest = Math.max(lengthP, lengthQ);
	const useP = longest <= 0 || 5 * alongP.closenessToEnds + (1 - lengthP / longest) > 5 * alongQ.closenessToEnds + (1 - lengthQ / longest);
	const along = (start: number, { numerator, denominator }: Ratio, length: number) =>
		round(start + round(round(round(numerator) * length) / round(denominator)));
	return useP ? { x: along(a1.x, alongP, px), y: along(a1.y, alongP, py) } : { x: along(b1.x, alongQ, qx), y: along(b1.y, alongQ, qy) };
}

function cross(p1Side: number, p2Side: number, q1Side: number, q2Side: number, point: Point): Meeting {
	const [kind, first, second] = crossingKind(p1Side === 0, p2Side === 0, q1Side === 0, q2Side === 0);
	return { kind, opposite: false, arrival: [first, second], startSides: [p1Side, q1Side], points: [point], later: 0 };
}

function crossingKind(p1On: boolean, p2On: boolean, q1On: boolean, q2On: boolean): [MeetingKind, number, number] {
	if (p1On && q1On) return ["fork", -1, -1];
	if (p2On && q2On) return ["touch", 1, 1];
	if (p2On && q1On) return ["angle", 1, -1];
	if (p1On && q2On) return ["angle", -1, 1];
	if (q1On) return ["start", 0, -1];
	if (p1On) return ["start", -1, 0];
	if (q2On) return ["interior", 0, 1];
	if (p2On) return ["interior", 1, 0];
	return ["cross", -1, -1];
}

/** Places of a coordinate along a segment: before it, at its start, inside, at its end, behind it. */
const BEFORE = 0;
const AT_START = 1;
const INSIDE = 2;
const AT_END = 3;
const BEHIND = 4;

function placeOf(value: number, start: number, end: number): number {
	if (nearly(value, start)) return AT_START;
	if (nearly(value, end)) return AT_END;
	if (start < end) return value < start ? BEFORE : value > end ? BEHIND : INSIDE;
	return value > start ? BEFORE : value < end ? BEHIND : INSIDE;
}

const isEnd = (place: number) => place === AT_START || place === AT_END;
const isOutside = (place: number) => place === BEFORE || place === BEHIND;

/** Two segments of one line; the last four are the coordinates of the points along it. */
function overlap(p1: Point, p2: Point, q1: Point, q2: Point, p1At: number, p2At: number, q1At: number, q2At: number): Meeting | undefined {
	const p1Place = placeOf(p1At, q1At, q2At);
	const p2Place = placeOf(p2At, q1At, q2At);
	const q1Place = placeOf(q1At, p1At, p2At);
	const q2Place = placeOf(q2At, p1At, p2At);
	if (p1Place === p2Place && isOutside(p1Place)) return undefined;

	const lengthP = p2At - p1At;
	const lengthQ = q2At - q1At;
	const alongQ = (place: number, at: number) => (place === AT_START ? START : place === AT_END ? END : new Ratio(at - q1At, lengthQ));
	const found: { point: Point; onP: Ratio; onQ: Ratio }[] = [];
	if (!isOutside(p1Place)) found.push({ point: p1, onP: START, onQ: alongQ(p1Place, p1At) });
	if (q1Place === INSIDE) found.push({ point: q1, onP: new Ratio(q1At - p1At, lengthP), onQ: START });
	if (!isOutside(p2Place) && found.length < 2) found.push({ point: p2, onP: END, onQ: alongQ(p2Place, p2At) });
	if (q2Place === INSIDE && found.length < 2) found.push({ point: q2, onP: new Ratio(q2At - p1At, lengthP), onQ: END });
	const [first, second] = found;
	if (!first) return undefined;
	if (second?.onP.isBefore(first.onP)) found.reverse();
	const [one, two] = found;

	const opposite = Math.sign(lengthP) !== Math.sign(lengthQ);
	const arrivalOf = (place: number) => (place === INSIDE ? 1 : isEnd(place) ? 0 : -1);
	const arrival: [number, number] = [arrivalOf(p2Place), arrivalOf(q2Place)];
	let kind: MeetingKind = "collinear";
	const isOneEnd = (a: number, b: number) => (isEnd(a) && isOutside(b)) || (isEnd(b) && isOutside(a));
	if (isOneEnd(p1Place, p2Place) && isOneEnd(q1Place, q2Place)) kind = !opposite ? "angle" : arrival[0] === 0 ? "touch" : "fork";
	else if (isEnd(p1Place) && isEnd(p2Place) && isEnd(q1Place) && isEnd(q2Place)) kind = "equal";
	return {
		kind,
		opposite,
		arrival,
		startSides: [0, 0],
		points: found.map(({ point }) => real(point)),
		// The points are compared by where they lie on the second segment.
		later: one && two && one.onQ.isBefore(two.onQ) ? 1 : 0,
	};
}
