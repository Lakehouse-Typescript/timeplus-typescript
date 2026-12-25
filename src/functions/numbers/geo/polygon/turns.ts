/** Where two borders meet and how they go on from there: a port of `get_turn_info` of Boost.Geometry. */
import { DOUBLE, type Point, sideOf } from "./plane.ts";
import { type Meeting, meet } from "./segments.ts";

/** cross, touch, touch in the middle of one, collinear, equal, and one that cannot be. */
export type TurnMethod = "i" | "t" | "m" | "c" | "e" | "!";

/** What a border does behind the point: it stays outside (union), goes inside (intersection), is blocked, or both continue together. */
export type Operation = "u" | "i" | "x" | "c" | "-";

export interface Turn {
	readonly point: Point;
	readonly method: TurnMethod;
	readonly operations: readonly [Operation, Operation];
}

/** Start and end of a segment and the end of the next one. */
export type Corner = readonly [Point, Point, Point];

type Operations = readonly [Operation, Operation];

const swap = ([a, b]: Operations): Operations => [b, a];
const unionElseInside = (isUnion: boolean): Operations => (isUnion ? ["u", "i"] : ["i", "u"]);
const TOGETHER: Operations = ["c", "c"];
const areOpposite = (a: number, b: number) => a * b === -1;
const areSame = (a: number, b: number) => a * b === 1;

/** Segment q ends in the middle of segment p. */
function touchInside(p: Corner, q: Corner, qiSide: number): { method: TurnMethod; operations: Operations } {
	const [, pj] = p;
	const [qi, qj, qk] = q;
	const qkSide = sideOf(p[0], pj, qk);
	const result = (operations: Operations, method: TurnMethod = "m") => ({ method, operations });
	if (qiSide === -qkSide) return result(unionElseInside(qkSide === -1));
	const qTurn = sideOf(qi, qj, qk);
	const pjSide = sideOf(qj, qk, pj);
	if (qiSide === -1 && qkSide === -1 && qTurn === 1) return result(["i", "i"]);
	if (qiSide === 1 && qkSide === 1 && qTurn === -1) return result(pjSide === -1 ? ["u", "u"] : ["u", "x"]);
	if (qiSide === qkSide && qiSide === qTurn) {
		let isP = qTurn !== 1;
		if (pjSide === 0) isP = !isP;
		if (areOpposite(pjSide, qiSide) && areSame(sideOf(p[0], pj, qj), sideOf(pj, p[2], qj)) && areOpposite(sideOf(qi, qj, pj), pjSide)) {
			isP = !isP;
		}
		return result(unionElseInside(isP));
	}
	if (qkSide === 0) {
		if (qTurn === qiSide) return result(TOGETHER);
		return result([qTurn === 1 ? "i" : "u", "x"]);
	}
	return result(["-", "-"], "!");
}

/** Both segments end at the point. */
function touch(p: Corner, q: Corner, qiSide: number): Operations {
	const [pi, pj, pk] = p;
	const [qi, qj, qk] = q;
	const pkSideQ1 = sideOf(qi, qj, pk);
	const qkSide = sideOf(pi, pj, qk);
	const pkSideQ2 = sideOf(qj, qk, pk);

	const pTurn = sideOf(pi, pj, pk);
	if (areOpposite(qiSide, qkSide)) {
		const isRightToLeft = qkSide === 1;
		if (pTurn === qiSide) {
			if (pkSideQ1 === 0) return ["x", isRightToLeft ? "u" : "i"];
			if (pkSideQ1 === qkSide) return isRightToLeft ? ["u", "u"] : ["i", "i"];
		}
		if (pTurn === qkSide) {
			if (pkSideQ2 === 0) return TOGETHER;
			if (pkSideQ2 === qkSide) return unionElseInside(isRightToLeft);
		}
		return unionElseInside(!isRightToLeft);
	}

	const qTurn = sideOf(qi, qj, qk);
	const isQLeft = qTurn === 1;
	const isQBlocked = qkSide === 0 && !areSame(qiSide, qTurn);
	if (pTurn !== qiSide && pTurn !== qkSide && !(qiSide === 0 && qkSide === 0 && pTurn !== -1)) {
		return [isQLeft ? "i" : "u", isQBlocked ? "x" : qiSide === 1 || qkSide === 1 ? "u" : "i"];
	}
	if (pkSideQ2 === 0 && !isQBlocked) return TOGETHER;
	if (pkSideQ1 === 0) return ["x", isQBlocked ? "x" : isQLeft ? "i" : "u"];
	if (pkSideQ1 === pkSideQ2 && !areOpposite(pkSideQ1, qTurn)) {
		const operations = unionElseInside(isQLeft);
		return isQBlocked ? [operations[0], "x"] : operations;
	}
	if (pkSideQ2 === -qTurn) return unionElseInside(!isQLeft);
	if (pkSideQ1 === -qTurn) {
		const operation = isQLeft ? "i" : "u";
		return [operation, isQBlocked ? "x" : operation];
	}
	return ["-", "-"];
}

