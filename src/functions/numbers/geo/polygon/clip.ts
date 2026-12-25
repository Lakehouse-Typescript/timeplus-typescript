/** Cuts a box out of a polygon. */
import { areClose, type BoxTurn, boxTurnsOf, isBeside, PLANE, type Surface } from "./box-turns.ts";
import { type Box, boxAround, boxAroundPoints } from "./boxes.ts";
import {
	areaOf,
	DOUBLE,
	isSpike,
	type Point,
	type Polygon,
	type Precision,
	type Ring,
	real,
	samePoint,
	sideOf,
	whereInRing,
} from "./plane.ts";
import type { Operation } from "./turns.ts";
import { gridFor } from "./whole-numbers.ts";

/** The parts of a polygon in a box. Which hole belongs to which outer ring is not said. */
export type Clipping = { readonly outers: Ring[]; readonly holes: Ring[] };

/** A part of the border from where it enters the box to where it leaves it. */
interface Chain {
	readonly points: Point[];
	readonly entry: Gate;
	readonly exit: Gate;
	isUsed: boolean;
	/** Whether no ring can be made with it. */
	readonly isDeadEnd: boolean;
}

/** Where a chain begins or ends. */
interface Gate {
	readonly point: Point;
	/** The place on the border of the box, counted counter-clockwise from the lower left corner. */
	readonly at: number;
	/** The same before turns that are close to each other were put together. */
	readonly ownAt: number;
	/** The angle between the box and the chain. */
	readonly angle: number;
	/** New rings start at the gate with the lowest number. */
	readonly order: number;
}

const middleOf = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

/** A corner of the box or a turn on it. */
interface Step {
	readonly point: Point;
	readonly at: number;
	readonly order: number;
	readonly isCorner: boolean;
}

/** The corners counter-clockwise, from the lower left one. */
const cornersOf = ([left, right, bottom, top]: Box): readonly [Point, Point, Point, Point] => [
	{ x: left, y: bottom },
	{ x: right, y: bottom },
	{ x: right, y: top },
	{ x: left, y: top },
];

/** 1 for a point inside the box, 0 on its border, -1 outside. */
function whereInBox(point: Point, corners: readonly Point[]): number {
	return Math.min(...corners.map((corner, i) => sideOf(corner, corners[(i + 1) % 4] as Point, point)));
}

/** The border of the box as a line of a length that starts over at its end: counter-clockwise from the lower left corner. */
class Circuit {
	readonly length: number;
	readonly corners: readonly { readonly point: Point; readonly at: number }[];
	readonly tolerance: number;
	readonly box: Box;
	readonly surface: Surface;

	constructor(corners: readonly Point[], surface: Surface) {
		const box = boxAroundPoints(corners);
		const [left, right, bottom, top] = box;
		const width = right - left;
		const height = top - bottom;
		this.box = box;
		this.surface = surface;
		this.tolerance = surface.toleranceAt(...box);
		this.length = 2 * (width + height);
		const places = [0, width, width + height, 2 * width + height];
		this.corners = corners.map((point, i) => ({ point, at: places[i] as number }));
	}

	/** The way counter-clockwise from one place to another; 0 if they are the same but for the last digits. */
	distance(from: number, to: number): number {
		const distance = to < from ? to - from + this.length : to - from;
		return distance <= this.tolerance || distance >= this.length - this.tolerance ? 0 : distance;
	}

	/** The place of a point on the border and its side. A corner belongs to the side that starts there. */
	placeOf({ x, y }: Point): { at: number; side: number } {
		const [left, right, bottom, top] = this.box;
		const corner = this.corners.findIndex(({ point }) => Math.max(Math.abs(point.x - x), Math.abs(point.y - y)) <= this.tolerance);
		if (corner >= 0) return { at: (this.corners[corner] as { at: number }).at, side: corner };
		const distances = [y - bottom, right - x, top - y, x - left].map(Math.abs);
		const side = distances.indexOf(Math.min(...distances));
		const along = [x - left, y - bottom, right - x, top - y][side] as number;
		return { at: (this.corners[side] as { at: number }).at + along, side };
	}

