import {
	Column,
	ColumnArray,
	type ColumnBuilder,
	ColumnConst,
	ColumnLowCardinality,
	ColumnMap,
	ColumnNullable,
	ColumnTuple,
	ColumnVector,
	type RowIndexes,
	type Value,
} from "../columns/index.ts";
import { DbError } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import {
	ArrayType,
	type DataType,
	DynamicType,
	type FunctionType,
	isLowCardinality,
	isNullable,
	LowCardinalityType,
	MapType,
	makeNullable,
	makeNullableSafe,
	NullableType,
	removeLowCardinality,
	TupleType,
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
	/** What a stateful function has to remember of earlier blocks. Checkpoints of streaming queries save it. */
	readonly memory?: FunctionMemory;
	/** Lets the query rest for so many milliseconds once the running block is done. Without it functions block the thread. */
	pause?(milliseconds: number): void;
	/** Throws unless the user has a right such as `demangle`. Absent if everybody may do everything. */
	checkRight?(name: string): void;
	/** Lets the query wait for something that never fails, once the running block is done. */
	settle?(work: Promise<unknown>): void;
	/** Has something closed when the query ends or is cancelled. */
	onEnd?(close: (reason?: unknown) => void): void;
	/** Things of the server that some functions reach for, such as dictionaries. Absent in the plain engine. */
	readonly services?: FunctionServices;
	/** The query reads from other servers, which compute parts of it. */
	readonly isDistributed?: boolean;
}

