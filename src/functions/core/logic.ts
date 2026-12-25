import { type Column, ColumnConst, ColumnNullable, ColumnVector } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { type DataType, isNullable, makeNullable, removeNullable, types } from "../../types/index.ts";
import type { Argument, ArgumentInfo, FunctionDefinition } from "../function.ts";
import { register } from "./define.ts";
import { computedWhere, isLazy, truthOf } from "./lazy.ts";
import { numberShape } from "./numbers.ts";

/** Values of three-valued logic. With these numbers `and` is `&`, and `or` is `|`. */
const no = 0;
const unknown = 1;
const yes = 255;

/** True for bool and for numbers of up to 64 bits. */
export function isTruthType(type: DataType): boolean {
	const shape = numberShape(type);
	return shape !== undefined && shape.bytes <= 8;
}

/** The answer of a constant. Proton refuses floats that `bool` has no room for, but only as constants. */
function constantTernary(column: ColumnConst, type: DataType): number {
	const { value } = column;
	if (value === null) return unknown;
	if (typeof value === "number" && /^float/.test(removeNullable(type).id) && Number.isFinite(value) && (value > 1 || value < 0)) {
		throw new DbError("CANNOT_CONVERT_TYPE", "Cannot convert out of range floating point value to integer type");
	}
	return value === 0 || value === 0n ? no : yes;
}

/** The answers of a column of numbers, nulls included. */
function ternaryOf({ column, type }: Argument): Uint8Array {
	if (column instanceof ColumnConst) return new Uint8Array(column.size).fill(constantTernary(column, type));
	if (isNullable(type) && type.onlyNull) return new Uint8Array(column.size).fill(unknown);
	const truth = truthOf(column, removeNullable(type));
	const out = new Uint8Array(truth.length);
	if (column instanceof ColumnNullable) {
		const { nulls } = column;
		for (let row = 0; row < out.length; row++) out[row] = nulls[row] !== 0 ? unknown : -truth[row]!;
	} else for (let row = 0; row < out.length; row++) out[row] = -truth[row]!;
	return out;
}

/** A column of `bool` or `nullable(bool)`. */
function fromTernary(values: Uint8Array, nullable: boolean): Column {
	const data = new Uint8Array(values.length);
	for (let row = 0; row < data.length; row++) data[row] = values[row]! >> 7;
	const column = new ColumnVector("u8", data);
	if (!nullable) return column;
	const nulls = new Uint8Array(values.length);
	for (let row = 0; row < nulls.length; row++) nulls[row] = values[row] === unknown ? 1 : 0;
	return new ColumnNullable(column, nulls);
}

function andInto(target: Uint8Array, values: Uint8Array): void {
	for (let row = 0; row < target.length; row++) target[row] = target[row]! & values[row]!;
}

function orInto(target: Uint8Array, values: Uint8Array): void {
	for (let row = 0; row < target.length; row++) target[row] = target[row]! | values[row]!;
}

function bothOf(a: Uint8Array, b: Uint8Array): Uint8Array {
	const out = new Uint8Array(a.length);
	for (let row = 0; row < out.length; row++) out[row] = a[row]! & b[row]!;
	return out;
}

function eitherOf(a: Uint8Array, b: Uint8Array): Uint8Array {
	const out = new Uint8Array(a.length);
	for (let row = 0; row < out.length; row++) out[row] = a[row]! | b[row]!;
	return out;
}