	gateOf(turn: Place, inside: Point): Gate {
		const { at, side } = this.placeOf(turn.point);
		const dx = inside.x - turn.point.x;
		const dy = inside.y - turn.point.y;
		const angle = Math.atan2([dy, -dx, -dy, dx][side] as number, [dx, dy, -dx, -dy][side] as number);
		return { point: turn.point, at, ownAt: this.placeOf(turn.own).at, angle, order: turn.order };
	}
}

type Place = Pick<BoxTurn, "point" | "own" | "order">;

/** The part of a segment inside the box: where it enters and leaves, undefined for an end inside the box. */
interface Part {
	readonly entry: Place | undefined;
	readonly exit: Place | undefined;
}

/** Parts that only touch the border do not count. */
function partInside(from: Point, to: Point, turns: readonly BoxTurn[], corners: readonly Point[], surface: Surface): Part | undefined {
	const fromWhere = whereInBox(from, corners);
	const toWhere = whereInBox(to, corners);
	if (fromWhere > 0 && toWhere > 0) return { entry: undefined, exit: undefined };
	const isSteep = Math.abs(to.y - from.y) > Math.abs(to.x - from.x);
	const progress = ({ point: { x, y } }: Place) => (isSteep ? (y - from.y) / (to.y - from.y) : (x - from.x) / (to.x - from.x));
	const found: Place[] = [...turns];
	if (fromWhere >= 0) found.push({ point: from, own: from, order: Number.POSITIVE_INFINITY });
	if (toWhere >= 0) found.push({ point: to, own: to, order: Number.POSITIVE_INFINITY });
	const sorted = [...found].sort((a, b) => progress(a) - progress(b));
	const first = sorted[0];
	const last = sorted[sorted.length - 1];
	if (!first || !last) return undefined;
	const hasEndInside = fromWhere > 0 || toWhere > 0;
	if (!hasEndInside && (areClose(first.point, last.point, surface) || whereInBox(middleOf(first.point, last.point), corners) <= 0))
		return undefined;
	const chosen = (end: Place) => found.find(({ point }) => areClose(point, end.point, surface)) ?? end;
	return { entry: fromWhere > 0 ? undefined : chosen(first), exit: toWhere > 0 ? undefined : chosen(last) };
}

const goesInside = (operation: Operation) => operation === "i" || operation === "c";

/** Adds the chains of a ring. False if the whole ring lies inside the box. */
function addChains(ring: Ring, turns: readonly BoxTurn[], circuit: Circuit, chains: Chain[]): boolean {
	const { box, surface } = circuit;
	const corners = circuit.corners.map(({ point }) => point);
	const start = ring.findIndex((point) => whereInBox(point, corners) <= 0);
	if (start < 0) return false;
	const count = ring.length - 1;
	let points: Point[] = [];
	let entry: Gate | undefined;
	for (let i = 0; i < count; i++) {
		const at = (start + i) % count;
		const from = ring[at] as Point;
		const to = ring[at + 1] as Point;
		if (isBeside(from, to, box)) continue;
		const own = turns.filter(({ segment }) => segment === at);
		const part = partInside(from, to, own, corners, surface);
		if (!part) continue;
		if (part.entry) {
			points = [part.entry.point];
			entry = circuit.gateOf(part.entry, part.exit?.point ?? to);
		}
		if (!part.exit) {
			points.push(to);
			continue;
		}
		let { exit } = part;
		if (whereInBox(to, corners) === 0) {
			// A corner on the border counts for the segment behind it.
			points.push(to);
			exit = turns.find(({ point, segment }) => segment !== at && areClose(point, to, surface)) ?? exit;
		}
		points.push(exit.point);
		if (!entry) continue;
		// If a point stands twice on the border of the box, Boost.Geometry does not see that the polygon goes on inside.
		const operationsAt = (gate: Point) => turns.filter(({ point }) => areClose(point, gate, surface)).map(({ operations }) => operations);
		if (!operationsAt(exit.point).some(([operation]) => goesInside(operation))) continue;
		const isDeadEnd = operationsAt(entry.point).every(([ofPolygon, ofBox]) => ofPolygon === "x" && ofBox === "u");
		chains.push({ points, entry, exit: circuit.gateOf(exit, part.entry?.point ?? from), isUsed: false, isDeadEnd });
	}
	return true;
}

