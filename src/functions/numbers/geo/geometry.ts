/**
 * Functions on shapes: `polygon_*`, `polygons_*`, `wkt`, `svg` and `read_wkt_*`. Proton knows their names, but not the types `point`, `ring`, `polygon`
 * and `multi_polygon` that they are made for, so each call with proper arguments ends with an error about the missing type.
 */
import { DbError } from "../../../common/errors.ts";
import { type DataType, parseType, types } from "../../../types/index.ts";
import { register } from "../../core/define.ts";
import type { ArgumentInfo, FunctionDefinition } from "../../function.ts";

interface ShapeFunction {
	readonly arity?: number;
	/** The type of the result, or the name of a type of shapes. */
	readonly result: DataType | string;
	/** The type of the result for dynamic arguments. */
	readonly dynamicResult?: DataType;
	readonly check?: (args: readonly ArgumentInfo[]) => void;
}

const numberOfOne: ShapeFunction = { arity: 1, result: types.float64, dynamicResult: types.float64 };
const numberOfTwo: ShapeFunction = { arity: 2, result: types.float64, dynamicResult: types.float64 };
const questionOfTwo: ShapeFunction = { arity: 2, result: types.bool, dynamicResult: types.uint8 };
const shapeOfTwo: ShapeFunction = { arity: 2, result: "multi_polygon" };

function readsText(result: string): ShapeFunction {
	const check = ([text]: readonly ArgumentInfo[]) => {
		if (text!.type.id !== "string") throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "First argument should be String");
	};
	return { arity: 1, result, check };
}

function checkSvg({ length, 1: style }: readonly ArgumentInfo[]): void {
	if (length > 2) throw new DbError("TOO_MANY_ARGUMENTS_FOR_FUNCTION", "Too many arguments");
	if (length === 0) throw new DbError("TOO_FEW_ARGUMENTS_FOR_FUNCTION", "Too few arguments");
	if (style && style.type.id !== "string") throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Second argument should be string");
}

const shapeFunctions: Record<string, ShapeFunction> = {
	polygon_area_cartesian: numberOfOne,
	polygon_area_spherical: numberOfOne,
	polygon_convex_hull_cartesian: { arity: 1, result: "polygon" },
	polygon_perimeter_cartesian: numberOfOne,
	polygon_perimeter_spherical: numberOfOne,
	polygons_distance_cartesian: numberOfTwo,
	polygons_distance_spherical: numberOfTwo,
	polygons_equals_cartesian: questionOfTwo,
	polygons_intersection_cartesian: shapeOfTwo,
	polygons_intersection_spherical: shapeOfTwo,
	polygons_sym_difference_cartesian: shapeOfTwo,
	polygons_sym_difference_spherical: shapeOfTwo,
	polygons_union_cartesian: shapeOfTwo,
	polygons_union_spherical: shapeOfTwo,
	polygons_within_cartesian: questionOfTwo,
	polygons_within_spherical: questionOfTwo,
	read_wkt_multi_polygon: readsText("multi_polygon"),
	read_wkt_point: readsText("point"),
	read_wkt_polygon: readsText("polygon"),
	read_wkt_ring: readsText("ring"),
	svg: { result: types.string, dynamicResult: types.string, check: checkSvg },
	wkt: { arity: 1, result: types.string, dynamicResult: types.string },
};

register(
	...Object.entries(shapeFunctions).map(
		([name, { arity, result, dynamicResult, check }]): FunctionDefinition => ({
			name,
			...(arity && { arity }),
			...(dynamicResult && { dynamicResult }),
			returnType(args) {
				check?.(args);
				return typeof result === "string" ? parseType(result) : result;
			},
			execute() {
				throw new DbError("UNKNOWN_TYPE", "Unknown data type family: point. Maybe you meant: ['uint']");
			},
		}),
	),
);
