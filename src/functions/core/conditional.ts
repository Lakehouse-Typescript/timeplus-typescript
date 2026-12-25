import { type Column, ColumnConst, type ColumnFixedString, ColumnNullable, ColumnString, type ColumnVector } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { type DataType, getLeastSupertype, getLeastSupertypeOrVariant, isNullable, removeNullable } from "../../types/index.ts";
import type { Argument, FunctionContext, FunctionDefinition } from "../function.ts";
import { castColumn } from "./cast.ts";
import { register } from "./define.ts";
import { computedWhere, isLazy } from "./lazy.ts";
import { selectRows } from "./select.ts";

const isCondition = (type: DataType) => type.id === "bool" || type.id === "uint8";
const onlyNull = (type: DataType) => isNullable(type) && type.onlyNull;

/** The common type of all branches. */
function branchType(branches: readonly DataType[], context: FunctionContext): DataType {
	const { settings } = context;
	const variant = settings.bool("allow_experimental_variant_type") && settings.bool("use_variant_as_common_type");
	return variant ? getLeastSupertypeOrVariant(branches) : getLeastSupertype(branches);
}

/** 1 where a condition holds; null counts as false. */
function conditionMask({ column }: Argument): Uint8Array {
	const data = column as ColumnVector | ColumnNullable;
	if (data instanceof ColumnNullable) {
		const values = (data.nested as ColumnVector).data as Uint8Array;
		const mask = new Uint8Array(values.length);
		for (let row = 0; row < mask.length; row++) mask[row] = values[row] !== 0 && data.nulls[row] === 0 ? 1 : 0;
		return mask;
	}
	return data.data as Uint8Array;
}

/**
 * Goes through pairs of a condition and a value, and takes for each row the value of the first condition that holds, or else the last
 * argument. Arguments that were put off are computed only for the rows that get so far.
 */
function choose(
	args: readonly Argument[],
	resultType: DataType,
	rows: number,
	context: FunctionContext,
	convert: typeof castColumn = castColumn,
): Column {
	const sources: Column[] = [];
	const none = args.length < 500 ? 255 : 65535;
	const choice = (none === 255 ? new Uint8Array(rows) : new Uint16Array(rows)).fill(none);
	let open: Uint8Array | undefined;
	let openCount = rows;
	const everything = () => new Uint8Array(rows).fill(1);
	const isLazyUse = args.some(({ column }) => isLazy(column));

	const take = (branch: Argument, mask: Uint8Array | undefined, count: number) => {
		const value = isLazyUse ? computedWhere(branch, mask ?? everything(), count) : branch;
		sources.push(convert(value.column, value.type, resultType, context));
	};

	for (let i = 0; i + 1 < args.length && openCount > 0; i += 2) {
		const condition = isLazyUse ? computedWhere(args[i]!, open ?? everything(), openCount) : args[i]!;
		if (onlyNull(condition.type)) continue;
		if (condition.column instanceof ColumnConst) {
			const { value } = condition.column;
			if (value === null || value === 0) continue;
			take(args[i + 1]!, open, openCount);
			if (sources.length === 1) return sources[0]!;
			const number = sources.length - 1;
			for (let row = 0; row < rows; row++) if (choice[row] === none) choice[row] = number;
			return selectRows(choice, sources, rows);
		}
		const holds = conditionMask(condition);
		const number = sources.length;
		const mask = new Uint8Array(rows);
		const rest = new Uint8Array(rows);
		let count = 0;
		for (let row = 0; row < rows; row++) {
			if (choice[row] !== none) continue;
			if (holds[row] !== 0) {
				choice[row] = number;
				mask[row] = 1;
				count++;
			} else rest[row] = 1;
		}
		take(args[i + 1]!, mask, count);
		open = rest;
		openCount -= count;
	}
	if (openCount > 0 || sources.length === 0) {
		take(args.at(-1)!, open, openCount);
		if (sources.length === 1) return sources[0]!;
		const number = sources.length - 1;
		for (let row = 0; row < rows; row++) if (choice[row] === none) choice[row] = number;
	}
	return selectRows(choice, sources, rows);
}

