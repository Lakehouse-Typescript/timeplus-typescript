/** Functions that give other numbers and texts each time. Two calls that are written alike are one call and give the same. */
import { ColumnVector } from "../../../columns/index.ts";
import { DbError } from "../../../common/errors.ts";
import { type DataType, types } from "../../../types/index.ts";
import { register } from "../../core/define.ts";
import { bigintReader, numberShape } from "../../core/numbers.ts";
import type { Argument, FunctionDefinition } from "../../function.ts";
import { type Sampler, samplers } from "./distributions.ts";
import { fillRandom, isRandom, randomUnit, randomWord } from "./source.ts";
import "./in-type.ts";
import "./texts.ts";

/** A function without arguments, or with one that has no meaning and keeps two calls apart. */
function randomNumbers(name: string, type: DataType, makeColumn: (rows: number) => ColumnVector): FunctionDefinition {
	return {
		name,
		...isRandom,
		ownNulls: true,
		returnType(args) {
			if (args.length <= 1) return type;
			throw new DbError(
				"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
				`Number of arguments for function ${name} doesn't match: passed ${args.length}, should be 0 or 1.`,
			);
		},
		execute: (_args, _resultType, rows) => makeColumn(rows),
	};
}

const rand = randomNumbers("rand", types.uint32, (rows) => {
	const data = new Uint32Array(rows);
	fillRandom(new Int32Array(data.buffer));
	return new ColumnVector("u32", data);
});

const rand64 = randomNumbers("rand64", types.uint64, (rows) => {
	const data = new BigUint64Array(rows);
	fillRandom(new Int32Array(data.buffer));
	return new ColumnVector("u64", data);
});

const randCanonical = randomNumbers("rand_canonical", types.float64, (rows) => {
	const data = new Float64Array(rows);
	for (let row = 0; row < rows; row++) data[row] = randomUnit();
	return new ColumnVector("f64", data);
});

/** One number for the whole query. */
const randConstant: FunctionDefinition = {
	...randomNumbers("rand_constant", types.uint32, (rows) => new ColumnVector("u32", new Uint32Array(rows).fill(randomWord()))),
	deterministicInQuery: true,
	constantResult: (_args, resultType) => resultType.constant(randomWord() >>> 0, 1).data,
};

const wholeParameters = new Set(["binomial 0", "negative_binomial 0", "poisson 0"]);
const probabilities = new Set(["bernoulli 0", "binomial 1", "negative_binomial 1"]);

const resultTypes: Record<string, DataType> = {
	bernoulli: types.uint8,
	binomial: types.uint64,
	negative_binomial: types.uint64,
	poisson: types.uint64,
};

/** Reads a parameter of a distribution and checks that it makes sense. */
function parameterReader({ column, type }: Argument, distribution: string, position: number): (row: number) => number {
	const isWhole = wholeParameters.has(`${distribution} ${position}`);
	const isProbability = probabilities.has(`${distribution} ${position}`);
	const data = column.isConst ? column : column.full();
	const read = numberShape(type)!.float ? (row: number) => Number(data.get(row)) : bigNumbers(data);
	return (row) => {
		let value = read(row);
		if (isWhole) {
			if (!Number.isFinite(value)) throw new DbError("CANNOT_CONVERT_TYPE", "Cannot convert infinite value to integer type");
			if (value < 0 || value > 2 ** 64) {
				throw new DbError("CANNOT_CONVERT_TYPE", "Cannot convert out of range floating point value to integer type");
			}
			value = Math.trunc(value);
		} else if (!Number.isFinite(value)) {
			throw new DbError("BAD_ARGUMENTS", `Parameter number ${position} of function rand_${distribution} cannot be NaN of infinite`);
		}
		if (isProbability && (value < 0 || value > 1)) {
			const problem = "should be inside [0, 1] because it is a probability";
			throw new DbError("BAD_ARGUMENTS", `Argument of function rand_${distribution} ${problem}`);
		}
		return value;
	};
}

function bigNumbers(column: Argument["column"]): (row: number) => number {
	const read = bigintReader(column);
	return (row) => Number(read(row));
}

function distributionFunction(distribution: string, makeSampler: (first: number, second: number) => Sampler): FunctionDefinition {
	const name = `rand_${distribution}`;
	const count = makeSampler.length;
	const type = resultTypes[distribution] ?? types.float64;
	return {
		name,
		...isRandom,
		category: "Distribution",
		returnType(args) {
			if (args.length !== count && args.length !== count + 1) {
				throw new DbError("BAD_ARGUMENTS", `Wrong number of arguments for function ${name}. Should be ${count} or ${count + 1}`);
			}
			for (const { type } of args.slice(0, count)) {
				const shape = numberShape(type);
				if (shape && (shape.float || (!shape.signed && shape.bytes <= 8))) continue;
				throw new DbError(
					"ILLEGAL_TYPE_OF_ARGUMENT",
					`Illegal type ${type.name} of argument of function ${name}, expected float64 or integer`,
				);
			}
			return type;
		},
		execute(args, _resultType, rows) {
			const parameters = args.slice(0, count);
			const [first, second = () => 0] = parameters.map((argument, i) => parameterReader(argument, distribution, i)) as [
				(row: number) => number,
				((row: number) => number)?,
			];
			const values = new Float64Array(rows);
			if (parameters.every(({ column }) => column.isConst)) {
				const sample = makeSampler(first(0), second(0));
				for (let row = 0; row < rows; row++) values[row] = sample();
			} else for (let row = 0; row < rows; row++) values[row] = makeSampler(first(row), second(row))();
			if (type.id === "float64") return new ColumnVector("f64", values);
			if (type.id === "uint8") return new ColumnVector("u8", Uint8Array.from(values));
			return new ColumnVector("u64", toLongs(values));
		},
	};
}

/** Whole numbers as integers of 64 bits; larger ones become the largest. */
function toLongs(values: Float64Array): BigUint64Array {
	const result = new BigUint64Array(values.length);
	const words = new Uint32Array(result.buffer);
	for (let i = 0; i < values.length; i++) {
		const value = values[i]!;
		const isTooLarge = value >= 2 ** 64;
		words[2 * i] = isTooLarge ? 0xffffffff : value;
		words[2 * i + 1] = isTooLarge ? 0xffffffff : value / 4294967296;
	}
	return result;
}

register(
	{ ...rand, aliases: ["rand32"] },
	rand64,
	{ ...randCanonical, category: "Mathematical" },
	randConstant,
	...Object.entries(samplers).map(([name, sampler]) => distributionFunction(name, sampler)),
);