/** Numbers and columns that a stateful function keeps under names of its own. */
export type FunctionMemory = Map<string, number | bigint | { readonly type: DataType; readonly column: Column }>;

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
	/** Those of them that have to be written exactly all the same. */
	readonly exactNames?: readonly string[];
	/** Number of arguments, or the least and the most. Any number if absent. */
	readonly arity?: number | readonly [least: number, most: number];

	/** The type of the result; throws if the arguments do not fit. With default handling of nulls, types come without `nullable`. */
	returnType(args: readonly ArgumentInfo[], context: FunctionContext): DataType;
	/** Computes all rows at once. Arguments may be {@link ColumnConst}; use `column.full()` for a plain column. */
	execute(args: readonly Argument[], resultType: DataType, rows: number, context: FunctionContext): Column;

	/** Another definition that computes the result for some types, as they are before `nullable` and `low_cardinality` are taken off. */
	specialize?(args: readonly Argument[]): FunctionDefinition | undefined;
	/** By default a null argument makes the result null, and the function sees only the values. */
	readonly ownNulls?: boolean;
	/** What stands in place of null in the last argument, for functions that fail on the default value, such as division. */
	readonly nullFill?: number;
	/** By default, with {@link ownNulls} the other way round, a dynamic argument is taken apart and the function runs for each type in it. */
	readonly ownDynamic?: boolean;
	/** The type of the result for a dynamic argument, if it is always the same. Without it the result is dynamic too. */
	readonly dynamicResult?: DataType;
	/** By default the function runs on the dictionary if there is just one low_cardinality argument, and else on plain columns. */
	readonly ownLowCardinality?: boolean;
	/** `false` if the function never runs on a dictionary, and so never gives low_cardinality. */
	readonly onDictionary?: boolean;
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
	/** `false` if a call with constants must not be computed ahead of the query, as with `sleep`; `"with arguments"` if only one without any. */
	readonly foldable?: boolean | "with arguments";
	/** `true` if each server gives its own answer, so that a query for other servers must leave the call to them. */
	readonly ofServer?: boolean;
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
	readonly cheap?: boolean | ((args: readonly { readonly type: DataType; readonly isConst: boolean }[]) => boolean);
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

	/** The same body with its result changed. */
	withResult(returnType: DataType, change: (column: Column) => Column): ColumnFunction {
		const run = (args: readonly Argument[], rows: number) => change(this.#run(args, rows));
		return new ColumnFunction(this.size, this.captured, this.parameterCount, returnType, run);
	}

	/** The same body with other captured values. */
	withCaptured(size: number, columns: readonly Column[]): ColumnFunction {
		const captured = this.captured.map((argument, i) => ({ ...argument, column: columns[i]! }));
		return new ColumnFunction(size, captured, this.parameterCount, this.returnType, this.#run);
	}

	#map(size: number, change: (column: Column) => Column): ColumnFunction {
		return this.withCaptured(
			size,
			this.captured.map(({ column }) => change(column)),
		);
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

	builder(capacity?: number): ColumnBuilder {
		return new FunctionColumnBuilder(this, capacity);
	}
}

/** Collects rows of a lambda, which are those of the values that it captured. */
class FunctionColumnBuilder implements ColumnBuilder {
	readonly #column: ColumnFunction;
	readonly #captured: readonly ColumnBuilder[];
	size = 0;

	constructor(column: ColumnFunction, capacity?: number) {
		this.#column = column;
		this.#captured = column.captured.map((argument) => argument.column.full().builder(capacity));
	}

	append(): never {
		throw new DbError("NOT_IMPLEMENTED", "Cannot add a value to lambdas");
	}

	appendDefault(): void {
		for (const builder of this.#captured) builder.appendDefault();
		this.size++;
	}

	appendFrom(source: ColumnFunction, row: number): void {
		this.appendRange(source, row, row + 1);
	}

	appendRange({ captured }: ColumnFunction, start: number, end: number): void {
		for (const [i, builder] of this.#captured.entries()) builder.appendRange(captured[i]!.column.full(), start, end);
		this.size += end - start;
	}

	pop(count: number): void {
		for (const builder of this.#captured) builder.pop(count);
		this.size -= count;
	}

	finish(): ColumnFunction {
		const { size } = this;
		this.size = 0;
		return this.#column.withCaptured(
			size,
			this.#captured.map((builder) => builder.finish()),
		);
	}
}

const functions = new Map<string, FunctionDefinition>();
const anyCaseFunctions = new Map<string, FunctionDefinition>();

/** Adds functions. A later definition replaces an earlier one with the same name. */
export function registerFunctions(...definitions: readonly FunctionDefinition[]): void {
	for (const definition of definitions) {
		for (const name of [definition.name, ...(definition.aliases ?? [])]) {
			functions.set(name, definition);
			if (definition.anyCase && !definition.exactNames?.includes(name)) anyCaseFunctions.set(name.toLowerCase(), definition);
		}
	}
}

export function findFunction(name: string): FunctionDefinition | undefined {
	return functions.get(name) ?? anyCaseFunctions.get(name.toLowerCase());
}

/** Functions that are no calculations on values, but something that a query does. */
const namesOfOthers = ["array_join", "emit_version"];

/** All names, aliases included. */
export function functionNames(): Iterable<string> {
	return [...namesOfOthers, ...functions.keys()];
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

/** The position of the first dynamic argument, if the function has to be run for each type in it. */
function dynamicPosition(definition: FunctionDefinition, args: readonly { readonly type: DataType }[]): number {
	if (definition.ownDynamic ?? definition.ownNulls) return -1;
	return args.findIndex((arg) => arg.type.id === "dynamic");
}

/** Whether a call with constant arguments is a constant. Calls that run for each type in a dynamic value are not. */
export function isFoldable(definition: FunctionDefinition, args: readonly { readonly type: DataType }[]): boolean {
	const { foldable = true } = definition;
	return (foldable === "with arguments" ? args.length > 0 : foldable) && dynamicPosition(definition, args) < 0;
}

/** The type of the result of a call, with nulls and dictionaries handled. */
export function resolveReturnType(definition: FunctionDefinition, args: readonly ArgumentInfo[], context: FunctionContext): DataType {
	checkArity(definition, args.length);
	const variable = definition.constantArguments?.find((position) => position < args.length && !args[position]!.constant);
	const notConstant = () => new DbError("ILLEGAL_COLUMN", `Argument at index ${variable} for function ${definition.name} must be constant`);
	if (dynamicPosition(definition, args) >= 0) {
		if (variable !== undefined) throw notConstant();
		if (definition.dynamicResult) return makeNullableSafe(definition.dynamicResult);
		return new DynamicType(Math.max(...args.map(({ type }) => (type instanceof DynamicType ? type.maxTypes : 0))));
	}
	if (variable === undefined) return resolveWithDictionaries(definition, args, context);
	try {
		resolveWithDictionaries(definition, args, context);
	} catch (error) {
		// Wrong types are reported first. Other errors come from the missing constant.
		if (error instanceof DbError) throw error;
	}
	throw notConstant();
}

function resolveWithDictionaries(definition: FunctionDefinition, args: readonly ArgumentInfo[], context: FunctionContext): DataType {
	if (!definition.ownLowCardinality && args.some((arg) => plainType(arg.type) !== arg.type)) {
		const constants = args.every((arg) => arg.constant || isLowCardinality(arg.type));
		const dictionaries = args.filter((arg) => isLowCardinality(arg.type)).length;
		const encoded = args.filter((arg) => isLowCardinality(arg.type) && !arg.constant).length;
		const type = resolveWithNulls(
			definition,
			args.map((arg) => plainInfo(arg)),
			context,
		);
		if (constants && dictionaries > 0 && encoded <= 1 && definition.onDictionary !== false && type.canBeLowCardinality)
			return new LowCardinalityType(type);
		return type;
	}
	return resolveWithNulls(definition, args, context);
}

const plainTypes = new WeakMap<DataType, DataType>();

/** The type without `low_cardinality`, also inside of arrays, tuples and maps. */
export function plainType(type: DataType): DataType {
	if (isLowCardinality(type)) return type.nested;
	if (!(type instanceof ArrayType || type instanceof TupleType || type instanceof MapType)) return type;
	let plain = plainTypes.get(type);
	if (!plain) {
		plain = makePlain(type);
		plainTypes.set(type, plain);
	}
	return plain;
}

function makePlain(type: ArrayType | TupleType | MapType): DataType {
	if (type instanceof ArrayType) {
		const nested = plainType(type.nested);
		return nested === type.nested ? type : new ArrayType(nested);
	}
	if (type instanceof MapType) {
		const key = plainType(type.key);
		const value = plainType(type.value);
		return key === type.key && value === type.value ? type : new MapType(key, value);
	}
	const elements = type.elements.map(plainType);
	if (elements.every((element, i) => element === type.elements[i])) return type;
	return new TupleType(elements, type.hasNames ? type.names : undefined);
}

/** A column of `type` as a column of {@link plainType}. */
export function plainColumn(column: Column, type: DataType): Column {
	if (column instanceof ColumnConst) return new ColumnConst(plainColumn(column.data, type), column.size);
	if (column instanceof ColumnLowCardinality) return column.decode();
	if (plainType(type) === type) return column;
	if (column instanceof ColumnFunction) return column.withResult(plainType(type), (result) => plainColumn(result, type));
	if (column instanceof ColumnArray) return new ColumnArray(column.offsets, plainColumn(column.data, (type as ArrayType).nested));
	if (column instanceof ColumnMap) {
		const { key, value } = type as MapType;
		return ColumnMap.from(column.offsets, plainColumn(column.keys, key), plainColumn(column.values, value));
	}
	const { elements } = type as TupleType;
	return new ColumnTuple(
		(column as ColumnTuple).elements.map((element, i) => plainColumn(element, elements[i]!)),
		column.size,
	);
}

function plainInfo(arg: ArgumentInfo): ArgumentInfo {
	const type = plainType(arg.type);
	if (type === arg.type) return arg;
	return { name: arg.name, type, constant: arg.constant && plainColumn(arg.constant.full(), arg.type) };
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
	return makeNullable(definition.returnType(values, context));
}

type DynamicRunner = (
	definition: FunctionDefinition,
	args: readonly Argument[],
	position: number,
	resultType: DataType,
	rows: number,
	context: FunctionContext,
) => Column;

let runOnDynamic: DynamicRunner | undefined;

/** Set by the core functions, which know how to change types. */
export function setDynamicRunner(runner: DynamicRunner): void {
	runOnDynamic = runner;
}

/** Runs a function on columns, with constants, dictionaries and nulls handled as its definition says. */
export function executeFunction(
	definition: FunctionDefinition,
	args: readonly Argument[],
	resultType: DataType,
	rows: number,
	context: FunctionContext,
): Column {
	const dynamic = dynamicPosition(definition, args);
	if (dynamic >= 0) return runOnDynamic!(definition, args, dynamic, resultType, rows, context);
	const special = definition.specialize?.(args);
	if (special) return executeFunction(special, args, resultType, rows, context);
	if (definition.ownLowCardinality || !args.some((arg) => plainType(arg.type) !== arg.type)) {
		return executeOnConstants(definition, args, resultType, rows, context);
	}
	if (isLowCardinality(resultType)) {
		// Compute each entry of the dictionary once.
		const position = args.findIndex((arg) => arg.column instanceof ColumnLowCardinality);
		if (position < 0) {
			const plain = args.map((arg) => plainArgument(arg));
			const column = executeOnConstants(definition, plain, resultType.nested, rows, context);
			return column instanceof ColumnConst ? constantEntry(column, rows) : ColumnLowCardinality.encode(column.full());
		}
		const source = args[position]!.column as ColumnLowCardinality;
		if (source.dictionary.size <= Math.max(rows, 16)) {
			const { size } = source.dictionary;
			const plain = args.map((arg, i): Argument => {
				if (i === position) return { name: arg.name, type: removeLowCardinality(arg.type), column: source.dictionary };
				const argument = plainArgument(arg);
				return { ...argument, column: new ColumnConst((argument.column as ColumnConst).data, size) };
			});
			try {
				const dictionary = executeOnConstants(definition, plain, resultType.nested, size, context);
				if (dictionary instanceof ColumnConst && plain.some(({ column }) => isNullConstant(column))) return constantEntry(dictionary, rows);
				return new ColumnLowCardinality(clearZeroSigns(dictionary.full()), source.indexes);
			} catch (error) {
				// An entry that no row uses may be to blame. If not, the same error comes again below.
				if (!(error instanceof DbError)) throw error;
			}
		}
	}
	const plain = args.map((arg) => plainArgument(arg));
	const column = executeOnConstants(definition, plain, removeLowCardinality(resultType), rows, context);
	if (!isLowCardinality(resultType)) return column;
	return column instanceof ColumnConst ? constantEntry(column, rows) : ColumnLowCardinality.encode(column.full());
}

/** The same constant with a dictionary. */
const constantEntry = ({ data }: ColumnConst, rows: number): Column => new ColumnConst(ColumnLowCardinality.encode(data), rows);

/** Functions that leave nulls to their caller give a constant for it, whatever the other arguments are. */
export const isNullConstant = (column: Column | undefined): boolean =>
	column instanceof ColumnConst && column.data.kind === "nullable" && column.data.isNullAt(0);

/** Dictionaries have no -0, since it is equal to the default value. */
function clearZeroSigns(column: Column): Column {
	if (column instanceof ColumnNullable) {
		const nested = clearZeroSigns(column.nested);
		return nested === column.nested ? column : new ColumnNullable(nested, column.nulls);
	}
	if (column.kind !== "f64" && column.kind !== "f32") return column;
	const { kind, data } = column as ColumnVector;
	return new ColumnVector(
		kind,
		(data as Float64Array).map((value) => (value === 0 ? 0 : value)),
	);
}

function plainArgument(arg: Argument): Argument {
	const type = plainType(arg.type);
	return type === arg.type ? arg : { name: arg.name, type, column: plainColumn(arg.column, arg.type) };
}

function executeOnConstants(
	definition: FunctionDefinition,
	args: readonly Argument[],
	resultType: DataType,
	rows: number,
	context: FunctionContext,
): Column {
	if (!definition.ownConstants && args.length > 0 && rows !== 1 && args.every((arg) => arg.column.isConst)) {
		// Without rows only the types matter, but some functions fail for values of theirs.
		const waits = !isFoldable(definition, args) || args.some(({ type }) => type.id === "set");
		if (rows === 0 && waits) return resultType.createColumn();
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
	if (args.some((arg) => isNullable(arg.type) && arg.type.onlyNull)) return new ColumnConst(resultType.defaults(1), rows);
	if (args.some((arg) => arg.type.id === "nothing")) return resultType.defaults(rows);
	if (!args.some((arg) => isNullable(arg.type))) return definition.execute(args, resultType, rows, context);
	let nulls: Uint8Array | undefined;
	let owned = false;
	const values: Argument[] = [];
	for (const [position, arg] of args.entries()) {
		if (!isNullable(arg.type)) {
			values.push(arg);
			continue;
		}
		const { nested } = arg.type;
		if (arg.column instanceof ColumnConst) {
			// Even for null the function runs, on the default value; if that fails, so does the query.
			const inner = arg.column.data as ColumnNullable;
			const isNull = inner.isNullAt(0);
			const fills = isNull && definition.nullFill !== undefined && position === args.length - 1;
			values.push({
				name: arg.name,
				type: nested,
				column: new ColumnConst(fills ? fillNulls(inner, nested, definition.nullFill!) : inner.nested, rows),
			});
			if (isNull) {
				nulls = new Uint8Array(rows).fill(1);
				owned = true;
			}
			continue;
		}
		const column = arg.column as ColumnNullable;
		const fills = definition.nullFill !== undefined && position === args.length - 1 && column.hasNulls();
		values.push({ name: arg.name, type: nested, column: fills ? fillNulls(column, nested, definition.nullFill!) : column.nested });
		if (!nulls) nulls = column.nulls;
		else {
			if (!owned) nulls = nulls.slice();
			owned = true;
			for (let row = 0; row < rows; row++) nulls[row]! |= column.nulls[row]!;
		}
	}
	const innerType = isNullable(resultType) ? resultType.nested : resultType;
	const result = definition.execute(values, innerType, rows, context).full();
	if (isNullable(resultType) && args.some(({ column }) => isNullConstant(column))) return new ColumnConst(resultType.defaults(1), rows);
	return wrapNulls(result, nulls ?? new Uint8Array(rows), resultType);
}

/** The values with a number in place of nulls. */
function fillNulls(column: ColumnNullable, nested: DataType, value: number): Column {
	const { size } = column;
	const fill = nested.columnOf([typeof nested.defaultValue() === "bigint" ? BigInt(value) : value]);
	if (column.nested instanceof ColumnVector) {
		const data = column.nested.data.slice() as Float64Array;
		const number = (fill as ColumnVector).data[0] as number;
		for (let row = 0; row < size; row++) if (column.nulls[row] !== 0) data[row] = number;
		return new ColumnVector(column.nested.kind, data);
	}
	const builder = column.nested.builder(size);
	for (let row = 0; row < size; row++) {
		if (column.isNullAt(row)) builder.appendFrom(fill, 0);
		else builder.appendFrom(column.nested, row);
	}
	return builder.finish();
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
