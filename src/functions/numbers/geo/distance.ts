/**
 * The way between two places on earth: `great_circle_angle` in degrees, `great_circle_distance` in meters on a sphere, and `geo_distance` in meters
 * on the ellipsoid WGS-84. The tables, the limits and the rounding to `float32` after each step are those of Proton, and so are the digits.
 */
import { ColumnVector } from "../../../columns/index.ts";
import { DbError } from "../../../common/errors.ts";
import { isDecimal, types } from "../../../types/index.ts";
import { castColumn } from "../../core/cast.ts";
import { register } from "../../core/define.ts";
import { numberShape } from "../../core/numbers.ts";
import type { FunctionDefinition } from "../../function.ts";
import { asin, cos } from "../libm/index.ts";

const single = Math.fround;
const pi = single(Math.PI);
const radiansOfDegree = single(Math.PI / 180);
const radiansOfHalfDegree = single(Math.PI / 360);
/** Of a sphere with the surface of the earth. */
const earthDiameter = single(2 * single(6371007.180918475));

const angleSteps = 1024;
const rootSteps = 512;
const latitudeSteps = 1024;
const square = (x: number) => x * x;
const tableOf = (steps: number, value: (i: number) => number) => Float32Array.from({ length: steps + 1 }, (_, i) => value(i));

interface Tables {
	readonly cosines: Float32Array;
	/** `asin(sqrt(x))` */
	readonly arcs: Float32Array;
	/** Squares of the length of one degree, by latitude. */
	readonly longitudeDegrees: Float32Array;
	readonly longitudeMeters: Float32Array;
	readonly ellipsoidLongitudes: Float32Array;
	readonly ellipsoidLatitudes: Float32Array;
}

let tables: Tables | undefined;

function makeTables(): Tables {
	const latitude = (i: number) => i * (Math.PI / latitudeSteps) - Math.PI * 0.5;
	return {
		cosines: tableOf(angleSteps, (i) => cos((2 * Math.PI * i) / angleSteps)),
		arcs: tableOf(rootSteps, (i) => asin(Math.sqrt(i / rootSteps))),
		longitudeDegrees: tableOf(latitudeSteps, (i) => square(cos(latitude(i)))),
		longitudeMeters: tableOf(latitudeSteps, (i) => square(((earthDiameter * Math.PI) / 360) * cos(latitude(i)))),
		ellipsoidLongitudes: tableOf(latitudeSteps, (i) => {
			const x = latitude(i);
			return square(111415.13 * cos(x) - 94.55 * cos(3 * x) + 0.12 * cos(5 * x));
		}),
		ellipsoidLatitudes: tableOf(latitudeSteps, (i) => {
			const x = latitude(i);
			return square(111132.09 - 566.05 * cos(2 * x) + 1.2 * cos(4 * x));
		}),
	};
}

/** The value of a table between two of its places. */
function between(table: Float32Array, index: number, rest: number): number {
	return single(table[index]! + single(single(table[index + 1]! - table[index]!) * rest));
}

const stepsOfRadian = single(single(angleSteps / pi) / 2);

function fastCos(cosines: Float32Array, x: number, turn: number): number {
	const place = single(Math.abs(x) * stepsOfRadian);
	const index = Math.floor(place);
	return between(cosines, (index + turn) & (angleSteps - 1), single(place - index));
}

/** `asin(sqrt(x))`: a series for small numbers, then a table. */
function fastArc(arcs: Float32Array, x: number): number {
	if (x < single(0.122)) {
		const y = single(Math.sqrt(x));
		const cube = single(single(x * y) * single(0.166666666666666));
		const fifth = single(single(single(x * x) * y) * single(0.075));
		const seventh = single(single(single(single(x * x) * x) * y) * single(0.044642857142857));
		return single(single(single(y + cube) + fifth) + seventh);
	}
	if (x < single(0.948)) {
		const place = single(x * rootSteps);
		const index = Math.floor(place);
		return between(arcs, index, single(place - index));
	}
	return arcNearOne(single(Math.sqrt(x)));
}

const quarterTurn = single(Math.PI / 2);
const restOfQuarterTurn = single(Math.PI / 2 - quarterTurn);
const firstBits = new Float32Array(1);
const firstWord = new Int32Array(firstBits.buffer);

