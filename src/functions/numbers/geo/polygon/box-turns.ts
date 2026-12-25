/** Where the border of a polygon meets the border of a box. */
import type { Box } from "./boxes.ts";
import { DOUBLE, nearly, type Point, type Polygon, type Precision, type Ring, real } from "./plane.ts";
import { type Corner, type Operation, turnsOf } from "./turns.ts";

/** Where points are compared: in the plane itself, or on a grid of whole numbers. */
export interface Surface {
	readonly place: (point: Point) => Point;
	/** Points not further apart than this are one place. */
	readonly toleranceAt: (...coordinates: number[]) => number;
	/** That of the points themselves. */
	readonly precision: Precision;
}

/** 100 steps of the smallest size. */
export const PLANE: Surface = {
	place: (point) => point,
	toleranceAt: (...coordinates) => 100 * Number.EPSILON * Math.max(...coordinates.map(Math.abs), 1),
	precision: DOUBLE,
};

export interface BoxTurn {
	/** The middle of all turns at the same place. */
	readonly point: Point;
	/** Where the two borders really meet. */
	readonly own: Point;
	/** The number of the segment in its ring. */
	readonly segment: number;
	/** How the borders of the polygon and of the box go on from there. */
	readonly operations: readonly [Operation, Operation];
	/** New rings start at the turn with the lowest number. */
	readonly order: number;
}

export function areClose(a: Point, b: Point, { toleranceAt }: Surface): boolean {
	const tolerance = toleranceAt(a.x, b.x, a.y, b.y);
	return Math.abs(a.x - b.x) <= tolerance && Math.abs(a.y - b.y) <= tolerance;
}

const isBelow = (a: number, b: number) => a < b && !nearly(a, b);

/** The segment and the box have no common point. */
export function isBeside(from: Point, to: Point, [left, right, bottom, top]: Box): boolean {
	return (
		isBelow(Math.max(from.x, to.x), left) ||
		isBelow(right, Math.min(from.x, to.x)) ||
		isBelow(Math.max(from.y, to.y), bottom) ||
		isBelow(top, Math.min(from.y, to.y))
	);
}

/**
 * The turns for each ring, the outer one first. The border of the polygon and the box are both followed clockwise: that is what
 * Boost.Geometry does, and it decides about the last digits of the points.
 */
export function boxTurnsOf({ outer, holes }: Polygon, box: Box, corners: readonly Point[], surface: Surface): BoxTurn[][] {
	const { place, precision } = surface;
	const { round } = precision;
	const sides = [0, 3, 2, 1, 0, 3].map((i) => corners[i] as Point);
	const all: { point: Point; ring: number; segment: number; operations: BoxTurn["operations"] }[] = [];
	const add = (points: Ring, ring: number) => {
		for (let segment = points.length - 2; segment >= 0; segment--) {
			const from = points[segment + 1] as Point;
			const to = points[segment] as Point;
			if (isBeside(from, to, box)) continue;
			const corner: Corner = [from, to, points[segment > 0 ? segment - 1 : points.length - 2] as Point];
			for (let side = 0; side < 4; side++) {
				for (const { point, operations } of turnsOf(corner, sides.slice(side, side + 3) as unknown as Corner, precision)) {
					all.push({ point: place(point), ring, segment, operations });
				}
			}
		}
	};
	add(outer, 0);
	for (const [i, hole] of holes.entries()) add(hole, i + 1);
	// Turns at the same place get the middle of their points.
	const places: BoxTurn[][] = [outer, ...holes].map(() => []);
	for (const [order, { point, ring, segment, operations }] of all.entries()) {
		const here = all.filter((other) => areClose(other.point, point, surface));
		const middleOf = (value: (point: Point) => number) =>
			round(here.reduce((sum, turn) => round(sum + value(real(turn.point))), 0) / here.length);
		const middle = here.length === 1 ? point : place({ x: middleOf(({ x }) => x), y: middleOf(({ y }) => y) });
		(places[ring] as BoxTurn[]).push({ point: middle, own: point, segment, operations, order });
	}
	return places;
}
