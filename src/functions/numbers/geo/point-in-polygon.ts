/** `point_in_polygon` */
import type { Column, ColumnArray, ColumnConst, ColumnTuple } from "../../../columns/index.ts";
import { ColumnVector } from "../../../columns/index.ts";
import { DbError } from "../../../common/errors.ts";
import { ArrayType, type DataType, TupleType, types } from "../../../types/index.ts";
import { castColumn } from "../../core/cast.ts";
import { register } from "../../core/define.ts";
import type { Argument, FunctionContext } from "../../function.ts";
import { isNativeNumber } from "./arguments.ts";
import { gridOf, type PointTest } from "./polygon/grid.ts";
import { normalize, type Polygon, type Ring } from "./polygon/plane.ts";
import { problemOf } from "./polygon/validity.ts";

const name = "point_in_polygon";
const describe = (index: number) => `Argument ${index + 1} for function ${name}`;

const pointType = new TupleType([types.float64, types.float64]);
const ringType = new ArrayType(pointType);
const ringsType = new ArrayType(ringType);

const elementOf = (type: DataType | undefined) => (type instanceof ArrayType ? type.nested : undefined);
const hasHoles = (type: DataType) => elementOf(type) instanceof ArrayType;

function requirePoints(index: number, type: DataType | undefined): void {
	const wrong = (what: string) => new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `${describe(index)} must contain ${what}`);
	if (!(type instanceof TupleType)) throw wrong("a tuple");
	if (type.elements.length !== 2) throw new DbError("BAD_ARGUMENTS", `${describe(index)} must have exactly two elements`);
	type.elements.forEach((element, i) => {
		if (!isNativeNumber(element) && element.id !== "bool") throw wrong(`numeric tuple at position ${i + 1}`);
	});
}

/** Points as two arrays. */
interface Points {
	readonly xs: Float64Array;
	readonly ys: Float64Array;
}

function pointsOf(column: Column): Points {
	const [xs, ys] = (column as ColumnTuple).elements.map((element) => (element as ColumnVector).data as Float64Array);
	return { xs: xs!, ys: ys! };
}

const ringOf = ({ xs, ys }: Points, start: number, end: number): Ring =>
	Array.from({ length: end - start }, (_, i) => ({ x: xs[start + i]!, y: ys[start + i]! }));

const LEAST = -(2n ** 63n);

/** As the processor does it: what does not fit becomes the least number. */
function toInt64(value: number): bigint {
	return value >= -(2 ** 63) && value < 2 ** 63 ? BigInt(Math.trunc(value)) : LEAST;
}

function requireSmall(ring: Ring): Ring {
	for (const { x, y } of ring) {
		if (Math.abs(x) < 2 ** 31 && Math.abs(y) < 2 ** 31) continue;
		const product = toInt64(x) * toInt64(y);
		if (product === BigInt.asIntN(64, product)) continue;
		throw new DbError(
			"BAD_ARGUMENTS",
			"The coordinates of the point are such that subsequent calculations cannot be performed correctly. " +
				"Most likely they are very large in modulus.",
		);
	}
	return ring;
}

/** The first ring that has points is the outer one. */
function polygonFrom(rings: readonly Ring[]): Polygon {
	const first = rings.findIndex((ring) => ring.length > 0);
	return first < 0 ? { outer: [], holes: [] } : { outer: rings[first]!, holes: rings.slice(first + 1) };
}

function polygonInOneColumn(column: Column, type: DataType, context: FunctionContext): Polygon {
	const isNested = hasHoles(type);
	const outer = castColumn(column, type, isNested ? ringsType : ringType, context) as ColumnArray;
	const rings = isNested ? (outer.data as ColumnArray) : outer;
	const points = pointsOf(rings.data);
	const [start, end] = isNested ? [outer.offsets[0]!, outer.offsets[1]!] : [0, 1];
	const list: Ring[] = [];
	for (let i = start; i < end; i++) list.push(requireSmall(ringOf(points, rings.offsets[i]!, rings.offsets[i + 1]!)));
	return polygonFrom(list);
}

function polygonInColumns(args: readonly Argument[], context: FunctionContext): Polygon {
	const rings = args.map(({ column, type }, i) => {
		if (!column.isConst) {
			throw new DbError("BAD_ARGUMENTS", `Multi-argument version of function ${name} works only with const polygon`);
		}
		const { offsets, data } = castColumn((column as ColumnConst).data, type, ringType, context) as ColumnArray;
		const ring = ringOf(pointsOf(data), offsets[0]!, offsets[1]!);
		if (ring.length === 0) throw new DbError("ILLEGAL_COLUMN", `${describe(i + 1)} shouldn't be empty.`);
		return ring;
	});
	return polygonFrom(rings);
}

