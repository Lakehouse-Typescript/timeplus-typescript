import {
	Column,
	type ColumnBuilder,
	ColumnConst,
	ColumnLowCardinality,
	ColumnNullable,
	type RowIndexes,
	type Value,
} from "../columns/index.ts";
import { DbError } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import {
	type DataType,
	type FunctionType,
	isLowCardinality,
	isNullable,
	LowCardinalityType,
	makeNullable,
	makeNullableSafe,
	NullableType,
	removeLowCardinality,
	types,
} from "../types/index.ts";

/** What a function may know about the query that it runs in. */
export interface FunctionContext {
	readonly settings: Settings;
	/** Start of the query in nanoseconds since 1970. */
	readonly queryStart: bigint;
	/** Name of the time zone of the session. */
	readonly timeZone: string;
	readonly currentDatabase: string;
	readonly currentUser: string;
	readonly queryId: string;
	/** Values that live as long as the query, for functions that keep something between blocks. */
	readonly storage: Map<string, unknown>;
	/** Values that belong to one call in the text of the query, and live as long as the query. */
	readonly call?: Map<string, unknown>;
	/** Things of the server that some functions reach for, such as dictionaries. Absent in the plain engine. */
	readonly services?: FunctionServices;
}

/** Filled in by the parts of the server that own these things. */
// biome-ignore lint/suspicious/noEmptyInterface: other modules add members by declaration merging
export interface FunctionServices {}

/** How a function treats arguments that it does not need for all rows. */
export interface ShortCircuit {
	/** True for arguments that are needed for all rows, such as the first condition. */
	alwaysComputed(argument: number, count: number): boolean;
	/** An expression that is part of several arguments may be put off too. */
	readonly sharedArguments?: boolean;
	/** Put arguments off even if they are cheap. */
	readonly force?: boolean;
}

/** An argument while types are being worked out. */
export interface ArgumentInfo {
	readonly type: DataType;
	readonly name: string;
	/** One row, if the argument is a constant. */
	readonly constant?: Column | undefined;
}

export interface Argument {
	readonly column: Column;
	readonly type: DataType;
	readonly name: string;
}

export interface FunctionDefinition {
	/** Name in snake_case. */
	readonly name: string;
	readonly aliases?: readonly string[];
	/** The name and the aliases may be written in any case. */
	readonly anyCase?: boolean;
	/** Number of arguments, or the least and the most. Any number if absent. */
	readonly arity?: number | readonly [least: number, most: number];

	/** The type of the result; throws if the arguments do not fit. With default handling of nulls, types come without `nullable`. */
	returnType(args: readonly ArgumentInfo[], context: FunctionContext): DataType;
	/** Computes all rows at once. Arguments may be {@link ColumnConst}; use `column.full()` for a plain column. */
	execute(args: readonly Argument[], resultType: DataType, rows: number, context: FunctionContext): Column;

	/** By default a null argument makes the result null, and the function sees only the values. */
	readonly ownNulls?: boolean;
	/** By default the function runs on the dictionary if there is just one low_cardinality argument, and else on plain columns. */
	readonly ownLowCardinality?: boolean;
	/** By default the function runs on one row if all arguments are constant. */
	readonly ownConstants?: boolean;
	/** Positions of arguments that must be constant. They reach `execute` as {@link ColumnConst} even if the rest is made plain. */
	readonly constantArguments?: readonly number[];
	/** `false` for functions like `rand` and `now`. */
	readonly deterministic?: boolean;
	/** `false` if two calls in one query can differ, as with `rand`. The default is `true`. */
	readonly deterministicInQuery?: boolean;
	/** `true` if the result depends on the rows before, as with `running_difference`. */
	readonly stateful?: boolean;
	/** `false` if a call with constants must not be computed ahead of the query, as with `sleep`. */
	readonly foldable?: boolean;
	/** `true` if different arguments always give different results. */
	readonly injective?: boolean;
	/**
	 * For functions that take lambdas: the types of the parameters of each lambda, given the other arguments.
	 * `known[i]` is undefined where argument `i` is a lambda.
	 */
	lambdaParameters?(known: readonly (DataType | undefined)[], parameterCounts: readonly number[]): (readonly DataType[] | undefined)[];
	/** How the function changes order between two values of a type; used to skip data. Absent if nothing is known. */
	monotonicity?(
		type: DataType,
		left: Value,
		right: Value,
		args: readonly ArgumentInfo[],
	): { increasing: boolean; always?: boolean } | undefined;
	/** For `if`, `multi_if`, `and`, `or`: some arguments are only needed for some rows, and come as {@link ColumnFunction} without parameters. */
	readonly shortCircuit?: ShortCircuit;
	/** Computing the function for all rows costs no more than picking the rows that need it, and it never throws. */
	readonly cheap?: boolean;
	/** The result if it is the same for all rows although not all arguments are constant, as for `x or 1`. */
	constantResult?(args: readonly ArgumentInfo[], resultType: DataType, context: FunctionContext): Column | undefined;
	/** Shown in `system.functions`. */
	readonly category?: string;
}

