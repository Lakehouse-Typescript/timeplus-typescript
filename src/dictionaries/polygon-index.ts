import { type Box, boxAroundPoints, boxesMeet } from "../functions/numbers/geo/polygon/boxes.ts";
import { clip } from "../functions/numbers/geo/polygon/clip.ts";
import type { Point, Polygon, Ring } from "../functions/numbers/geo/polygon/plane.ts";

/** Finds the first of many polygons that a point is in. All numbers have 32 bits, and each step is rounded to them as Proton does it. */

const { fround } = Math;

/** Cells are cut a little larger, so that points on their sides are in them. */
const MARGIN = fround(1e-4);

/** A cell is divided into so many parts in each direction. */
const SPLIT = 4;

const ringsOf = ({ outer, holes }: Polygon): Ring[] => [outer, ...holes];

/** How many numbers of a sorted list are up to a value. */
function countUpTo(sorted: Float32Array, value: number): number {
	let low = 0;
	let high = sorted.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (sorted[middle]! <= value) low = middle + 1;
		else high = middle;
	}
	return low;
}

/** Counts the lines below a point: an odd number says that it is inside. The numbers are sorted into slabs between the x of all corners. */
export class SlabIndex {
	/** All x where lines begin or end. */
	readonly #borders: Float32Array;
	/** A tree of slabs: two neighbours have the lines in common that are in the node above them. */
	readonly #tree: readonly number[][];
	/** Lines are y = slope * x + height. */
	readonly #slopes: number[] = [];
	readonly #heights: number[] = [];
	readonly #owners: number[] = [];

