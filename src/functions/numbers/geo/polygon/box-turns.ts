/** Where the border of a polygon meets the border of a box. */
import type { Box } from "./boxes.ts";
import { nearly, type Point, type Polygon, type Ring } from "./plane.ts";
import { type Corner, type Operation, turnsOf } from "./turns.ts";

export interface BoxTurn {
	readonly point: Point;
	/** The number of the segment in its ring. */
	readonly segment: number;
	/** How the borders of the polygon and of the box go on from there. */
	readonly operations: readonly [Operation, Operation];
	/** New rings start at the turn with the lowest number. */
	readonly order: number;
}

/** Points this many steps of the smallest size apart are one place. */
const CLOSE = 100;

export function areClose(a: Point, b: Point): boolean {
	const tolerance = CLOSE * Number.EPSILON * Math.max(Math.abs(a.x), Math.abs(b.x), Math.abs(a.y), Math.abs(b.y), 1);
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
export function boxTurnsOf({ outer, holes }: Polygon, box: Box, corners: readonly Point[]): BoxTurn[][] {
	const sides = [0, 3, 2, 1, 0, 3].map((i) => corners[i] as Point);
	const all: { point: Point; ring: number; segment: number; operations: BoxTurn["operations"] }[] = [];
	const add = (points: Ring, ring: number) => {
		for (let segment = points.length - 2; segment >= 0; segment--) {
			const from = points[segment + 1] as Point;
			const to = points[segment] as Point;
			if (isBeside(from, to, box)) continue;
			const corner: Corner = [from, to, points[segment > 0 ? segment - 1 : points.length - 2] as Point];
			for (let side = 0; side < 4; side++) {
				for (const { point, operations } of turnsOf(corner, sides.slice(side, side + 3) as unknown as Corner)) {
					all.push({ point, ring, segment, operations });
				}
			}
		}
	};
	add(outer, 0);
	for (const [i, hole] of holes.entries()) add(hole, i + 1);
	// Turns at the same place get the middle of their points.
	const places: BoxTurn[][] = [outer, ...holes].map(() => []);
	for (const [order, { point, ring, segment, operations }] of all.entries()) {
		const here = all.filter((other) => areClose(other.point, point));
		const middle = {
			x: here.reduce((sum, turn) => sum + turn.point.x, 0) / here.length,
			y: here.reduce((sum, turn) => sum + turn.point.y, 0) / here.length,
		};
		(places[ring] as BoxTurn[]).push({ point: middle, segment, operations, order });
	}
	return places;
}