/**
 * The way from an exit to an entry. If both are at the same place, the angles say whether it is no way or the whole circuit.
 * They are the same if only the tip of a corner is in the box.
 */
function wayTo(entry: Gate, exit: Gate, circuit: Circuit): number {
	const distance = circuit.distance(exit.at, entry.at);
	if (distance !== 0) return distance;
	const isNone = entry.angle === exit.angle ? circuit.distance(exit.ownAt, entry.ownAt) < circuit.length / 2 : entry.angle < exit.angle;
	return isNone ? 0 : circuit.length;
}

/** The chain that a chain goes on with: the interior is on the left, so the next one is met first by going around the box from the exit. */
function nextChain(chains: readonly Chain[], exit: Gate, circuit: Circuit): Chain {
	return chains.reduce((best, chain) => {
		const difference = wayTo(chain.entry, exit, circuit) - wayTo(best.entry, exit, circuit);
		const isSooner = Math.abs(difference) <= circuit.tolerance ? chain.entry.angle > best.entry.angle : difference < 0;
		return isSooner ? chain : best;
	});
}

const areInLine = (a: Point, b: Point, c: Point, precision: Precision) => sideOf(a, b, c, precision) === 0;

/** Collects the points of a ring, leaves out the ones that are not needed. */
class RingBuilder {
	readonly points: Point[] = [];
	readonly precision: Precision;

	constructor(precision: Precision) {
		this.precision = precision;
	}

