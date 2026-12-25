/** Hashes to find texts that are alike: `ngram_sim_hash`, `word_shingle_min_hash` and the like. */
import { type ColumnString, ColumnTuple, ColumnVector, StringBuilder } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { high, joinHashes, minHash, type ShingleOptions, simHash } from "../../common/hash/index.ts";
import { type DataType, TupleType, types } from "../../types/index.ts";
import { dataOf, register } from "../core/define.ts";
import { isUnsigned } from "./texts.ts";
import { type ArgumentInfo, constantValue, type FunctionDefinition } from "../function.ts";

const DEFAULT_SIZE = 3;
const DEFAULT_HASHES = 6;
const MAX_SIZE = 25;
const MAX_HASHES = 25;

type Kind = "sim_hash" | "min_hash" | "min_hash_arg";
type TextOptions = Omit<ShingleOptions, "size">;

/** Reads the size of a piece, or the number of hashes. */
function readCount(name: string, arg: ArgumentInfo | undefined, what: string, standard: number): number {
	if (!arg) return standard;
	if (!isUnsigned(arg.type)) {
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `${what} of function ${name} must be unsigned integer, got ${arg.type.name}`);
	}
	const count = constantValue(arg);
	if (count === undefined) throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `${what} of function ${name} must be constant`);
	return Number(count);
}

/** Checks the arguments and gives the size of a piece and the number of hashes. */
function readArguments(name: string, kind: Kind, args: readonly ArgumentInfo[]): { size: number; count: number } {
	const [text, sizeArgument, countArgument] = args;
	if (!text) throw new DbError("TOO_FEW_ARGUMENTS_FOR_FUNCTION", `Function ${name} expect at least one argument`);
	if (text.type.id !== "string") {
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `First argument of function ${name} must be String, got ${text.type.name}`);
	}
	const isSim = kind === "sim_hash";
	const sizeName = "Second argument (shingle size)";
	const countName = "Third argument (num hashes)";
	const size = readCount(name, sizeArgument, sizeName, DEFAULT_SIZE);
	const count = readCount(name, isSim ? undefined : countArgument, countName, DEFAULT_HASHES);
	if (args.length > (isSim ? 2 : 3)) {
		const allowed = isSim ? "two arguments (text, shingle size)" : "three arguments (text, shingle size, num hashes)";
		throw new DbError("TOO_MANY_ARGUMENTS_FOR_FUNCTION", `Function ${name} expect no more than ${allowed}, got ${args.length}`);
	}
	const checkRange = (value: number, what: string, most: number) => {
		if (value === 0) throw new DbError("ARGUMENT_OUT_OF_BOUND", `${what} of function ${name} cannot be zero`);
		if (value > most) throw new DbError("ARGUMENT_OUT_OF_BOUND", `${what} of function ${name} cannot be greater then ${most}`);
	};
	checkRange(size, sizeName, MAX_SIZE);
	checkRange(count, countName, MAX_HASHES);
	return { size, count };
}

function simHashColumn(text: ColumnString, options: ShingleOptions): ColumnVector {
	const { chars, offsets, size } = text;
	const words = new Int32Array(size * 2);
	for (let row = 0; row < size; row++) {
		words[2 * row] = simHash(chars, offsets[row]!, offsets[row + 1]!, options);
		words[2 * row + 1] = high;
	}
	return new ColumnVector("u64", new BigUint64Array(words.buffer));
}

function minHashColumn(text: ColumnString, options: ShingleOptions, count: number): ColumnTuple {
	const { chars, offsets, size } = text;
	const words = [new Int32Array(size * 2), new Int32Array(size * 2)];
	for (let row = 0; row < size; row++) {
		const { least, greatest } = minHash(chars, offsets[row]!, offsets[row + 1]!, options, count);
		const isEmpty = offsets[row] === offsets[row + 1];
		for (const [i, pieces] of [least, greatest].entries()) {
			words[i]![2 * row] = joinHashes(pieces, isEmpty);
			words[i]![2 * row + 1] = high;
		}
	}
	return new ColumnTuple(
		words.map(({ buffer }) => new ColumnVector("u64", new BigUint64Array(buffer))),
		size,
	);
}

/** The pieces themselves. */
function minHashArgColumn(text: ColumnString, options: ShingleOptions, count: number): ColumnTuple {
	const { chars, offsets, size } = text;
	const builders = Array.from({ length: 2 }, () => Array.from({ length: count }, () => new StringBuilder(size)));
	for (let row = 0; row < size; row++) {
		const { least, greatest } = minHash(chars, offsets[row]!, offsets[row + 1]!, options, count);
		for (const [i, { starts, ends }] of [least, greatest].entries()) {
			for (const [k, builder] of builders[i]!.entries()) builder.appendBytes(chars, starts[k] ?? 0, ends[k] ?? 0);
		}
	}
	const tuples = builders.map(
		(list) =>
			new ColumnTuple(
				list.map((builder) => builder.finish()),
				size,
			),
	);
	return new ColumnTuple(tuples, size);
}

function resultType(kind: Kind, count: number): DataType {
	if (kind === "sim_hash") return types.uint64;
	if (kind === "min_hash") return new TupleType([types.uint64, types.uint64]);
	const pieces = new TupleType(Array.from({ length: count }, () => types.string));
	return new TupleType([pieces, pieces]);
}

function define(kind: Kind, options: TextOptions): FunctionDefinition {
	const { words, anyCase, utf8 } = options;
	const name = `${words ? "word_shingle" : "ngram"}_${kind}${anyCase ? "_case_insensitive" : ""}${utf8 ? "_utf8" : ""}`;
	return {
		name,
		returnType: (args) => resultType(kind, readArguments(name, kind, args).count),
		execute(args) {
			const [, size, count] = args.map((arg, i) => (i === 0 ? undefined : Number(dataOf(arg.column).get(0))));
			const text = dataOf(args[0]!.column) as ColumnString;
			const all = { ...options, size: size ?? DEFAULT_SIZE };
			if (kind === "sim_hash") return simHashColumn(text, all);
			return (kind === "min_hash" ? minHashColumn : minHashArgColumn)(text, all, count ?? DEFAULT_HASHES);
		},
	};
}

const choices = [false, true];
register(
	...(["sim_hash", "min_hash", "min_hash_arg"] as const).flatMap((kind) =>
		choices.flatMap((words) => choices.flatMap((anyCase) => choices.map((utf8) => define(kind, { words, anyCase, utf8 })))),
	),
);
