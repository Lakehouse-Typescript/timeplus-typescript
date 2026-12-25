/** `point_in_ellipses` */
import { type ColumnConst, ColumnVector } from "../../../columns/index.ts";
import { DbError } from "../../../common/errors.ts";
import { types } from "../../../types/index.ts";
import { register } from "../../core/define.ts";
import type { Argument } from "../../function.ts";

const name = "point_in_ellipses";

/** Four numbers for each ellipse: both coordinates of the centre, and the half axes. */
function readEllipses(args: readonly Argument[]): Float64Array {
	return Float64Array.from(args, ({ type, column }, i) => {
		if (column.isConst) return column.get(0) as number;
		throw new DbError(
			"ILLEGAL_TYPE_OF_ARGUMENT",
			`Illegal type ${type.name} of argument ${i + 3} of function ${name}. Must be const Float64`,
		);
	});
}

function isInside(x: number, y: number, ellipses: Float64Array): boolean {
	for (let i = 0; i < ellipses.length; i += 4) {
		const [centerX, centerY, a, b] = [ellipses[i]!, ellipses[i + 1]!, ellipses[i + 2]!, ellipses[i + 3]!];
		if (!(x <= centerX + a && x >= centerX - a && y <= centerY + b && y >= centerY - b)) continue;
		const p = (x - centerX) / a;
		const q = (y - centerY) / b;
		if (p * p + q * q <= 1) return true;
	}
	return false;
}

register({
	name,
	ownConstants: true,
	dynamicResult: types.uint8,
	returnType(args) {
		if (args.length < 6 || args.length % 4 !== 2) {
			throw new DbError(
				"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
				`Incorrect number of arguments of function ${name}. Must be 2 for your point plus 4 * N for ellipses (x_i, y_i, a_i, b_i).`,
			);
		}
		if (args.length > 10_000) {
			throw new DbError("TOO_MANY_ARGUMENTS_FOR_FUNCTION", `Number of arguments of function ${name} is too large.`);
		}
		args.forEach(({ type }, i) => {
			if (type.id === "float64") return;
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${type.name} of argument ${i + 1} of function ${name}. Must be Float64`);
		});
		return types.uint8;
	},
	execute([x, y, ...rest], resultType, rows) {
		const ellipses = readEllipses(rest);
		if (x!.column.isConst && y!.column.isConst) {
			const [pointX, pointY] = [x!, y!].map(({ column }) => (column as ColumnConst).data.get(0) as number);
			return resultType.constant(isInside(pointX!, pointY!, ellipses) ? 1 : 0, rows);
		}
		if (x!.column.isConst || y!.column.isConst) {
			const [first, second] = [x!, y!].map(({ column }) => (column.isConst ? "const(float64)" : "float64"));
			throw new DbError(
				"ILLEGAL_TYPE_OF_ARGUMENT",
				`Illegal types ${first}, ${second} of arguments 1, 2 of function ${name}. Both must be either const or vector`,
			);
		}
		const [xs, ys] = [x!, y!].map(({ column }) => (column as ColumnVector).data as Float64Array);
		const result = new Uint8Array(rows);
		for (let row = 0; row < rows; row++) result[row] = isInside(xs![row]!, ys![row]!, ellipses) ? 1 : 0;
		return new ColumnVector("u8", result);
	},
});
