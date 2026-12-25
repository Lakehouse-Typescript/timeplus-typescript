/** Finds where the border of a polygon meets itself. The parts of the border are compared in the same order as in Boost.Geometry. */
import { type Box, type Boxed, boxAroundPoints, boxesMeet, forEachPair } from "./boxes.ts";
import { nextDifferent, type Point, type Polygon, type Ring, samePoint } from "./plane.ts";
import { type Corner, type Turn, turnsOf } from "./turns.ts";

/** A turn between two segments. The outer ring has the number -1, the holes count from 0. */
export interface SelfTurn extends Turn {
	readonly rings: readonly [number, number];
	readonly segments: readonly [number, number];
}

/** Some segments in a row that all go in the same directions. */
interface Section extends Boxed {
	readonly ring: Ring;
	readonly ringIndex: number;
	/** The number of its first segment, and the same without counting segments of no length. */
	readonly first: number;
	readonly firstDistinct: number;
	readonly end: number;
	/** 1 to the right, -1 to the left. */
	readonly direction: number;
	/** Several equal points in a row. They meet nothing, but they count when the sections are divided into groups. */
	readonly isPoint: boolean;
}

const LONGEST_SECTION = 10;

function sectionsOf(ring: Ring, ringIndex: number): Section[] {
	const sections: Section[] = [];
	let first = 0;
	let distinct = 0;
	let firstDistinct = 0;
	let current: readonly [number, number] | undefined;
	const finish = (end: number) => {
		if (end === first) return;
		const [direction] = current ?? [0];
		const box = boxAroundPoints(ring.slice(first, end + 1));
		sections.push({ ring, ringIndex, first, firstDistinct, end, direction, isPoint: !current, box });
	};
	for (let i = 0; i + 1 < ring.length; i++) {
		const from = ring[i] as Point;
		const to = ring[i + 1] as Point;
		const isPoint = samePoint(from, to);
		const directions = isPoint ? undefined : ([Math.sign(to.x - from.x), Math.sign(to.y - from.y)] as const);
		const isSame = directions?.[0] === current?.[0] && directions?.[1] === current?.[1];
		if (!isSame || i - first > LONGEST_SECTION) {
			finish(i);
			first = i;
			firstDistinct = distinct;
			current = directions;
		}
		if (!isPoint) distinct++;
	}
	finish(ring.length - 1);
	return sections;
}

/** The point behind the end of a segment; the first point of a ring is also its last one. */
function pointAfter(ring: Ring, segment: number): Point {
	const next = nextDifferent(ring, segment + 1);
	return ring[next < ring.length ? next : nextDifferent(ring, 0)] as Point;
}

const isBehind = (direction: number, x: number, [left, right]: Box) => (direction === 1 && x > right) || (direction === -1 && x < left);
const isBefore = (direction: number, x: number, box: Box) => isBehind(-direction, x, box);

/** Calls back with the number of each segment that comes near the box, and its place without counting those of no length. */
function eachNear(section: Section, box: Box, visit: (segment: number, distinct: number) => boolean): boolean {
	const { ring, first, firstDistinct, end, direction } = section;
	let i = first;
	while (i < end && isBefore(direction, (ring[i + 1] as Point).x, box)) i++;
	for (; i < end && !isBehind(direction, (ring[i] as Point).x, box); i++) if (!visit(i, firstDistinct + i - first)) return false;
	return true;
}

const WIDTH = 10_000_000;

/** Puts the polygon on a grid of whole numbers, so that all further questions have exact answers. */
function toGrid({ outer, holes }: Polygon): Ring[] {
	const [left, right, bottom, top] = boxAroundPoints(outer);
	const size = Math.max(right - left, top - bottom);
	const scale = size === 0 || size >= WIDTH || !Number.isFinite(size) ? 1 : Math.trunc(0.5 + WIDTH / size);
	const round = (value: number) => Math.trunc(value < 0 ? value - 0.5 : value + 0.5);
	const place = (point: Point): Point => ({
		x: round((point.x - left) * scale - WIDTH / 2),
		y: round((point.y - bottom) * scale - WIDTH / 2),
		real: point,
	});
	return [outer, ...holes].map((ring) => ring.map(place));
}

/** All turns, up to the first one that is not wanted. */
export function selfTurns(polygon: Polygon, isWanted: (turn: SelfTurn) => boolean): { turns: SelfTurn[]; isComplete: boolean } {
	const sections = toGrid(polygon).flatMap((ring, i) => sectionsOf(ring, i - 1));
	const turns: SelfTurn[] = [];
	const cornerAt = (ring: Ring, segment: number): Corner => [ring[segment] as Point, ring[segment + 1] as Point, pointAfter(ring, segment)];
	const visit = (a: Section, b: Section) => {
		if (a.isPoint || b.isPoint || !boxesMeet(a.box, b.box)) return true;
		return eachNear(a, b.box, (i, distinctI) => {
			const corner = cornerAt(a.ring, i);
			return eachNear(b, a.box, (j, distinctJ) => {
				const areNeighbours = distinctJ === distinctI + 1 || (i === 0 && j >= a.ring.length - 2);
				if (a.ringIndex === b.ringIndex && areNeighbours) return true;
				const found = turnsOf(corner, cornerAt(b.ring, j)).map(
					(turn): SelfTurn => ({ ...turn, rings: [a.ringIndex, b.ringIndex], segments: [i, j] }),
				);
				turns.push(...found);
				return found.every(isWanted);
			});
		});
	};
	return { isComplete: forEachPair(sections, visit), turns };
}