	/** Whether something is true for the points themselves or for their places. */
	#isTrue<Points extends Point[]>(test: (...points: [...Points, Precision]) => boolean, ...points: Points): boolean {
		return test(...points, DOUBLE) || test(...(points.map(real) as Points), this.precision);
	}

	/** Points where the border and the box meet also remove a point before them that lies on the line. */
	add(point: Point, isMeeting: boolean): void {
		const { points } = this;
		if (points.length === 1 && this.#isTrue(samePoint, points[0] as Point, point)) return;
		while (points.length >= 2) {
			const previous = points[points.length - 2] as Point;
			const last = points[points.length - 1] as Point;
			if (!this.#isTrue(isMeeting ? areInLine : isSpike, previous, last, point)) break;
			points.pop();
		}
		points.push(point);
	}

	finish(): Ring {
		const { points } = this;
		while (points.length > 4) {
			const [first, second] = points as [Point, Point];
			if (!this.#isTrue(areInLine, points[points.length - 2] as Point, first, second)) break;
			points.shift();
			points[points.length - 1] = second;
		}
		return points.reverse();
	}
}

/** Puts chains and the parts of the box between them together. */
function ringFrom(start: Chain, chains: readonly Chain[], steps: readonly Step[], circuit: Circuit): Ring | undefined {
	const path: Pick<Step, "point" | "order">[] = [];
	let chain = start;
	let isComplete = true;
	do {
		chain.isUsed = true;
		isComplete &&= !chain.isDeadEnd;
		const { points, entry, exit } = chain;
		for (const [i, point] of points.entries()) {
			path.push({ point, order: i === 0 ? entry.order : i === points.length - 1 ? exit.order : Number.POSITIVE_INFINITY });
		}
		chain = nextChain(chains, exit, circuit);
		const way = wayTo(chain.entry, exit, circuit);
		if (way === 0) continue;
		// A corner where the next chain enters belongs to the way too.
		const passed = steps.map((step) => ({ step, distance: circuit.distance(exit.at, step.at) || circuit.length }));
		passed.sort((a, b) => a.distance - b.distance);
		for (const { step, distance } of passed) {
			if (distance < way - circuit.tolerance || (step.isCorner && distance <= way + circuit.tolerance)) path.push(step);
		}
	} while (!chain.isUsed);
	if (!isComplete) return undefined;
	const first = path.reduce((best, step) => (step.order < best.order ? step : best));
	const at = path.indexOf(first);
	const builder = new RingBuilder(circuit.surface.precision);
	for (const { point, order } of [...path.slice(at), ...path.slice(0, at + 1)].reverse()) builder.add(point, Number.isFinite(order));
	return builder.finish();
}

/** Whether the box, which the border does not go through, lies in the polygon. */
function isCovered({ outer, holes }: Polygon, corners: readonly Point[]): boolean {
	const places = corners.map(({ x, y }) => ({ inOuter: whereInRing(outer, x, y), inHoles: holes.map((hole) => whereInRing(hole, x, y)) }));
	const { inOuter, inHoles } =
		places.find((place) => place.inOuter !== 0 && !place.inHoles.includes(0)) ?? (places[0] as (typeof places)[0]);
	return inOuter >= 0 && inHoles.every((where) => where < 0);
}

/** The parts of the polygon in the box, or undefined if no part of the border goes through it. */
export function clip(polygon: Polygon, box: Box): Clipping | undefined {
	return clipOn(PLANE, polygon, box);
}

/** The same, but points in cells of a grid next to each other are one place, as if the box was a polygon too. */
export function clipOnGrid({ outer, holes }: Polygon, box: Box, precision: Precision): Clipping | undefined {
	const place = gridFor(boxAround([{ box }, { box: boxAroundPoints(outer) }]), precision);
	const surface: Surface = { place, toleranceAt: () => 1, precision };
	const parts = clipOn(surface, { outer: outer.map(place), holes: holes.map((hole) => hole.map(place)) }, box);
	return parts && { outers: parts.outers.map((ring) => ring.map(real)), holes: parts.holes.map((ring) => ring.map(real)) };
}

function clipOn(surface: Surface, polygon: Polygon, box: Box): Clipping | undefined {
	const circuit = new Circuit(cornersOf(box).map(surface.place), surface);
	const corners = circuit.corners.map(({ point }) => point);
	const [outerTurns, ...holeTurns] = boxTurnsOf(polygon, circuit.box, corners, surface) as [BoxTurn[], ...BoxTurn[][]];
	const found: Chain[] = [];
	const holes = polygon.holes.filter((hole, i) => !addChains(hole, holeTurns[i] as BoxTurn[], circuit, found));
	const isOuterInside = !addChains(polygon.outer, outerTurns, circuit, found);
	const isTouchingHole = ({ points, entry, exit }: Chain) => circuit.distance(exit.at, entry.at) === 0 && areaOf(points) < 0;
	holes.push(...found.filter(isTouchingHole).map(({ points }) => points));
	const chains = found.filter((chain) => !isTouchingHole(chain));
	if (chains.length === 0) {
		if (isOuterInside) return { outers: [polygon.outer], holes };
		if (holes.length === 0) return undefined;
		return { outers: isCovered(polygon, corners) ? [[...corners, corners[0] as Point]] : [], holes };
	}
	// Turns in the middle of a side stay in the new rings.
	const passed = [outerTurns, ...holeTurns].flat().filter(({ operations }) => goesInside(operations[1]));
	const steps: Step[] = [
		...circuit.corners.map(({ point, at }) => ({ point, at, order: Number.POSITIVE_INFINITY, isCorner: true })),
		...passed.map(({ point, order }) => ({ point, at: circuit.placeOf(point).at, order, isCorner: false })),
	];
	const outers: Ring[] = [];
	for (const chain of chains) {
		if (chain.isUsed) continue;
		const ring = ringFrom(chain, chains, steps, circuit);
		// Areas always have 64 bits.
		if (ring && ring.length >= 4 && areaOf(ring.map(real)) > Number.EPSILON) outers.push(ring);
	}
	return { outers, holes };
}
