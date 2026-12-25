/** Functions for experiments: how many samples they need, and the test of two proportions. */
import { normalPart, normalQuantileAbove } from "../../aggregates/distributions.ts";
import { type Column, type ColumnString, ColumnTuple, ColumnVector } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { type DataType, FloatType, TupleType, types } from "../../types/index.ts";
import { dataOf, register } from "../core/define.ts";
import { convertNumbers } from "../core/convert-numbers.ts";
import type { Argument, FunctionDefinition } from "../function.ts";
import { isNativeNumber, isUnsigned } from "../text/texts.ts";

const floats = (names: readonly string[]) =>
	new TupleType(
		names.map(() => types.float64),
		names,
	);

/** A tuple of floats for every row; `compute` gives nothing where there is no answer. */
function eachRow(rows: number, width: number, compute: (row: number) => readonly number[] | undefined): Column {
	const elements = Array.from({ length: width }, () => new Float64Array(rows).fill(Number.NaN));
	for (let row = 0; row < rows; row++) {
		compute(row)?.forEach((value, i) => {
			elements[i]![row] = value;
		});
	}
	return new ColumnTuple(elements.map((values) => new ColumnVector("f64", values)));
}

const toFloats = ({ column }: Argument, rows: number) =>
	(convertNumbers(column.slice(0, rows).full(), "f64", rows) as ColumnVector).data as Float64Array;
/** The value above which there is `1 - part` of the normal distribution. */
const normalQuantile = (part: number) => -normalQuantileAbove(part);
const isInside = (part: number) => part >= Number.EPSILON && 1 - part >= Number.EPSILON;

const sampleSize = floats(["minimum_sample_size", "detect_range_lower", "detect_range_upper"]);

/** The least effect to detect, the power and the significance are constants; they have to be between 0 and 1. */
function sampleSizeFunction(
	name: string,
	columns: number,
	accepts: (type: DataType) => boolean,
	complaint: (position: number) => string,
	compute: (values: readonly number[], effect: number, power: number, significance: number) => readonly number[],
): FunctionDefinition {
	return {
		name,
		arity: columns + 3,
		ownNulls: true,
		constantArguments: [columns, columns + 1, columns + 2],
		returnType(args) {
			const wrong = args.findIndex(({ type }) => !accepts(type));
			if (wrong >= 0) throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", complaint(wrong + 1));
			return sampleSize;
		},
		execute(args, _type, rows) {
			const given = args.slice(0, columns).map((arg) => toFloats(arg, rows));
			const [effect, power, significance] = args.slice(columns).map((arg) => toFloats(arg, 1)[0]!) as [number, number, number];
			const isPossible = [effect, power, significance].every(isInside);
			const powerQuantile = isPossible ? normalQuantile(power) : 0;
			const significanceQuantile = isPossible ? normalQuantile(1 - significance / 2) : 0;
			return eachRow(rows, 3, (row) => {
				const values = given.map((column) => column[row]!);
				return isPossible && values.every(Number.isFinite) ? compute(values, effect, powerQuantile, significanceQuantile) : undefined;
			});
		},
	};
}

register(
	sampleSizeFunction(
		"min_sample_size_continous",
		2,
		isNativeNumber,
		(position) => `The ${position}th Argument of function min_sample_size_continous must be a number.`,
		(values, effect, power, significance) => {
			const [baseline, sigma] = values as [number, number];
			const difference = baseline * effect;
			const size = (2 * sigma ** 2 * (significance + power) ** 2) / difference ** 2;
			return [size, baseline - difference, baseline + difference];
		},
	),
	sampleSizeFunction(
		"min_sample_size_conversion",
		1,
		(type) => type instanceof FloatType,
		(position) => `The ${position}th argument of function min_sample_size_conversion must be a float.`,
		(values, effect, power, significance) => {
			const before = values[0]!;
			const after = before + effect;
			const middle = (before + after) / 2;
			const spread = Math.sqrt(before * (1 - before) + after * (1 - after));
			const size = (significance * Math.sqrt(2 * middle * (1 - middle)) + power * spread) ** 2 / effect ** 2;
			return [size, before - effect, before + effect];
		},
	),
	{
		name: "proportions_ztest",
		arity: 6,
		ownNulls: true,
		constantArguments: [5],
		returnType(args) {
			const fail = (message: string): never => {
				throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
			};
			const wrong = args.slice(0, 4).findIndex(({ type }) => !isUnsigned(type));
			if (wrong >= 0) fail(`The ${wrong + 1}th Argument of function proportions_ztest must be an unsigned integer.`);
			const [level, variant] = args.slice(4) as [(typeof args)[0], (typeof args)[0]];
			if (!(level.type instanceof FloatType)) {
				fail(`The fifth argument ${level.type.name} of function proportions_ztest should be a float,`);
			}
			if (variant.type.id !== "string" || !variant.constant) {
				fail(`The sixth argument ${variant.type.name} of function proportions_ztest should be a constant string`);
			}
			return floats(["z_statistic", "p_value", "confidence_interval_low", "confidence_interval_high"]);
		},
		execute(args, _type, rows) {
			const variant = (dataOf(args[5]!.column) as ColumnString).get(0);
			if (variant !== "pooled" && variant !== "unpooled") {
				throw new DbError(
					"BAD_ARGUMENTS",
					`The sixth argument ${args[5]!.type.name} of function proportions_ztest must be equal to \`pooled\` or \`unpooled\``,
				);
			}
			const [successesX, successesY, trialsX, trialsY, levels] = args.slice(0, 5).map((arg) => toFloats(arg, rows)) as Float64Array[];
			let lastLevel = Number.NaN;
			let quantile = 0;
			return eachRow(rows, 4, (row) => {
				const [x, y, n, m, level] = [successesX, successesY, trialsX, trialsY, levels].map((column) => column![row]!) as number[];
				if (x === 0 || y === 0 || x! > n! || y! > m! || !(level! >= 0 && level! <= 1)) return undefined;
				const shareX = x! / n!;
				const shareY = y! / m!;
				const difference = shareX - shareY;
				const error = Math.sqrt((shareX * (1 - shareX)) / n! + (shareY * (1 - shareY)) / m!);
				const share = (x! + y!) / (n! + m!);
				const divisor = variant === "unpooled" ? error : Math.sqrt(share * (1 - share) * (1 / n! + 1 / m!));
				const score = difference / divisor;
				if (!Number.isFinite(score)) return undefined;
				if (level !== lastLevel) {
					lastLevel = level!;
					if (level === 1)
						throw new DbError("STD_EXCEPTION", "Error in function boost::math::erfc_inv<double>(double, double): Overflow Error");
					quantile = normalQuantileAbove((1 - level!) / 2);
				}
				const distance = quantile * error;
				return [score, (1 - normalPart(Math.abs(score))) * 2, difference - distance, difference + distance];
			});
		},
	},
);