/** Unlike `cast` and `multi_if`, `if` leaves the zero bytes at the end of fixed strings where they are. */
function castWholeTexts(column: Column, from: DataType, to: DataType, context: FunctionContext): Column {
	if (to.id !== "string" || from.id !== "fixed_string") return castColumn(column, from, to, context);
	if (column instanceof ColumnConst) return new ColumnConst(castWholeTexts(column.data, from, to, context), column.size);
	const { chars, width, size } = column as ColumnFixedString;
	return new ColumnString(
		Uint32Array.from({ length: size + 1 }, (_, row) => row * width),
		chars,
	);
}

/** If one branch is null, the values of the other one stay as they are under the nulls, where `assume_not_null` finds them. */
function chooseOrNull(args: readonly Argument[], resultType: DataType, context: FunctionContext): Column | undefined {
	const [condition, then, otherwise] = args as [Argument, Argument, Argument];
	const isNull = ({ column }: Argument) => column instanceof ColumnConst && column.value === null;
	if (isNull(then) === isNull(otherwise) || !isNullable(resultType)) return undefined;
	const value = isNull(then) ? otherwise : then;
	if (isLazy(value.column)) return undefined;
	const { nested, nulls } = castColumn(value.column, value.type, resultType, context).full() as ColumnNullable;
	const holds = conditionMask(condition);
	const map = new Uint8Array(nulls.length);
	if (isNull(then)) for (let row = 0; row < map.length; row++) map[row] = nulls[row] !== 0 || holds[row] !== 0 ? 1 : 0;
	else for (let row = 0; row < map.length; row++) map[row] = nulls[row] !== 0 || holds[row] === 0 ? 1 : 0;
	return new ColumnNullable(nested, map);
}

const ifFunction: FunctionDefinition = {
	name: "if",
	arity: 3,
	ownNulls: true,
	onDictionary: false,
	cheap: true,
	returnType(args, context) {
		const [condition, then, otherwise] = args.map(({ type }) => type) as [DataType, DataType, DataType];
		if (onlyNull(condition)) return otherwise;
		const plain = removeNullable(condition);
		if (!isCondition(plain)) {
			throw new DbError(
				"ILLEGAL_TYPE_OF_ARGUMENT",
				`Illegal type ${plain.name} of first argument (condition) of function if. Must be uint8 or bool`,
			);
		}
		return branchType([then, otherwise], context);
	},
	execute(args, resultType, rows, context) {
		const trims = args[0]!.column instanceof ColumnConst || args.some(({ type }, i) => i > 0 && isNullable(type));
		const convert = trims ? castColumn : castWholeTexts;
		const [condition, then, otherwise] = args as [Argument, Argument, Argument];
		const isPlain = !(condition.column instanceof ColumnConst || onlyNull(condition.type));
		const result = isPlain && chooseOrNull(args, resultType, context);
		if (result) return result;
		if (!isPlain || args.some(({ column }) => isLazy(column))) return choose(args, resultType, rows, context, convert);
		let choice = conditionMask(condition);
		if (removeNullable(condition.type).id !== "bool") choice = choice.map((value) => (value === 0 ? 0 : 1));
		return selectRows(
			choice,
			[otherwise, then].map(({ column, type }) => convert(column, type, resultType, context)),
			rows,
		);
	},
	shortCircuit: { alwaysComputed: (position) => position === 0 },
};

const multiIf: FunctionDefinition = {
	name: "multi_if",
	ownNulls: true,
	onDictionary: false,
	cheap: true,
	returnType(args, context) {
		if (args.length < 3 || args.length % 2 === 0) {
			throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", "Invalid number of arguments for function multi_if");
		}
		for (let i = 0; i + 1 < args.length; i += 2) {
			const { type } = args[i]!;
			if (onlyNull(type) || isCondition(removeNullable(type))) continue;
			throw new DbError(
				"ILLEGAL_TYPE_OF_ARGUMENT",
				`Illegal type ${type.name} of argument (condition) of function multi_if. Must be uint8`,
			);
		}
		const branches = args.filter((_, i) => i % 2 === 1 || i === args.length - 1).map(({ type }) => type);
		return branchType(branches, context);
	},
	execute: (args, resultType, rows, context) => choose(args, resultType, rows, context),
	shortCircuit: { alwaysComputed: (position) => position === 0 },
};

register(ifFunction, multiIf, { ...multiIf, name: "case_without_expr" }, { ...multiIf, name: "case_without_expression" });
