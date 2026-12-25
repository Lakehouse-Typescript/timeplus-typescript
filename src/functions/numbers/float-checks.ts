/** Questions about floats: `is_nan`, `is_finite`, `is_infinite` and `if_not_finite`. */
import { ColumnVector } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { types } from "../../types/index.ts";
import { argument, callFunction, getFunction, register } from "../core/define.ts";
import { numberShape } from "../core/numbers.ts";
import { type FunctionDefinition, resolveReturnType } from "../function.ts";

type FloatLoop = (values: Float32Array | Float64Array, out: Uint8Array) => void;

function floatCheck(name: string, check: FloatLoop, integers: 0 | 1): FunctionDefinition {
	return {
		name,
		arity: 1,
		cheap: true,
		dynamicResult: types.uint8,
		returnType([arg]) {
			const shape = numberShape(arg!.type);
			if (!shape || shape.bytes > 8) throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Argument for function ${name} must be a number`);
			return types.bool;
		},
		execute([arg], _resultType, rows) {
			const result = new Uint8Array(rows);
			const { data } = arg!.column.full() as ColumnVector;
			if (data instanceof Float32Array || data instanceof Float64Array) check(data, result);
			else result.fill(integers);
			return new ColumnVector("u8", result);
		},
	};
}

const isFinite = floatCheck(
	"is_finite",
	(values, out) => {
		for (let i = 0; i < out.length; i++) out[i] = values[i]! - values[i]! === 0 ? 1 : 0;
	},
	1,
);

/** `if(is_finite(x), x, y)` */
const ifNotFinite: FunctionDefinition = {
	name: "if_not_finite",
	arity: 2,
	ownNulls: true,
	cheap: true,
	returnType(args, context) {
		const condition = { name: "", type: resolveReturnType(isFinite, [args[0]!], context), constant: undefined };
		return resolveReturnType(getFunction("if"), [condition, ...args], context);
	},
	execute(args, _resultType, rows, context) {
		const condition = callFunction(isFinite, [args[0]!], rows, context);
		return callFunction("if", [argument(condition.type, condition.column), ...args], rows, context).column;
	},
};

register(
	isFinite,
	floatCheck(
		"is_infinite",
		(values, out) => {
			for (let i = 0; i < out.length; i++) out[i] = Math.abs(values[i]!) === Number.POSITIVE_INFINITY ? 1 : 0;
		},
		0,
	),
	floatCheck(
		"is_nan",
		(values, out) => {
			for (let i = 0; i < out.length; i++) out[i] = Number.isNaN(values[i]!) ? 1 : 0;
		},
		0,
	),
	ifNotFinite,
);
