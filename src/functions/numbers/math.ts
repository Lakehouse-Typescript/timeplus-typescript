/** Mathematical functions of one or two numbers, and `pi` and `e`. */
import { type Column, ColumnVector } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { isDecimal, types } from "../../types/index.ts";
import { fromScaled } from "../core/convert-numbers.ts";
import { register } from "../core/define.ts";
import { chunkSize, doubleSource, numberShape } from "../core/numbers.ts";
import type { Argument, FunctionDefinition } from "../function.ts";
import * as libm from "./libm/index.ts";

type Unary = (x: number) => number;
type Binary = (x: number, y: number) => number;

function toDoubles({ column, type }: Argument, rows: number): Column {
	return isDecimal(type) ? fromScaled(column.full(), type, "f64", rows) : column.full();
}

function illegalType(name: string, type: { name: string }): never {
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${type.name} of argument of function ${name}`);
}

function unary(name: string, f: Unary, options: Partial<FunctionDefinition> = {}): FunctionDefinition {
	return {
		name,
		...options,
		arity: 1,
		cheap: true,
		dynamicResult: types.float64,
		returnType([arg]) {
			const { type } = arg!;
			if (!numberShape(type) && !isDecimal(type)) illegalType(name, type);
			return types.float64;
		},
		execute([arg], _resultType, rows) {
			const read = doubleSource(toDoubles(arg!, rows));
			const result = new Float64Array(rows);
			for (let start = 0; start < rows; start += chunkSize) {
				const count = Math.min(chunkSize, rows - start);
				const values = read(start, count);
				for (let i = 0; i < count; i++) result[start + i] = f(values[i]!);
			}
			return new ColumnVector("f64", result);
		},
	};
}

function binary(name: string, f: Binary, options: Partial<FunctionDefinition> = {}): FunctionDefinition {
	return {
		name,
		...options,
		arity: 2,
		cheap: true,
		dynamicResult: types.float64,
		returnType(args) {
			for (const { type } of args) {
				const shape = numberShape(type);
				if (!shape || shape.bytes > 8) illegalType(name, type);
			}
			return types.float64;
		},
		execute([a, b], _resultType, rows) {
			const left = doubleSource(a!.column);
			const right = doubleSource(b!.column);
			const result = new Float64Array(rows);
			for (let start = 0; start < rows; start += chunkSize) {
				const count = Math.min(chunkSize, rows - start);
				const x = left(start, count);
				const y = right(start, count);
				for (let i = 0; i < count; i++) result[start + i] = f(x[i]!, y[i]!);
			}
			return new ColumnVector("f64", result);
		},
	};
}

function mathConstant(name: string, value: number): FunctionDefinition {
	return {
		name,
		arity: 0,
		cheap: true,
		deterministic: false,
		returnType: () => types.float64,
		execute: (_args, resultType, rows) => resultType.constant(value, rows),
	};
}

register(
	unary("sqrt", Math.sqrt),
	unary("cbrt", libm.cbrt),
	unary("exp", libm.exp),
	unary("exp2", libm.exp2),
	unary("exp10", libm.exp10),
	unary("log", libm.log, { aliases: ["ln"] }),
	unary("log2", libm.log2),
	unary("log10", libm.log10),
	unary("log1p", libm.log1p),
	unary("sigmoid", libm.sigmoid),
	unary("sin", libm.sin),
	unary("cos", libm.cos),
	unary("tan", libm.tan),
	unary("asin", libm.asin),
	unary("acos", libm.acos),
	unary("atan", libm.atan),
	unary("sinh", libm.sinh),
	unary("cosh", libm.cosh),
	unary("tanh", libm.tanh),
	unary("asinh", libm.asinh),
	unary("acosh", libm.acosh),
	unary("atanh", libm.atanh),
	unary("erf", libm.erf),
	unary("erfc", libm.erfc),
	unary("lgamma", libm.lgamma),
	unary("tgamma", libm.tgamma),
	unary("degrees", (x) => x * (180 / Math.PI)),
	unary("radians", (x) => x * (Math.PI / 180)),
	binary("pow", libm.pow, { aliases: ["power"] }),
	binary("atan2", libm.atan2),
	binary("hypot", libm.hypot),
	// biome-ignore lint/complexity/useMathMinMax: Math.max treats nan in another way
	binary("max2", (a, b) => (a > b ? a : b)),
	// biome-ignore lint/complexity/useMathMinMax: Math.min treats nan in another way
	binary("min2", (a, b) => (a < b ? a : b)),
	mathConstant("pi", Math.PI),
	mathConstant("e", Math.E),
);
