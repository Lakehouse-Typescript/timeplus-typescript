import { type Column, type ColumnArray, ColumnTuple, type ColumnVector, concatColumns } from "../../columns/index.ts";
import { Block } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { areaOf, normalize, type Point, type Polygon, type Ring, whereInRing } from "../../functions/numbers/geo/polygon/plane.ts";
import { castColumn } from "../../interpreter/cast.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { unstableSort } from "../../processors/sort/unstable.ts";
import { type DataType, parseType, types } from "../../types/index.ts";
import { Dictionary, type DictionaryArguments, type Found } from "../dictionary.ts";
import { columnSize } from "../memory.ts";
import { type GridOptions, PolygonGrid } from "../polygon-index.ts";
import { registerComplexLayout } from "./registry.ts";

/** A key is a list of polygons, or the outer ring of one. A point is an array of two numbers or a tuple. */
const KEY_TYPES = [
	"array(array(array(array(float64))))",
	"array(array(array(tuple(float64, float64))))",
	"array(array(float64))",
	"array(tuple(float64, float64))",
];

const POINT_BYTES = 8;

const badArguments = (message: string): DbError => new DbError("BAD_ARGUMENTS", message);

/** The two coordinates of all points in a column, with 32 bits. */
function readPoints(column: Column): readonly [Float32Array, Float32Array] {
	const numbers = (part: Column) => (part as ColumnVector).data.subarray(0, part.size) as Float64Array;
	if (column instanceof ColumnTuple)
		return [new Float32Array(numbers(column.elements[0]!)), new Float32Array(numbers(column.elements[1]!))];
	const { data, offsets } = column as ColumnArray;
	for (let i = 0; i < column.size; i++) if (offsets[i + 1]! - offsets[i]! !== 2) throw badArguments("All points should be two-dimensional");
	const all = numbers(data);
	const every = (start: number) => Float32Array.from({ length: column.size }, (_, i) => all[2 * i + start]!);
	return [every(0), every(1)];
}

/** The parts of an array column by row. */
function rangesOf(column: ColumnArray): (readonly [number, number])[] {
	return Array.from({ length: column.size }, (_, row) => [column.offsets[row]!, column.offsets[row + 1]!]);
}

/** The polygons of each row. */
function readPolygons(column: ColumnArray, isSimple: boolean): Polygon[][] {
	const levels = isSimple ? [column] : [column, column.data as ColumnArray, (column.data as ColumnArray).data as ColumnArray];
	const ringColumn = levels[levels.length - 1]!;
	const rings = rangesOf(ringColumn);
	if (rings.some(([start, end]) => end - start < 3)) {
		throw badArguments("Every ring included in a polygon or excluded from it should contain at least 3 points");
	}
	const [xs, ys] = readPoints(ringColumn.data);
	const readRing = ([start, end]: readonly [number, number]): Ring => {
		const points: Point[] = [];
		for (let i = start; i < end; i++) points.push({ x: xs[i]!, y: ys[i]! });
		return points;
	};
	const readPolygon = (list: readonly (readonly [number, number])[]): Polygon[] => {
		const [outer, ...holes] = list.map(readRing);
		return outer ? [{ outer, holes }] : [];
	};
	if (isSimple) return rings.map((ring) => readPolygon([ring]));
	const polygons = rangesOf(levels[1]!).map(([start, end]) => rings.slice(start, end));
	return rangesOf(column).map(([start, end]) => polygons.slice(start, end).flatMap(readPolygon));
}

/** Points on the border are in the polygon. */
const hasPoint = ({ outer, holes }: Polygon, x: number, y: number): boolean =>
	whereInRing(outer, x, y) >= 0 && holes.every((hole) => whereInRing(hole, x, y) <= 0);

/** Keys are polygons, and a point finds the smallest one that it is in. */
class PolygonDictionary extends Dictionary {
	override readonly readerName = "SourceFromSingleChunk";
	readonly typeName = "polygon";
	readonly #isSimple: boolean;
	readonly #keepsKey: boolean;
	readonly #grid: GridOptions | undefined;
	/** The key if it is kept, and the attributes. */
	#key: Column;
	#columns: readonly Column[];
	#pointCount = 0;
	/** Gives the row of a point. */
	#find: (x: number, y: number) => number = () => -1;

	constructor(args: DictionaryArguments, isSimple: boolean, keepsKey: boolean, grid?: GridOptions) {
		super(args);
		this.#isSimple = isSimple;
		this.#keepsKey = keepsKey;
		this.#grid = grid;
		const { key, attributes } = this.structure;
		this.#key = key![0]!.type.createColumn();
		this.#columns = attributes.map(({ type }) => type.createColumn());
	}

