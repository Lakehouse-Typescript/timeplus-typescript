import { ColumnConst, ColumnNullable } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { isFloat, isInteger, isNullable, isTuple, type TupleType, types } from "../../types/index.ts";
import { dataOf, register } from "../core/define.ts";
import type { Argument, ArgumentInfo, FunctionDefinition } from "../function.ts";
import { arrayDistance, arrayNorm } from "./array-distances.ts";
import { followRecipe, type Recipe, type Tools } from "./recipes.ts";
import { numberReader } from "./support.ts";

/** Arithmetic, norms and distances of tuples, and the functions that take tuples or arrays as vectors. */

function wrongType(message: string): never {
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
}

/** The elements of the first argument, and of the second one if that is a tuple of the same size too. */
function vectorsOf<T extends ArgumentInfo>(name: string, tools: Tools<T>, tuples: readonly T[]): readonly (readonly T[])[] {
	for (const [i, { type }] of tuples.entries()) {
		if (!isTuple(type)) wrongType(`Argument ${i} of function ${name} should be tuple, got ${type.name}`);
	}
	const sizes = tuples.map(({ type }) => (type as TupleType).elements.length);
	if (sizes.some((size) => size !== sizes[0])) {
		const names = tuples.map(({ type }) => type.name).join(" and ");
		wrongType(`Expected tuples of the same size as arguments of function ${name}. Got ${names}`);
	}
	return tuples.map(tools.elements);
}

/** Works on each element and puts the results in a tuple. */
function elementwise<T extends ArgumentInfo>(name: string, tools: Tools<T>, elements: readonly T[], act: (element: T, i: number) => T): T {
	const result: T[] = [];
	tools.each(name, elements, (element, i) => {
		result.push(act(element, i));
	});
	return result.length > 0 ? tools.tuple(result) : tools.number(types.uint8, 0);
}

/** Works on each element and brings the results together with a function of two arguments. */
function reduce<T extends ArgumentInfo>(
	name: string,
	tools: Tools<T>,
	elements: readonly T[],
	join: string,
	act: (element: T, i: number) => T,
): T | undefined {
	let result: T | undefined;
	tools.each(name, elements, (element, i) => {
		const value = act(element, i);
		result = result ? tools.call(join, result, value) : value;
	});
	return result;
}

/** `tuple_plus` and others that take two tuples. */
function pairwise(operator: string, alias?: string): FunctionDefinition {
	const name = `tuple_${operator}`;
	return {
		name,
		arity: 2,
		...(alias && { aliases: [alias] }),
		...followRecipe((tools, args) => {
			const [left, right] = vectorsOf(name, tools, args) as [typeof args, typeof args];
			return elementwise(name, tools, left, (element, i) => tools.call(operator, element, right[i]!));
		}),
	};
}

function byNumber(operator: string): FunctionDefinition {
	const name = `tuple_${operator}_by_number`;
	return {
		name,
		arity: 2,
		...followRecipe((tools, [tuple, number]) => {
			const [elements] = vectorsOf(name, tools, [tuple!]) as [(typeof tuple)[]];
			return elementwise(name, tools, elements as NonNullable<typeof tuple>[], (element) => tools.call(operator, element, number!));
		}),
	};
}

const tupleNegate: FunctionDefinition = {
	name: "tuple_negate",
	arity: 1,
	...followRecipe((tools, args) =>
		elementwise("tuple_negate", tools, vectorsOf("tuple_negate", tools, args)[0]!, (element) => tools.call("negate", element)),
	),
};

const dotProduct: Recipe = (tools, args) => {
	const [left, right] = vectorsOf("dot_product", tools, args) as [typeof args, typeof args];
	const sum = reduce("dot_product", tools, left, "plus", (element, i) => tools.call("multiply", element, right[i]!));
	return sum ?? tools.number(types.uint8, 0);
};

const hammingDistance: Recipe = (tools, args) => {
	const [left, right] = vectorsOf("tuple_hamming_distance", tools, args) as [typeof args, typeof args];
	const sum = reduce("tuple_hamming_distance", tools, left, "plus", (element, i) => tools.call("not_equals", element, right[i]!));
	return sum ?? tools.number(types.uint8, 0);
};

/** The exponent of `lp_norm`. It is not checked before there are columns. */
function exponentOf(name: string, { type, column }: Argument): number {
	const mustBeConstant = (kind: string): never => {
		throw new DbError("ILLEGAL_COLUMN", `Second argument for function ${name} must be either constant float64 or constant ${kind}`);
	};
	if (!column.isConst && column.size !== 1) mustBeConstant("uInt");
	if (!isFloat(type) && !(isInteger(type) && !type.signed) && type.id !== "bool") mustBeConstant("uint");
	const p = numberReader(dataOf(column))(0);
	if (!(p < 1 || p === Number.POSITIVE_INFINITY)) return p;
	throw new DbError("ARGUMENT_OUT_OF_BOUND", `Second argument for function ${name} must be not less than one and not be an infinity`);
}