/** The tests of constant polygons, so that not every block of rows makes them again. */
const known = new WeakMap<Column, { readonly columns: readonly Column[]; readonly isChecked: boolean; readonly test: PointTest }>();

function testOf(args: readonly Argument[], context: FunctionContext): PointTest {
	const isChecked = context.settings.bool("validate_polygons");
	const columns = args.map(({ column }) => (column.isConst ? (column as ColumnConst).data : column));
	const [first] = columns as [Column];
	const earlier = known.get(first);
	const isSame = earlier?.columns.length === columns.length && earlier.columns.every((column, i) => column === columns[i]);
	if (earlier && isSame && earlier.isChecked === isChecked) return earlier.test;

	const polygon = args.length === 1 ? polygonInOneColumn(first, args[0]!.type, context) : polygonInColumns(args, context);
	normalize(polygon);
	const problem = isChecked ? problemOf(polygon) : undefined;
	if (problem) throw new DbError("BAD_ARGUMENTS", `Polygon is not valid: ${problem}`);
	const test = gridOf(polygon);
	known.set(first, { columns, isChecked, test });
	return test;
}

/** Counts the edges to the right of the point, by W. Randolph Franklin. */
function isInRing(x: number, y: number, { xs, ys }: Points, start: number, end: number): boolean {
	if (end - start < 2) return false;
	let isInside = false;
	for (let i = start, before = end - 1; i < end; before = i++) {
		const [x1, y1, x2, y2] = [xs[i]!, ys[i]!, xs[before]!, ys[before]!];
		if (y1 > y !== y2 > y && x < ((x2 - x1) * (y - y1)) / (y2 - y1) + x1) isInside = !isInside;
	}
	return isInside;
}

/** The point must be in the first ring and in none of the others. */
function isInRings(x: number, y: number, points: Points, offsets: Uint32Array, start: number, end: number): boolean {
	for (let i = start; i < end; i++) if (isInRing(x, y, points, offsets[i]!, offsets[i + 1]!) !== (i === start)) return false;
	return true;
}

/** Tests points against a polygon in each row. */
function testRows(polygon: Argument, xs: Float64Array, ys: Float64Array, rows: number, context: FunctionContext): Uint8Array {
	const isNested = hasHoles(polygon.type);
	const outer = castColumn(polygon.column, polygon.type, isNested ? ringsType : ringType, context) as ColumnArray;
	const rings = isNested ? (outer.data as ColumnArray) : outer;
	const points = pointsOf(rings.data);
	const isOnePoint = xs.length === 1;
	const result = new Uint8Array(rows);
	for (let row = 0; row < rows; row++) {
		const [x, y] = isOnePoint ? [xs[0]!, ys[0]!] : [xs[row]!, ys[row]!];
		const [start, end] = isNested ? [outer.offsets[row]!, outer.offsets[row + 1]!] : [row, row + 1];
		result[row] = isInRings(x, y, points, rings.offsets, start, end) ? 1 : 0;
	}
	return result;
}

register({
	name,
	ownConstants: true,
	dynamicResult: types.uint8,
	returnType(args) {
		if (args.length < 2) throw new DbError("TOO_FEW_ARGUMENTS_FOR_FUNCTION", "Too few arguments");
		const [point, ...rings] = args.map(({ type }) => type);
		requirePoints(0, point);
		rings.forEach((ring, i) => {
			const wanted = rings.length === 1 ? "an array of tuples or an array of arrays of tuples." : "an array of tuples";
			if (!(ring instanceof ArrayType)) throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `${describe(i + 1)} must contain ${wanted}`);
			requirePoints(i + 1, rings.length === 1 && hasHoles(ring) ? elementOf(ring.nested) : ring.nested);
		});
		return types.bool;
	},
	execute([point, ...polygon], resultType, rows, context) {
		const isOnePoint = point!.column.isConst;
		const column = isOnePoint ? (point!.column as ColumnConst).data : point!.column;
		if (!polygon[0]!.column.isConst) {
			if (polygon.length > 1) {
				throw new DbError("BAD_ARGUMENTS", `Multi-argument version of function ${name} works only with const polygon`);
			}
			const { xs, ys } = pointsOf(castColumn(column, point!.type, pointType, context));
			return new ColumnVector("u8", testRows(polygon[0]!, xs, ys, rows, context));
		}
		const test = testOf(polygon, context);
		const { xs, ys } = pointsOf(castColumn(column, point!.type, pointType, context));
		if (isOnePoint) return resultType.constant(test(xs[0]!, ys[0]!) ? 1 : 0, rows);
		const result = new Uint8Array(rows);
		for (let row = 0; row < rows; row++) result[row] = test(xs[row]!, ys[row]!) ? 1 : 0;
		return new ColumnVector("u8", result);
	},
});