	async load(): Promise<void> {
		const parts: Column[][] = [];
		const polygons: Polygon[] = [];
		const rows: number[] = [];
		let row = 0;
		for await (const { columns } of await this.source.loadAll()) {
			const full = columns.map(({ column }) => column.full());
			for (const list of readPolygons(full[0] as ColumnArray, this.#isSimple)) {
				for (const polygon of list) {
					normalize(polygon);
					polygons.push(polygon);
					rows.push(row);
				}
				row++;
			}
			parts.push(full);
		}
		if (parts.length > 0) {
			const [key, ...columns] = parts[0]!.map((_, i) => concatColumns(parts.map((part) => part[i]!)));
			this.#columns = columns;
			if (this.#keepsKey) this.#key = key!;
		}
		this.#makeIndex(polygons, rows);
	}

	#makeIndex(polygons: readonly Polygon[], rows: readonly number[]): void {
		const areas = polygons.map(({ outer, holes }) => holes.reduce((sum, hole) => sum + areaOf(hole), areaOf(outer)));
		const order = Uint32Array.from(polygons.keys());
		unstableSort(order, 0, order.length, (a, b) => areas[a]! < areas[b]!);
		const sorted = Array.from(order, (i) => polygons[i]!);
		for (const { outer, holes } of sorted) this.#pointCount += holes.reduce((sum, { length }) => sum + length, outer.length);
		const grid = this.#grid && new PolygonGrid(sorted, this.#grid);
		const find = grid
			? (x: number, y: number) => grid.find(x, y)
			: (x: number, y: number) => sorted.findIndex((polygon) => hasPoint(polygon, x, y));
		this.#find = (x, y) => rows[order[find(x, y)]!] ?? -1;
	}

	/** Lookups have a point. */
	override convertKeys(columns: readonly Column[], given: readonly DataType[], context: QueryContext): Column[] {
		if (columns.length !== 2) {
			const expected = "expected two columns of coordinates with type float64";
			throw new DbError("TYPE_MISMATCH", `Dictionary ${this.fullName} key lookup structure does not match, ${expected}`);
		}
		const { float64 } = types;
		return columns.map((column, i) => (given[i]!.equals(float64) ? column : castColumn(column, given[i]!, float64, context, "accurate")));
	}

	find(keys: readonly Column[]): Found {
		const [xs, ys] = keys.map((column) => (column.full() as ColumnVector).data as Float64Array) as [Float64Array, Float64Array];
		const places = new Int32Array(keys[0]!.size);
		for (let row = 0; row < places.length; row++) {
			const [x, y] = [xs[row]!, ys[row]!];
			if (Number.isNaN(x) || Number.isNaN(y)) throw badArguments("PolygonDictionary input point component must not be NaN");
			if (!Number.isFinite(x) || !Number.isFinite(y)) throw badArguments("PolygonDictionary input point component must not be infinite");
			places[row] = this.#find(Math.fround(x), Math.fround(y));
		}
		return { places, column: (attribute) => this.#columns[attribute]! };
	}

	override checkRead(): void {
		if (this.#keepsKey) return;
		const message = "Set `store_polygon_key_column` setting in dictionary configuration to true to support reading from PolygonDictionary.";
		throw new DbError("UNSUPPORTED_METHOD", message);
	}

	*read(names: readonly string[]): Iterable<Block> {
		const [key] = this.structure.keyHeader;
		const columns = names.map((name) => {
			if (name === key!.name) return { ...key!, column: this.#key };
			const index = this.structure.indexOf(name);
			return { name, type: this.structure.attributes[index]!.type, column: this.#columns[index]! };
		});
		yield new Block(columns, this.elementCount);
	}

	get elementCount(): number {
		return this.#columns[0]?.size ?? 0;
	}

	override get loadFactor(): number {
		return 1;
	}

	get bytesAllocated(): number {
		return [this.#key, ...this.#columns].reduce((sum, column) => sum + columnSize(column), POINT_BYTES * this.#pointCount);
	}
}

/** A layout, and whether it divides the plane into cells. */
function registerPolygons(name: string, grid?: Pick<GridOptions, "isCut">): void {
	registerComplexLayout(name, (args) => {
		const { layoutOptions, structure } = args.config;
		if (!structure.key) throw badArguments("'key' is required for a polygon dictionary");
		if (structure.key.length !== 1) throw badArguments("The 'key' should consist of a single attribute for a polygon dictionary");
		const { type } = structure.key[0]!;
		const kind = KEY_TYPES.findIndex((text) => parseType(text).equals(type));
		if (kind < 0) {
			const allowed = KEY_TYPES.map((text) => `${text} `).join("");
			throw badArguments(`The key type ${type.name} is not one of the following allowed types for a polygon dictionary: ${allowed}`);
		}
		const keepsKey = layoutOptions.flag("store_polygon_key_column", false);
		if (structure.range) {
			const message = "elements range_min and range_max should be defined only for a dictionary of layout 'range_hashed'";
			throw badArguments(`${args.table.id.uuid ?? args.config.name}: ${message}`);
		}
		const options = grid && {
			...grid,
			depth: layoutOptions.number("max_depth", 5),
			mostPolygons: layoutOptions.number("min_intersections", 1),
		};
		return new PolygonDictionary(args, kind > 1, keepsKey, options);
	});
}

registerPolygons("polygon_simple");
registerPolygons("polygon_index_each", { isCut: false });
registerPolygons("polygon_index_cell", { isCut: true });
registerPolygons("polygon", { isCut: true });