	/** The rings of each polygon. */
	constructor(polygons: readonly (readonly Ring[])[]) {
		const all = Float32Array.from(polygons.flatMap((rings) => rings.flatMap((ring) => ring.map(({ x }) => x)))).sort();
		this.#borders = all.filter((x, i) => i === 0 || x !== all[i - 1]);
		const slabs = Math.max(this.#borders.length - 1, 0);
		this.#tree = Array.from({ length: 2 * slabs }, () => []);
		for (const [owner, rings] of polygons.entries()) {
			for (const ring of rings) for (let i = 0; i + 1 < ring.length; i++) this.#add(ring[i]!, ring[i + 1]!, owner, slabs);
		}
	}

	#add(from: Point, to: Point, owner: number, slabs: number): void {
		if (from.x === to.x) return;
		const [left, right] = from.x < to.x ? [from, to] : [to, from];
		const slope = fround(fround(right.y - left.y) / fround(right.x - left.x));
		const line = this.#owners.length;
		this.#slopes.push(slope);
		this.#heights.push(fround(left.y - fround(slope * left.x)));
		this.#owners.push(owner);
		let first = countUpTo(this.#borders, left.x) - 1 + slabs;
		let last = countUpTo(this.#borders, right.x) - 1 + slabs;
		for (; first < last; first >>= 1, last >>= 1) {
			if (first & 1) this.#tree[first++]!.push(line);
			if (last & 1) this.#tree[--last]!.push(line);
		}
	}

	/** The first polygon with the point, or -1. */
	find(x: number, y: number): number {
		const borders = this.#borders;
		const last = borders.length - 1;
		if (last < 1 || x < borders[0]! || x > borders[last]!) return -1;
		const owners: number[] = [];
		for (let node = Math.min(countUpTo(borders, x) - 1, last - 1) + last; node > 0; node >>= 1) {
			for (const line of this.#tree[node]!) {
				if (fround(fround(x * this.#slopes[line]!) + this.#heights[line]!) <= y) owners.push(this.#owners[line]!);
			}
		}
		owners.sort((a, b) => a - b);
		for (let i = 0; i < owners.length; i += 2) if (owners[i] !== owners[i + 1]) return owners[i]!;
		return -1;
	}
}

/** Whether a line and a box have a common point, or one inside the box. */
function meetsBox(from: Point, to: Point, [left, right, bottom, top]: Box, isInside: boolean): boolean {
	const [minX, maxX] = from.x < to.x ? [from.x, to.x] : [to.x, from.x];
	const [minY, maxY] = from.y < to.y ? [from.y, to.y] : [to.y, from.y];
	if (maxX < left || minX > right || maxY < bottom || minY > top) return false;
	if (isInside && (maxX === left || minX === right || maxY === bottom || minY === top)) return false;
	const dx = to.x - from.x;
	const dy = to.y - from.y;
	// The corners must not all be on one side of the line.
	const base = dx * from.y - dy * from.x;
	const a = dx * bottom - dy * left - base;
	const b = dx * bottom - dy * right - base;
	const c = dx * top - dy * left - base;
	const d = dx * top - dy * right - base;
	const least = Math.min(a, b, c, d);
	const most = Math.max(a, b, c, d);
	return isInside ? least < 0 && most > 0 : least <= 0 && most >= 0;
}

/** A polygon with what is needed to compare it with boxes quickly. */
class Shape {
	readonly rings: Ring[];
	readonly box: Box;
	readonly polygon: Polygon;
	#slabs?: SlabIndex;

	constructor(polygon: Polygon) {
		this.polygon = polygon;
		this.rings = ringsOf(polygon);
		this.box = boxAroundPoints(polygon.outer);
	}

	get slabs(): SlabIndex {
		this.#slabs ??= new SlabIndex([this.rings]);
		return this.#slabs;
	}

	has(x: number, y: number): boolean {
		return this.slabs.find(x, y) >= 0;
	}

	#meets(box: Box, isInside: boolean): boolean {
		return this.rings.some((ring) => ring.some((to, i) => i > 0 && meetsBox(ring[i - 1]!, to, box, isInside)));
	}

	#hasMiddle([left, right, bottom, top]: Box): boolean {
		return this.has(fround((left + right) / 2), fround((bottom + top) / 2));
	}

	touches(box: Box): boolean {
		return boxesMeet(this.box, box) && (this.#meets(box, false) || this.#hasMiddle(box));
	}

	covers(box: Box): boolean {
		return boxesMeet(this.box, box) && !this.#meets(box, true) && this.#hasMiddle(box);
	}
}

/** Finds the polygon for a point of a cell. The last two numbers say where in the cell it is, from 0 to 1. */
type Cell = (x: number, y: number, across: number, up: number) => number;

export interface GridOptions {
	/** A cell with more polygons is divided, but not more often than the depth says. */
	readonly mostPolygons: number;
	readonly depth: number;
	/** Cuts the polygons at the sides of the cells, instead of testing the points against the whole ones. */
	readonly isCut: boolean;
}

/** Divides the plane into cells, those with many polygons again and again. Each cell is made when the first point falls into it. */
export class PolygonGrid {
	readonly #shapes: readonly Shape[];
	readonly #options: GridOptions;
	readonly #box: Box;
	readonly #root: Cell;

	/** Polygons that come first are preferred. */
	constructor(polygons: readonly Polygon[], options: GridOptions) {
		this.#shapes = polygons.map((polygon) => new Shape(polygon));
		this.#options = options;
		const [left, right, bottom, top] = boxAroundPoints(this.#shapes.flatMap(({ rings }) => rings.flat()));
		this.#box = [left, fround(right + MARGIN), bottom, fround(top + MARGIN)];
		this.#root = this.#cell(this.#box, Array.from(polygons.keys()), 0);
	}

	/** The first polygon with the point, or -1. */
	find(x: number, y: number): number {
		const [left, right, bottom, top] = this.#box;
		if (!(x >= left && x < right && y >= bottom && y < top)) return -1;
		return this.#root(x, y, fround(fround(x - left) / fround(right - left)), fround(fround(y - bottom) / fround(top - bottom)));
	}

	#cell(box: Box, candidates: readonly number[], depth: number): Cell {
		const near = candidates.filter((id) => this.#shapes[id]!.touches(box));
		const covering = near.findIndex((id) => this.#shapes[id]!.covers(box));
		const covered = near[covering] ?? -1;
		const others = covering < 0 ? near : near.slice(0, covering);
		if (others.length > this.#options.mostPolygons && depth < this.#options.depth) {
			return this.#dividedCell(box, near.slice(0, others.length + 1), depth + 1);
		}
		if (others.length === 0) return () => covered;
		const find = this.#options.isCut ? this.#cutPolygons(box, others) : this.#wholePolygons(others);
		return (x, y) => {
			const id = find(x, y);
			return id < 0 ? covered : id;
		};
	}

	#dividedCell([left, right, bottom, top]: Box, candidates: readonly number[], depth: number): Cell {
		const width = fround(fround(right - left) / SPLIT);
		const height = fround(fround(top - bottom) / SPLIT);
		const parts = new Map<number, Cell>();
		const starts = (first: number, step: number) => {
			const all = [first];
			while (all.length < SPLIT) all.push(fround(all[all.length - 1]! + step));
			return all;
		};
		const lefts = starts(left, width);
		const bottoms = starts(bottom, height);
		return (x, y, across, up) => {
			const column = Math.trunc(across * SPLIT);
			const row = Math.trunc(up * SPLIT);
			const at = column * SPLIT + row;
			let part = parts.get(at);
			if (!part) {
				const [partLeft, partBottom] = [lefts[column]!, bottoms[row]!];
				part = this.#cell([partLeft, fround(partLeft + width), partBottom, fround(partBottom + height)], candidates, depth);
				parts.set(at, part);
			}
			return part(x, y, across * SPLIT - column, up * SPLIT - row);
		};
	}

	#wholePolygons(ids: readonly number[]): (x: number, y: number) => number {
		return (x, y) => ids.find((id) => this.#shapes[id]!.has(x, y)) ?? -1;
	}

	#cutPolygons([left, right, bottom, top]: Box, ids: readonly number[]): (x: number, y: number) => number {
		const box: Box = [fround(left - MARGIN), fround(right + MARGIN), fround(bottom - MARGIN), fround(top + MARGIN)];
		const slabs = new SlabIndex(
			ids.map((id) => {
				const { outers = [], holes = [] } = clip(this.#shapes[id]!.polygon, box) ?? {};
				return [...outers, ...holes].map((ring) => ring.map(({ x, y }) => ({ x: fround(x), y: fround(y) })));
			}),
		);
		return (x, y) => ids[slabs.find(x, y)] ?? -1;
	}
}