/** A lambda, or an argument that is computed only when needed, together with the values that it captured. */
export class ColumnFunction extends Column {
	readonly kind = "function";
	readonly size: number;
	readonly captured: readonly Argument[];
	readonly parameterCount: number;
	readonly returnType: DataType;
	readonly #run: (args: readonly Argument[], rows: number) => Column;

	/** `run` gets the captured columns followed by the parameters. */
	constructor(
		size: number,
		captured: readonly Argument[],
		parameterCount: number,
		returnType: DataType,
		run: (args: readonly Argument[], rows: number) => Column,
	) {
		super();
		this.size = size;
		this.captured = captured;
		this.parameterCount = parameterCount;
		this.returnType = returnType;
		this.#run = run;
	}

	/** Computes the body for as many rows as this column has. */
	call(parameters: readonly Argument[]): Argument {
		return { column: this.#run([...this.captured, ...parameters], this.size), type: this.returnType, name: "" };
	}

	#map(size: number, change: (column: Column) => Column): ColumnFunction {
		const captured = this.captured.map((argument) => ({ ...argument, column: change(argument.column) }));
		return new ColumnFunction(size, captured, this.parameterCount, this.returnType, this.#run);
	}

	get(): Value {
		throw new DbError("NOT_IMPLEMENTED", "Cannot get a value from a lambda");
	}

	slice(start: number, end: number): ColumnFunction {
		return this.#map(end - start, (column) => column.slice(start, end));
	}

	filter(mask: Uint8Array, count: number): ColumnFunction {
		return this.#map(count, (column) => column.filter(mask, count));
	}

	gather(rows: RowIndexes): ColumnFunction {
		return this.#map(rows.length, (column) => column.gather(rows));
	}

	override replicate(offsets: Uint32Array): ColumnFunction {
		return this.#map(offsets[offsets.length - 1]! - offsets[0]!, (column) => column.replicate(offsets));
	}

	compare(): number {
		throw new DbError("NOT_IMPLEMENTED", "Cannot compare lambdas");
	}

	isDefaultAt(): boolean {
		return false;
	}

	byteSize(): number {
		return this.captured.reduce((total, argument) => total + argument.column.byteSize(), 0);
	}

	builder(): ColumnBuilder {
		throw new DbError("NOT_IMPLEMENTED", "Cannot build a column of lambdas");
	}
}

const functions = new Map<string, FunctionDefinition>();
const anyCaseFunctions = new Map<string, FunctionDefinition>();

/** Adds functions. A later definition replaces an earlier one with the same name. */
export function registerFunctions(...definitions: readonly FunctionDefinition[]): void {
	for (const definition of definitions) {
		for (const name of [definition.name, ...(definition.aliases ?? [])]) {
			functions.set(name, definition);
			if (definition.anyCase) anyCaseFunctions.set(name.toLowerCase(), definition);
		}
	}
}

export function findFunction(name: string): FunctionDefinition | undefined {
	return functions.get(name) ?? anyCaseFunctions.get(name.toLowerCase());
}

/** All names, aliases included. */
export function functionNames(): Iterable<string> {
	return functions.keys();
}

function checkArity(definition: FunctionDefinition, count: number): void {
	const { arity } = definition;
	if (arity === undefined) return;
	const [least, most] = typeof arity === "number" ? [arity, arity] : arity;
	if (count >= least && count <= most) return;
	const should = least === most ? `${least}` : count < least ? `at least ${least}` : `at most ${most}`;
	throw new DbError(
		"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
		`Number of arguments for function ${definition.name} doesn't match: passed ${count}, should be ${should}`,
	);
}

/** The type of the result of a call, with nulls and dictionaries handled. */
export function resolveReturnType(definition: FunctionDefinition, args: readonly ArgumentInfo[], context: FunctionContext): DataType {
	checkArity(definition, args.length);
	for (const position of definition.constantArguments ?? []) {
		if (position < args.length && !args[position]!.constant) {
			throw new DbError("ILLEGAL_COLUMN", `Argument at index ${position} for function ${definition.name} must be constant`);
		}
	}
	if (!definition.ownLowCardinality && args.some((arg) => isLowCardinality(arg.type))) {
		const constants = args.filter((arg) => arg.constant || isLowCardinality(arg.type)).length === args.length;
		const dictionaries = args.filter((arg) => isLowCardinality(arg.type) && !arg.constant).length;
		const plain = args.map((arg) => plainInfo(arg));
		const type = resolveWithNulls(definition, plain, context);
		if (constants && dictionaries <= 1 && definition.deterministic !== false && type.canBeLowCardinality)
			return new LowCardinalityType(type);
		return type;
	}
	return resolveWithNulls(definition, args, context);
}

function plainInfo(arg: ArgumentInfo): ArgumentInfo {
	if (!isLowCardinality(arg.type)) return arg;
	const { constant } = arg;
	const plain = constant && (constant.full() as Column);
	return { name: arg.name, type: arg.type.nested, constant: plain instanceof ColumnLowCardinality ? plain.decode() : plain };
}

function resolveWithNulls(definition: FunctionDefinition, args: readonly ArgumentInfo[], context: FunctionContext): DataType {
	if (definition.ownNulls || args.length === 0) return definition.returnType(args, context);
	if (args.some((arg) => isNullable(arg.type) && arg.type.onlyNull)) return new NullableType(types.nothing);
	if (args.some((arg) => arg.type.id === "nothing")) return types.nothing;
	if (!args.some((arg) => isNullable(arg.type))) return definition.returnType(args, context);
	const values = args.map((arg): ArgumentInfo => {
		if (!isNullable(arg.type)) return arg;
		const constant = arg.constant?.full();
		return {
			name: arg.name,
			type: arg.type.nested,
			constant: constant instanceof ColumnNullable && !constant.isNullAt(0) ? constant.nested : constant && arg.type.nested.defaults(1),
		};
	});
	return makeNullableSafe(definition.returnType(values, context));
}

/** Runs a function on columns, with constants, dictionaries and nulls handled as its definition says. */
export function executeFunction(
	definition: FunctionDefinition,
	args: readonly Argument[],
	resultType: DataType,
	rows: number,
	context: FunctionContext,
): Column {
	if (definition.ownLowCardinality || !args.some((arg) => isLowCardinality(arg.type))) {
		return executeOnConstants(definition, args, resultType, rows, context);
	}
	if (isLowCardinality(resultType)) {
		// Compute each entry of the dictionary once.
		const position = args.findIndex((arg) => arg.column instanceof ColumnLowCardinality);
		if (position < 0) {
			const plain = args.map((arg) => plainArgument(arg));
			const column = executeOnConstants(definition, plain, resultType.nested, rows, context);
			return column.isConst
				? new ColumnConst(ColumnLowCardinality.encode((column as ColumnConst).data), rows)
				: ColumnLowCardinality.encode(column.full());
		}
		const source = args[position]!.column as ColumnLowCardinality;
		if (source.dictionary.size <= Math.max(rows, 16)) {
			const { size } = source.dictionary;
			const plain = args.map((arg, i): Argument => {
				if (i === position) return { name: arg.name, type: removeLowCardinality(arg.type), column: source.dictionary };
				const argument = plainArgument(arg);
				return { ...argument, column: new ColumnConst((argument.column as ColumnConst).data, size) };
			});
			const dictionary = executeOnConstants(definition, plain, resultType.nested, size, context).full();
			return new ColumnLowCardinality(dictionary, source.indexes);
		}
	}
	const plain = args.map((arg) => plainArgument(arg));
	const column = executeOnConstants(definition, plain, removeLowCardinality(resultType), rows, context);
	return isLowCardinality(resultType) ? ColumnLowCardinality.encode(column.full()) : column;
}

function plainArgument(arg: Argument): Argument {
	if (!isLowCardinality(arg.type)) return arg;
	let { column } = arg;
	if (column instanceof ColumnLowCardinality) column = column.decode();
	else if (column instanceof ColumnConst && column.data instanceof ColumnLowCardinality)
		column = new ColumnConst(column.data.decode(), column.size);
	return { name: arg.name, type: arg.type.nested, column };
}

function executeOnConstants(
	definition: FunctionDefinition,
	args: readonly Argument[],
	resultType: DataType,
	rows: number,
	context: FunctionContext,
): Column {
	if (!definition.ownConstants && args.length > 0 && rows !== 1 && args.every((arg) => arg.column.isConst)) {
		if (rows === 0) return resultType.createColumn();
		const single = args.map((arg) => ({ ...arg, column: new ColumnConst((arg.column as ColumnConst).data, 1) }));
		return new ColumnConst(executeOnNulls(definition, single, resultType, 1, context).full(), rows);
	}
	return executeOnNulls(definition, args, resultType, rows, context);
}

function executeOnNulls(
	definition: FunctionDefinition,
	args: readonly Argument[],
	resultType: DataType,
	rows: number,
	context: FunctionContext,
): Column {
	if (definition.ownNulls || args.length === 0) return definition.execute(args, resultType, rows, context);
	if (args.some((arg) => arg.type.id === "nothing" || (isNullable(arg.type) && arg.type.onlyNull))) return resultType.defaults(rows);
	if (!args.some((arg) => isNullable(arg.type))) return definition.execute(args, resultType, rows, context);
	let nulls: Uint8Array | undefined;
	let owned = false;
	const values: Argument[] = [];
	for (const arg of args) {
		if (!isNullable(arg.type)) {
			values.push(arg);
			continue;
		}
		const { nested } = arg.type;
		if (arg.column instanceof ColumnConst) {
			const inner = arg.column.data as ColumnNullable;
			if (inner.isNullAt(0)) return resultType.defaults(rows);
			values.push({ name: arg.name, type: nested, column: new ColumnConst(inner.nested, rows) });
			continue;
		}
		const column = arg.column as ColumnNullable;
		values.push({ name: arg.name, type: nested, column: column.nested });
		if (!nulls) nulls = column.nulls;
		else {
			if (!owned) nulls = nulls.slice();
			owned = true;
			for (let row = 0; row < rows; row++) nulls[row]! |= column.nulls[row]!;
		}
	}
	const innerType = isNullable(resultType) ? resultType.nested : resultType;
	const result = definition.execute(values, innerType, rows, context).full();
	return wrapNulls(result, nulls ?? new Uint8Array(rows), resultType);
}

/** Puts a null map around a column if the type is nullable. */
export function wrapNulls(column: Column, nulls: Uint8Array, resultType: DataType): Column {
	if (!isNullable(resultType)) return column;
	if (column instanceof ColumnNullable) {
		const merged = nulls.slice();
		for (let row = 0; row < merged.length; row++) merged[row]! |= column.nulls[row]!;
		return new ColumnNullable(column.nested, merged);
	}
	return new ColumnNullable(column, nulls);
}

/** The value of a constant argument, or `undefined` if the argument is missing or not constant. */
export function constantValue(arg: ArgumentInfo | Argument | undefined): Value | undefined {
	if (!arg) return undefined;
	if ("constant" in arg && arg.constant) return arg.constant.get(0);
	if ("column" in arg && arg.column.isConst) return arg.column.get(0);
	return undefined;
}

/** Throws the error for an argument of a wrong type. */
export function illegalType(definition: { name: string }, type: DataType, what = "argument"): never {
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${type.name} of ${what} of function ${definition.name}`);
}

export type { FunctionType };
export { makeNullable };
