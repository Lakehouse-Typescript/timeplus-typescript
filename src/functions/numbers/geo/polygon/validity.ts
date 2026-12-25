/** What is wrong with a polygon, in the words of Boost.Geometry. */
import { type Boxed, boxAroundPoints, forEachPair } from "./boxes.ts";
import { areaOf, isBefore, isSpike, nextDifferent, type Point, type Polygon, type Ring, samePoint, whereInRing } from "./plane.ts";
import { type SelfTurn, selfTurns } from "./self-turns.ts";

/** Six digits, as streams of C++ print numbers. */
function printed(value: number): string {
	if (value === 0) return Object.is(value, -0) ? "-0" : "0";
	const [digits = "", exponent = "0"] = value.toExponential(5).split("e");
	const power = Number(exponent);
	if (power >= -4 && power < 6) return String(Number(value.toPrecision(6)));
	const size = Math.abs(power);
	return `${Number(digits)}e${power < 0 ? "-" : "+"}${size < 10 ? "0" : ""}${size}`;
}

const printedPoint = ({ x, y }: Point) => `(${printed(x)}, ${printed(y)})`;

const spikeAt = (point: Point) => `Geometry has spikes. A spike point was found with apex at ${printedPoint(point)}`;

function spikeOf(ring: Ring): string | undefined {
	let previous = 0;
	let current = nextDifferent(ring, 0);
	let next = nextDifferent(ring, current);
	while (next < ring.length) {
		const tip = ring[current] as Point;
		if (isSpike(ring[next] as Point, tip, ring[previous] as Point)) return spikeAt(tip);
		previous = current;
		current = next;
		next = nextDifferent(ring, current);
	}
	const first = ring[0] as Point;
	const last = ring.findLast((point) => !samePoint(point, first)) as Point;
	return isSpike(ring[nextDifferent(ring, 0)] as Point, first, last) ? spikeAt(first) : undefined;
}

function countDistinct(ring: Ring, enough: number): number {
	let count = 0;
	for (let i = 0; i < ring.length && count < enough; i = nextDifferent(ring, i)) count++;
	return count;
}

function ringProblem(ring: Ring, direction: 1 | -1): string | undefined {
	if (ring.some(({ x, y }) => !Number.isFinite(x) || !Number.isFinite(y))) return "Geometry has point(s) with invalid coordinate(s)";
	if (ring.length < 4) return "Geometry has too few points";
	if (countDistinct(ring, 4) < 4) return "Geometry has wrong topological dimension";
	if (!samePoint(ring[0] as Point, ring[ring.length - 1] as Point)) return "Geometry is defined as closed but is open";
	return spikeOf(ring) ?? (areaOf(ring) * direction > 0 ? undefined : "Geometry has wrong orientation");
}

/** Rings may only touch each other from inside the polygon. */
function isTouch({ rings, method, operations }: SelfTurn): boolean {
	return rings[0] !== rings[1] && (method === "m" || method === "t") && operations[0] === "u" && operations[1] === "u";
}

function printedTurn({ point, method, operations, rings, segments }: SelfTurn): string {
	const place = `method: ${method}; operations: ${operations.join("/")}`;
	const ids = [0, 1].map((i) => `{0, -1, ${rings[i]}, ${segments[i]}}`).join("/");
	return (
		`Geometry has invalid self-intersections. A self-intersection point was found at ${printedPoint(point)}; ${place}; ` +
		`segment IDs {source, multi, ring, segment}: ${ids}`
	);
}

/** Holes that touch nothing must lie inside the outer ring and not inside each other. */
function holesProblem({ outer, holes }: Polygon, turns: readonly SelfTurn[]): string | undefined {
	const atOuter = new Set(turns.filter(({ rings }) => rings.includes(-1)).flatMap(({ rings }) => rings));
	const isInside = (hole: Ring) => {
		const { x, y } = hole[0] as Point;
		return whereInRing(outer, x, y) >= 0;
	};
	if (!holes.every((hole, i) => atOuter.has(i) || isInside(hole))) {
		return "Geometry has interior rings defined outside the outer boundary";
	}
	const touching = new Set(turns.flatMap(({ rings }) => rings));
	const alone = holes.filter((_, i) => !touching.has(i)).map((ring): Boxed & { ring: Ring } => ({ ring, box: boxAroundPoints(ring) }));
	const contains = (ring: Ring, [first]: Ring) => first !== undefined && whereInRing(ring, first.x, first.y) > 0;
	const areApart = forEachPair(alone, (a, b) => !contains(a.ring, b.ring) && !contains(b.ring, a.ring));
	return areApart ? undefined : "Geometry has nested interior rings";
}

/** Rings that touch in a circle cut the inside into parts. */
function isConnected(ringCount: number, turns: readonly SelfTurn[]): boolean {
	const roots = Array.from({ length: ringCount + turns.length }, (_, i) => i);
	const rootOf = (i: number): number => {
		let root = i;
		while (roots[root] !== root) root = roots[root] as number;
		roots[i] = root;
		return root;
	};
	const sorted = [...turns].sort((a, b) => (isBefore(a.point, b.point) ? -1 : isBefore(b.point, a.point) ? 1 : 0));
	let place = ringCount;
	let ringsHere = new Set<number>();
	for (const [i, { point, rings }] of sorted.entries()) {
		if (i > 0 && !samePoint(point, (sorted[i - 1] as SelfTurn).point)) {
			place++;
			ringsHere = new Set();
		}
		for (const ring of rings) {
			if (ringsHere.has(ring)) continue;
			ringsHere.add(ring);
			const a = rootOf(ring + 1);
			const b = rootOf(place);
			if (a === b) return false;
			roots[a] = b;
		}
	}
	return true;
}

/** Undefined if the polygon is valid. */
export function problemOf(polygon: Polygon): string | undefined {
	const inRings = ringProblem(polygon.outer, 1) ?? firstOf(polygon.holes, (hole) => ringProblem(hole, -1));
	if (inRings) return inRings;
	const { turns, isComplete } = selfTurns(polygon, isTouch);
	if (!isComplete) return printedTurn(turns[0] as SelfTurn);
	const inHoles = holesProblem(polygon, turns);
	if (inHoles) return inHoles;
	return isConnected(polygon.holes.length + 1, turns) ? undefined : "Geometry has disconnected interior";
}

function firstOf<T, R>(items: readonly T[], find: (item: T) => R | undefined): R | undefined {
	for (const item of items) {
		const found = find(item);
		if (found !== undefined) return found;
	}
	return undefined;
}
