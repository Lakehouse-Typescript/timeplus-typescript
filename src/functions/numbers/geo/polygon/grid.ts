/** Answers quickly whether points lie in a polygon: a port of `PointInPolygonWithGrid`, also in what it says about points on the border. */
import { DbError } from "../../../../common/errors.ts";
import { type Box, boxAroundPoints } from "./boxes.ts";
import { clip } from "./clip.ts";
import { isWithin, type Point, type Polygon, type Ring, whereInRing } from "./plane.ts";

/** The points on the left of a line, and on it. */
class HalfPlane {
	readonly #a: number;
	readonly #b: number;
	readonly #c: number;

	constructor(from: Point, to: Point) {
		this.#a = -(to.y - from.y);
		this.#b = to.x - from.x;
		this.#c = -from.x * this.#a - from.y * this.#b;
	}

	contains(x: number, y: number): boolean {
		return this.#a * x + this.#b * y + this.#c >= 0;
	}
}

/** True or false for a whole cell, or a test of the point. */
type Cell = boolean | ((x: number, y: number) => boolean);

const GRID = 8;

/** The lines of the border in the cell, without those along the sides of the cell. */
function linesOf(ring: Ring, [left, right, bottom, top]: Box): HalfPlane[] {
	const lines: HalfPlane[] = [];
	for (let i = 0; i + 1 < ring.length; i++) {
		const from = ring[i] as Point;
		const to = ring[i + 1] as Point;
		if (from.x === to.x && (from.x === left || from.x === right)) continue;
		if (from.y === to.y && (from.y === bottom || from.y === top)) continue;
		lines.push(new HalfPlane(from, to));
	}
	return lines;
}

function isConvex(ring: Ring): boolean {
	if (ring.length < 4) return false;
	const steps = ring.slice(1).map(({ x, y }, i) => ({ x: x - (ring[i] as Point).x, y: y - (ring[i] as Point).y }));
	return steps.every((step, i) => {
		const next = steps[(i + 1) % steps.length] as Point;
		return !(step.x * next.y - step.y * next.x < 0);
	});
}

/** A test against the parts of the polygon in a box that is a little larger than the cell. */
function complexCell(polygon: Polygon, [left, right, bottom, top]: Box): Cell {
	const dx = 0.01 * (right - left);
	const dy = 0.01 * (top - bottom);
	const parts = clip(polygon, [left - dx, right + dx, bottom - dy, top + dy]);
	if (!parts) return false;
	const { outers, holes } = parts;
	return (x, y) => outers.some((ring) => whereInRing(ring, x, y) > 0) && holes.every((ring) => whereInRing(ring, x, y) < 0);
}

function cellOf(polygon: Polygon, box: Box): Cell {
	const [left, right, bottom, top] = box;
	const parts = clip(polygon, box)?.outers ?? [];
	if (parts.length > 2) return complexCell(polygon, box);
	const lines = parts.map((ring) => linesOf(ring, box));
	if (lines.length === 0 || lines.some((list) => list.length === 0)) return isWithin(polygon, (left + right) / 2, (bottom + top) / 2);
	const [a, b] = lines.flat() as [HalfPlane, HalfPlane | undefined];
	if (lines.flat().length > 2) return complexCell(polygon, box);
	if (!b) return (x, y) => a.contains(x, y);
	if (lines.length === 1 && isConvex(parts[0] as Ring)) return (x, y) => a.contains(x, y) && b.contains(x, y);
	return (x, y) => a.contains(x, y) || b.contains(x, y);
}

export type PointTest = (x: number, y: number) => boolean;

/** Divides the box around the polygon into cells. Most of them lie completely inside or outside, or are cut by one or two lines. */
export function gridOf(polygon: Polygon): PointTest {
	const [left, right, bottom, top] = boxAroundPoints(polygon.outer);
	const width = (right - left) / GRID;
	const height = (top - bottom) / GRID;
	if (width === 0 || height === 0) return () => false;
	const xScale = 1 / width;
	const yScale = 1 / height;
	if (![xScale, yScale, left, bottom].every(Number.isFinite)) {
		throw new DbError("BAD_ARGUMENTS", "Polygon is not valid: bounding box is unbounded");
	}
	const cells: Cell[] = [];
	for (let row = 0; row < GRID; row++) {
		for (let column = 0; column < GRID; column++) {
			const box: Box = [left + column * width, left + (column + 1) * width, bottom + row * height, bottom + (row + 1) * height];
			cells.push(cellOf(polygon, box));
		}
	}
	return (x, y) => {
		const row = (y - bottom) * yScale;
		const column = (x - left) * xScale;
		if (!(row >= 0 && row <= GRID && column >= 0 && column <= GRID)) return false;
		const cell = cells[Math.min(Math.trunc(row), GRID - 1) * GRID + Math.min(Math.trunc(column), GRID - 1)];
		return typeof cell === "function" ? cell(x, y) : cell === true;
	};
}
