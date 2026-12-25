/** Boost.Geometry puts two polygons on a grid of whole numbers before it compares them, so that all questions have exact answers. */
import type { Box } from "./boxes.ts";
import type { Point, Precision } from "./plane.ts";

/** The number of cells along the longer side of the box. */
const WIDTH = 10_000_000;

/** Gives the points in a box their places on the grid. */
export function gridFor([left, right, bottom, top]: Box, { round, step }: Precision): (point: Point) => Point {
	const size = Math.max(round(right - left), round(top - bottom));
	const scale = size <= step || size >= WIDTH || !Number.isFinite(size) ? 1 : round(Math.trunc(round(0.5 + round(WIDTH / size))));
	const place = (distance: number) => {
		const value = round(round(round(distance) * scale) - WIDTH / 2);
		return Math.trunc(round(value < 0 ? value - 0.5 : value + 0.5));
	};
	return (point) => ({ x: place(point.x - left), y: place(point.y - bottom), real: point });
}