function logicType(name: string, ownNulls: boolean) {
	return (args: readonly ArgumentInfo[]): DataType => {
		if (args.length < 2) {
			throw new DbError(
				"TOO_FEW_ARGUMENTS_FOR_FUNCTION",
				`Number of arguments for function "${name}" should be at least 2: passed ${args.length}`,
			);
		}
		for (const [i, { type }] of args.entries()) {
			if (isTruthType(type) || (ownNulls && isNullable(type) && (type.onlyNull || isTruthType(type.nested)))) continue;
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type (${type.name}) of ${i + 1} argument of function ${name}`);
		}
		return args.some(({ type }) => isNullable(type)) ? makeNullable(types.bool) : types.bool;
	};
}

/** `and` and `or`. `decisive` is the value that settles the result whatever the others are. */
function connective(name: "and" | "or", decisive: number): FunctionDefinition {
	const into = name === "and" ? andInto : orInto;
	const both = name === "and" ? bothOf : eitherOf;
	const settles = ({ type, constant }: ArgumentInfo) =>
		constant !== undefined &&
		!constant.isNullAt(0) &&
		isTruthType(removeNullable(type)) &&
		truthOf(constant.full(), removeNullable(type))[0] === (decisive & 1);
	return {
		name,
		ownNulls: true,
		ownConstants: true,
		cheap: true,
		returnType: logicType(name, true),
		execute(args, resultType, rows) {
			const nullable = isNullable(resultType);
			const constants = args.filter(({ column }) => column.isConst);
			const rest = args.filter(({ column }) => !column.isConst);
			if (rest.length > 0 && constants.some(({ name, type, column }) => settles({ name, type, constant: (column as ColumnConst).data }))) {
				return new ColumnConst(fromTernary(Uint8Array.of(decisive), nullable), rows);
			}
			let known: number | undefined;
			for (const { type, column } of constants.reverse()) {
				const value = constantTernary(column as ColumnConst, type);
				known = known === undefined ? value : name === "and" ? known & value : known | value;
			}
			if (known !== undefined && (rest.length === 0 || known === decisive)) {
				return new ColumnConst(fromTernary(Uint8Array.of(known), nullable), rows);
			}
			if (!rest.some(({ column }) => isLazy(column))) {
				if (!nullable) {
					const truths = rest.map(({ column, type }) => truthOf(column, type));
					// A constant that is left does not matter here: it is the neutral one.
					if (truths.length === 1) return new ColumnVector("u8", truths[0]!);
					const result = both(truths[0]!, truths[1]!);
					for (const truth of truths.slice(2)) into(result, truth);
					return new ColumnVector("u8", result);
				}
				const result = ternaryOf(rest[0]!);
				for (const arg of rest.slice(1)) into(result, ternaryOf(arg));
				if (known !== undefined) into(result, new Uint8Array(rows).fill(known));
				return fromTernary(result, nullable);
			}
			const result = new Uint8Array(rows).fill(known ?? 255 - decisive);
			const open = new Uint8Array(rows);
			for (const arg of rest) {
				let count = 0;
				for (let row = 0; row < rows; row++) {
					const needed = result[row] === decisive ? 0 : 1;
					open[row] = needed;
					count += needed;
				}
				if (count === 0) break;
				const values = ternaryOf(computedWhere(arg, open, count));
				if (count === rows || !isLazy(arg.column)) into(result, values);
				else
					for (let row = 0; row < rows; row++)
						if (open[row] !== 0) result[row] = name === "and" ? result[row]! & values[row]! : result[row]! | values[row]!;
			}
			return fromTernary(result, nullable);
		},
		shortCircuit: { alwaysComputed: (argument) => argument === 0 },
		constantResult(args, resultType) {
			return args.some(settles) ? resultType.columnOf([decisive & 1]) : undefined;
		},
	};
}

const xor: FunctionDefinition = {
	name: "xor",
	ownConstants: true,
	cheap: true,
	returnType: logicType("xor", false),
	execute(args, _resultType, rows) {
		let known = 0;
		for (const { column, type } of args.toReversed()) if (column.isConst) known ^= constantTernary(column as ColumnConst, type) & 1;
		const rest = args.filter(({ column }) => !column.isConst);
		if (rest.length === 0) return new ColumnConst(ColumnVector.of("u8", [known]), rows);
		const result = new Uint8Array(rows).fill(known);
		for (const { column, type } of rest) {
			const truth = truthOf(column, type);
			for (let row = 0; row < rows; row++) result[row] = result[row]! ^ truth[row]!;
		}
		return new ColumnVector("u8", result);
	},
};

const not: FunctionDefinition = {
	name: "not",
	arity: 1,
	cheap: true,
	returnType([arg]) {
		if (!isTruthType(arg!.type)) {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type (${arg!.type.name}) of argument of function not`);
		}
		return types.bool;
	},
	execute([arg], _resultType, rows) {
		const truth = truthOf(arg!.column, arg!.type);
		const result = new Uint8Array(rows);
		for (let row = 0; row < rows; row++) result[row] = 1 - truth[row]!;
		return new ColumnVector("u8", result);
	},
};

register(connective("and", no), connective("or", yes), xor, not);