/** The arc sine in single precision for `x` above 0.97: pi / 2 - 2 * asin(sqrt((1 - x) / 2)), in the steps that Sun's library takes. */
function arcNearOne(x: number): number {
	if (x >= 1) return x === 1 ? quarterTurn : Number.NaN;
	const half = single((1 - x) / 2);
	const root = single(Math.sqrt(half));
	const more = single(half * single(1 / 6 + half * (3 / 40 + half * (5 / 112))));
	if (x >= single(0.975)) {
		return single(quarterTurn - single(single(2 * single(root + single(root * more))) - restOfQuarterTurn));
	}
	firstBits[0] = root;
	firstWord[0]! &= 0xfffff000;
	const start = firstBits[0]!;
	const rest = single(single(half - single(start * start)) / single(root + start));
	const small = single(single(2 * root * more) - single(restOfQuarterTurn - 2 * rest));
	return single(quarterTurn / 2 - single(small - single(quarterTurn / 2 - 2 * start)));
}

const difference = (a: number, b: number) => {
	const size = Math.abs(single(a - b));
	return size > 180 ? single(360 - size) : size;
};

type Method = "great_circle_angle" | "great_circle_distance" | "geo_distance";
/** Longitudes, latitudes, longitudes, latitudes */
type Loop = (x1: Float32Array, y1: Float32Array, x2: Float32Array, y2: Float32Array, out: Float32Array) => void;

function distances(method: Method): Loop {
	return (x1, y1, x2, y2, out) => {
		tables ??= makeTables();
		const { cosines, arcs, ellipsoidLatitudes } = tables;
		const longitudes = {
			great_circle_angle: tables.longitudeDegrees,
			great_circle_distance: tables.longitudeMeters,
			geo_distance: tables.ellipsoidLongitudes,
		}[method];
		const latitudeScale = method === "great_circle_angle" ? 1 : single(square(single(single(earthDiameter * pi) / 360)));
		const arcScale = method === "great_circle_angle" ? single(360 / pi) : earthDiameter;
		for (let i = 0; i < out.length; i++) {
			const north = y1[i]!;
			const south = y2[i]!;
			const dy = difference(north, south);
			const dx = difference(x1[i]!, x2[i]!);
			if (dx < 13) {
				// Near enough for a flat map. Its scale is taken from the latitude in the middle.
				const middle = single(single(single(single(north + south) + 180) * latitudeSteps) / 360);
				const whole = Math.trunc(middle);
				const index = whole & (latitudeSteps - 1);
				const rest = single(middle - index);
				const scaleX = between(longitudes, index, rest);
				const scaleY = method === "geo_distance" ? between(ellipsoidLatitudes, index, rest) : latitudeScale;
				out[i] = Math.sqrt(single(single(single(scaleY * dy) * dy) + single(single(scaleX * dx) * dx)));
			} else {
				const sinY = fastCos(cosines, single(dy * radiansOfHalfDegree), -angleSteps / 4);
				const sinX = fastCos(cosines, single(dx * radiansOfHalfDegree), -angleSteps / 4);
				const both = single(fastCos(cosines, single(north * radiansOfDegree), 0) * fastCos(cosines, single(south * radiansOfDegree), 0));
				out[i] = arcScale * fastArc(arcs, single(single(sinY * sinY) + single(both * single(sinX * sinX))));
			}
		}
	};
}

function distanceFunction(name: Method): FunctionDefinition {
	const run = distances(name);
	return {
		name,
		arity: 4,
		returnType(args) {
			args.forEach(({ type }, i) => {
				if (numberShape(type) || isDecimal(type)) return;
				const message = `Illegal type ${type.name} of argument ${i + 1} of function ${name}. Must be numeric`;
				throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
			});
			return types.float32;
		},
		execute(args, _resultType, rows, context) {
			const [x1, y1, x2, y2] = args.map(({ type, column }) => {
				const floats = castColumn(column.full(), type, types.float32, context) as ColumnVector;
				return floats.data as Float32Array;
			});
			const result = new Float32Array(rows);
			run(x1!, y1!, x2!, y2!, result);
			return new ColumnVector("f32", result);
		},
	};
}

register(distanceFunction("great_circle_angle"), distanceFunction("great_circle_distance"), distanceFunction("geo_distance"));
