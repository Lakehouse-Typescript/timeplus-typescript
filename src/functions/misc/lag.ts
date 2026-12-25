import { type Column, ColumnArray, concatColumns } from "../../columns/index.ts";
import { fail } from "../../common/errors.ts";
import { ArrayType, type DataType, getLeastSupertype, isInteger } from "../../types/index.ts";
import { castColumn } from "../core/cast.ts";
import { register } from "../core/define.ts";
import type { Argument, ArgumentInfo, FunctionContext, FunctionDefinition } from "../function.ts";
import { asTheyAre } from "./columns.ts";
import { takeDefaults } from "./rows.ts";

/** `lag` and `lags`, which remember the rows of earlier blocks. */

const MAX_OFFSET = 1 << 30;

const wrongCount = (name: string, count: number, expected: string) =>
	fail(
		"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
		`Number of arguments for function '${name}' doesn't match: passed ${count}, should be from ${expected}`,
	);

function checkOffset(name: string, type: DataType, which: string): void {
	if (isInteger(type)) return;
	fail("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${type.name} of ${which} of function '${name}' - should be an integer`);
}

function checkValue(name: string, type: DataType): void {
	if (type.id === "json") fail("ILLEGAL_TYPE_OF_ARGUMENT", `No support type ${type.name} of argument 1 of function '${name}'`);
}

function constantOffset(name: string, constant: Column | undefined): number {
	if (constant) return Number(constant.get(0));
	return fail("ILLEGAL_TYPE_OF_ARGUMENT", `Invalid offset, only support constant offset in current query. '${name}'`);
}

/** The nearest and the farthest row to look back to. */
function offsets(name: string, args: readonly { readonly constant?: Column | undefined }[]): { from: number; to: number } {
	const from = args.length > 1 ? constantOffset(name, args[1]!.constant) : 1;
	const to = name === "lags" ? constantOffset(name, args[2]!.constant) : from;
	const least = name === "lags" ? 0 : 1;
	const invalid = (expected: string) => fail("ARGUMENT_OUT_OF_BOUND", `Invalid offset: ${from} in function ${name}, expected ${expected}`);
	if (from < least || from > MAX_OFFSET) invalid(`[${least}, ${MAX_OFFSET}]`);
	if (to < from || to - from + 1 > MAX_OFFSET) invalid(`[1, ${MAX_OFFSET}]`);
	return { from, to };
}

/** Rows of earlier blocks, the last ones only, and the rows of this block behind them. */
function withHistory(name: string, source: Column, longest: number, { call, storage }: FunctionContext): Column {
	const memory = call ?? storage;
	const before = memory.get(name) as Column | undefined;
	const all = before ? concatColumns([before, source]) : source;
	memory.set(name, all.slice(Math.max(0, all.size - longest), all.size));
	return all;
}

const asInfos = (args: readonly Argument[]) => args.map(({ column }) => ({ constant: column.isConst ? column : undefined }));

const common = { ...asTheyAre, stateful: true, deterministic: false, deterministicInQuery: false, foldable: false } as const;

const lag: FunctionDefinition = {
	name: "lag",
	...common,
	returnType(args) {
		if (args.length < 1 || args.length > 3) wrongCount("lag", args.length, "1 or 2 or 3");
		const [value, offset, other] = args;
		checkValue("lag", value!.type);
		if (offset) checkOffset("lag", offset.type, "second argument");
		const type = other ? getLeastSupertype([value!.type, other.type]) : value!.type;
		offsets("lag", args);
		return type;
	},
	execute(args, type, rows, context) {
		const [value, , other] = args;
		const source = castColumn(value!.column, value!.type, type, context).full();
		if (rows === 0) return source;
		const { from } = offsets("lag", asInfos(args));
		const all = withHistory("lag", source, from, context);
		const first = all.size - rows - from;
		const taken = Int32Array.from({ length: rows }, (_, row) => Math.max(first + row, -1));
		const found = all.gather(taken);
		return other ? takeDefaults(found, taken, castColumn(other.column, other.type, type, context), rows) : found;
	},
};

function elementType([value, from, to, other]: readonly ArgumentInfo[]): DataType {
	checkValue("lags", value!.type);
	checkOffset("lags", from!.type, "argument 1");
	checkOffset("lags", to!.type, "argument 2");
	return other ? getLeastSupertype([value!.type, other.type]) : value!.type;
}

const lags: FunctionDefinition = {
	name: "lags",
	...common,
	returnType(args) {
		if (args.length < 3 || args.length > 4) wrongCount("lags", args.length, "3 or 4");
		const type = new ArrayType(elementType(args));
		offsets("lags", args);
		return type;
	},
	execute(args, type, rows, context) {
		const { nested } = type as ArrayType;
		const [value, , , other] = args;
		const source = castColumn(value!.column, value!.type, nested, context).full();
		if (rows === 0) return type.createColumn();
		const { from, to } = offsets("lags", asInfos(args));
		const count = to - from + 1;
		const all = withHistory("lags", source, to, context);
		const taken = new Int32Array(rows * count);
		const ends = new Uint32Array(rows + 1);
		for (let row = 0, at = 0, first = all.size - rows - from; row < rows; row++, first++) {
			for (let i = 0; i < count; i++) taken[at++] = Math.max(first - i, -1);
			ends[row + 1] = at;
		}
		const found = all.gather(taken);
		if (!other) return new ColumnArray(ends, found);
		const defaults = castColumn(other.column, other.type, nested, context);
		const repeated = defaults.isConst ? nested.constant(defaults.get(0), taken.length) : defaults.replicate(ends);
		return new ColumnArray(ends, takeDefaults(found, taken, repeated, taken.length));
	},
};

register(lag, lags);