type Label = "l1" | "l2" | "l2_squared" | "linf" | "lp";

/** How the norms of tuples come from their elements. */
const tupleNorms: Readonly<Record<Label, Recipe>> = {
	l1: (tools, args) =>
		reduce("l1_norm", tools, vectorsOf("l1_norm", tools, args)[0]!, "plus", (element) => tools.call("abs", element)) ??
		tools.number(types.uint8, 0),
	l2: (tools, args) => {
		const squared = squares("l2_norm", tools, args);
		return squared ? tools.call("sqrt", squared) : tools.number(types.uint8, 0);
	},
	l2_squared: (tools, args) => squares("l2_squared_norm", tools, args) ?? tools.number(types.uint8, 0),
	linf: (tools, args) =>
		reduce("linf_norm", tools, vectorsOf("linf_norm", tools, args)[0]!, "max2", (element) => tools.call("abs", element)) ??
		tools.number(types.uint8, 0),
	lp: (tools, [tuple, p]) => {
		const [elements] = vectorsOf("lp_norm", tools, [tuple!]) as [NonNullable<typeof tuple>[]];
		if (elements.length === 0) return tools.number(types.uint8, 0);
		const exponent = tools.rows === undefined ? 1 : exponentOf("lp_norm", p as unknown as Argument);
		const sum = reduce("lp_norm", tools, elements, "plus", (element) => tools.call("pow", tools.call("abs", element), p!));
		return tools.call("pow", sum!, tools.number(types.float64, 1 / exponent));
	},
};

function squares<T extends ArgumentInfo>(name: string, tools: Tools<T>, args: readonly T[]): T | undefined {
	return reduce(name, tools, vectorsOf(name, tools, args)[0]!, "plus", (element) => tools.call("multiply", element, element));
}

const cosine: Recipe = (tools, [left, right]) => {
	const product = tools.call("dot_product", left!, right!);
	const norms = tools.call("multiply", tupleNorms.l2(tools, [left!]), tupleNorms.l2(tools, [right!]));
	return tools.call("minus", tools.number(types.uint8, 1), tools.call("divide", product, norms));
};

const tupleCosine = followRecipe(cosine);

const cosineDistance: FunctionDefinition = {
	name: "cosine_distance",
	arity: 2,
	...tupleCosine,
	execute(args, resultType, rows, context) {
		// If one element can be null, the distance always is.
		if (isNullable(resultType)) return new ColumnConst(ColumnNullable.allNull(types.float64.createColumn(), 1), rows);
		return tupleCosine.execute(args, resultType, rows, context);
	},
};

/** A function of tuples that takes arrays as well. */
function forArraysToo(tuples: FunctionDefinition, arrays: FunctionDefinition): FunctionDefinition {
	const choose = (args: readonly { readonly type: ArgumentInfo["type"] }[]) => (args[0]!.type.id === "array" ? arrays : tuples);
	return {
		...tuples,
		returnType: (args, context) => choose(args).returnType(args, context),
		execute: (args, type, rows, context) => choose(args).execute(args, type, rows, context),
	};
}

const labels: readonly Label[] = ["l1", "l2", "l2_squared", "linf", "lp"];

register(
	pairwise("plus", "vector_sum"),
	pairwise("minus", "vector_difference"),
	pairwise("multiply"),
	pairwise("divide"),
	byNumber("multiply"),
	byNumber("divide"),
	tupleNegate,
	{ name: "dot_product", aliases: ["scalar_product"], arity: 2, ...followRecipe(dotProduct) },
	{ name: "tuple_hamming_distance", arity: 2, ...followRecipe(hammingDistance) },
	...labels.map((label) =>
		forArraysToo(
			{ name: `${label}_norm`, aliases: [`norm_${label}`], arity: label === "lp" ? 2 : 1, ...followRecipe(tupleNorms[label]) },
			arrayNorm(label),
		),
	),
	...labels.map((label) =>
		forArraysToo(
			{
				name: `${label}_distance`,
				aliases: [`distance_${label}`],
				arity: label === "lp" ? 3 : 2,
				...followRecipe((tools, [left, right, ...p]) => tools.call(`${label}_norm`, tools.call("tuple_minus", left!, right!), ...p)),
			},
			arrayDistance(label),
		),
	),
	forArraysToo(cosineDistance, arrayDistance("cosine")),
	...labels
		.filter((label) => label !== "l2_squared")
		.map(
			(label): FunctionDefinition => ({
				name: `${label}_normalize`,
				aliases: [`normalize_${label}`],
				arity: label === "lp" ? 2 : 1,
				...(label === "lp" && { constantArguments: [1] }),
				...followRecipe((tools, args) => tools.call("tuple_divide_by_number", args[0]!, tupleNorms[label](tools, args))),
			}),
		),
);