/** The two segments are the same. */
function equal(p: Corner, q: Corner): Operations {
	const [pi, pj, pk] = p;
	const [, qj, qk] = q;
	const pkSide = sideOf(qj, qk, pk);
	const pTurn = sideOf(pi, pj, pk);
	const qTurn = sideOf(pi, pj, qk);
	if (pTurn === qTurn && pkSide === 0) return TOGETHER;
	return unionElseInside(areOpposite(pTurn, qTurn) ? pTurn !== -1 : pkSide !== -1);
}

/** They share a part and go in the same direction. */
function goAlong(p: Corner, q: Corner, arrival: number): Operations {
	const side = arrival === 1 ? sideOf(p[0], p[1], p[2]) : sideOf(q[0], q[1], q[2]);
	return side === 0 ? TOGETHER : unionElseInside(arrival * side === 1);
}

/** The turns of two segments, none for points where nothing changes. */
export function turnsOf(p: Corner, q: Corner, precision = DOUBLE): Turn[] {
	const meeting = meet(p[0], p[1], q[0], q[1], precision);
	if (!meeting) return [];
	const { kind, opposite, arrival, startSides, points, later } = meeting;
	const first = points[0] as Point;
	const [, qiSide] = startSides;
	const touching = (): Turn[] => [{ point: first, method: "t", operations: touch(p, q, qiSide) }];
	const together = (method: TurnMethod): Turn[] => [{ point: points[later] as Point, method, operations: equal(p, q) }];
	switch (kind) {
		case "cross":
			return [{ point: first, method: "i", operations: unionElseInside(qiSide === 1) }];
		case "interior":
			if (arrival[1] === 1) return [interiorTurn(p, q, qiSide, first, false)];
			return [interiorTurn(q, p, startSides[0], first, true)];
		case "touch":
			return touching();
		case "equal":
			return opposite ? [] : together("e");
		case "collinear": {
			if (opposite) return comeAgainst(p, q, meeting);
			if (arrival[0] === 0) return together("c");
			return [{ point: points[later] as Point, method: "c", operations: goAlong(p, q, arrival[0]) }];
		}
		default:
			return [];
	}
}

function interiorTurn(p: Corner, q: Corner, qiSide: number, point: Point, isSwapped: boolean): Turn {
	const { method, operations } = touchInside(p, q, qiSide);
	return { point, method, operations: isSwapped ? swap(operations) : operations };
}

/** They share a part and go in opposite directions: each that ends on the other one turns away from it. */
function comeAgainst(p: Corner, q: Corner, { arrival, points }: Meeting): Turn[] {
	const turns: Turn[] = [];
	const add = (corner: Corner, index: 0 | 1) => {
		const side = sideOf(corner[0], corner[1], corner[2]);
		if (arrival[index] !== 1 || side === 0) return;
		const operation = side === 1 ? "i" : "u";
		const point = points[1 - index] ?? (points[0] as Point);
		turns.push({ point, method: "c", operations: index === 0 ? [operation, "x"] : ["x", operation] });
	};
	add(p, 0);
	add(q, 1);
	return turns;
}
