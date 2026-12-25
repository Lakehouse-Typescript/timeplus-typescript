import {
	type Column,
	ColumnConst,
	type ColumnFixedString,
	ColumnNullable,
	ColumnString,
	ColumnTuple,
	ColumnVector,
} from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import {
	ArrayType,
	type DataType,
	DecimalType,
	DynamicType,
	getLeastSupertype,
	getLeastSupertypeOrVariant,
	isDecimal,
	isNullable,
	removeNullable,
	TupleType,
} from "../../types/index.ts";
import type { Argument, FunctionContext, FunctionDefinition } from "../function.ts";
import { castColumn } from "./cast.ts";
import { dataOf, register } from "./define.ts";
import { computed, computedWhere, isLazy } from "./lazy.ts";
import { withoutNulls } from "./nulls.ts";
import { selectRows } from "./select.ts";

const isCondition = (type: DataType) => type.id === "bool" || type.id === "uint8";
const onlyNull = (type: DataType) => isNullable(type) && type.onlyNull;

/** The common type of all branches. */
function branchType(branches: readonly DataType[], context: FunctionContext): DataType {
	const { settings } = context;
	const variant = settings.bool("allow_experimental_variant_type") && settings.bool("use_variant_as_common_type");
	return variant ? getLeastSupertypeOrVariant(branches) : getLeastSupertype(branches);
}

/** Not 0 where a condition holds; null counts as false. */
function conditionMask({ column }: Argument): Uint8Array {
	const data = column as ColumnVector | ColumnNullable;
	if (data instanceof ColumnNullable) {
		const values = (data.nested as ColumnVector).data as Uint8Array;
		const mask = new Uint8Array(values.length);
		for (let row = 0; row < mask.length; row++) mask[row] = data.nulls[row] === 0 ? values[row]! : 0;
		return mask;
	}
	return data.data as Uint8Array;
}

/**
 * Goes through pairs of a condition and a value, and takes for each row the value of the first condition that holds, or else the last
 * argument. Arguments that were put off are computed only for the rows that get so far.
 */
function choose(args: readonly Argument[], resultType: DataType, rows: number, context: FunctionContext): Column {
	const sources: Column[] = [];
	const none = args.length < 500 ? 255 : 65535;
	const choice = (none === 255 ? new Uint8Array(rows) : new Uint16Array(rows)).fill(none);
	let open: Uint8Array | undefined;
	let openCount = rows;
	const everything = () => new Uint8Array(rows).fill(1);
	const isLazyUse = args.some(({ column }) => isLazy(column));

	const take = (branch: Argument, mask: Uint8Array | undefined, count: number) => {
		const value = isLazyUse ? computedWhere(branch, mask ?? everything(), count) : branch;
		sources.push(castColumn(value.column, value.type, resultType, context));
	};

	/** The result of a single branch. A constant is one for the query only if no condition had to be looked at. */
	const only = () => (open ? sources[0]!.full() : sources[0]!);

	// Without rows a constant condition decides all the same what the result is, which can be a constant.
	for (let i = 0; i + 1 < args.length && (openCount > 0 || rows === 0); i += 2) {
		const condition = isLazyUse ? computedWhere(args[i]!, open ?? everything(), openCount) : args[i]!;
		if (onlyNull(condition.type)) continue;
		if (condition.column instanceof ColumnConst) {
			const { value } = condition.column;
			if (value === null || value === 0) continue;
			take(args[i + 1]!, open, openCount);
			if (sources.length === 1) return only();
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
		const number = sources.length - 1;
		if (number > 0) for (let row = 0; row < rows; row++) if (choice[row] === none) choice[row] = number;
	}
	return sources.length === 1 ? only() : selectRows(choice, sources, rows);
}

/** Unlike `cast` and `multi_if`, `if` leaves the zero bytes at the end of fixed strings where they are. */
function castWholeTexts(column: Column, from: DataType, to: DataType, context: FunctionContext): Column {
	const [plainFrom, plainTo] = [removeNullable(from), removeNullable(to)];
	if (plainTo.id !== "string" || plainFrom.id !== "fixed_string") return castColumn(column, from, to, context);
	if (column instanceof ColumnConst) return new ColumnConst(castWholeTexts(column.data, from, to, context), column.size);
	if (isNullable(to)) {
		const nulls = column instanceof ColumnNullable ? column.nulls : new Uint8Array(column.size);
		return new ColumnNullable(castWholeTexts(withoutNulls(column), plainFrom, plainTo, context), nulls);
	}
	const { chars, width, size } = column as ColumnFixedString;
	return new ColumnString(
		Uint32Array.from({ length: size + 1 }, (_, row) => row * width),
		chars,
	);
}

const isAlwaysNull = ({ type, column }: Argument) => onlyNull(type) || (column instanceof ColumnConst && column.value === null);

/**
 * If one branch is null, the values of the other one stay as they are under the nulls, where `assume_not_null` finds them. Values that were
 * nullable already, or that had to be converted, are kept only where the condition is exactly 1.
 */
function pickOrNull(holds: Uint8Array, then: Argument, otherwise: Argument, resultType: DataType, context: FunctionContext): Column {
	const { type, column } = isAlwaysNull(then) ? otherwise : then;
	const { nested, nulls } = castColumn(column, type, resultType, context).full() as ColumnNullable;
	const map = new Uint8Array(nulls.length);
	if (isAlwaysNull(then)) for (let row = 0; row < map.length; row++) map[row] = nulls[row] !== 0 || holds[row] !== 0 ? 1 : 0;
	else if (type.equals(removeNullable(resultType))) for (let row = 0; row < map.length; row++) map[row] = holds[row] === 0 ? 1 : 0;
	else for (let row = 0; row < map.length; row++) map[row] = nulls[row] !== 0 || holds[row] !== 1 ? 1 : 0;
	return new ColumnNullable(nested, map);
}

function elementOf({ type, column }: Argument, i: number): Argument {
	const element = (dataOf(column) as ColumnTuple).elements[i]!;
	return { name: "", type: (type as TupleType).elements[i]!, column: column.isConst ? new ColumnConst(element, column.size) : element };
}

/** The type for the values of a branch. Decimals in arrays keep their digits without regard to the scale: 1.00 can become 0.0100. */
function targetOf(type: DataType, other: DataType, result: DataType): DataType {
	if (!(type instanceof ArrayType && other instanceof ArrayType && result instanceof ArrayType)) return result;
	const [a, b, c] = [type.nested, other.nested, result.nested];
	return isDecimal(a) && isDecimal(b) && isDecimal(c) && a.scale !== b.scale
		? new ArrayType(new DecimalType(c.precision, a.scale))
		: result;
}

/** Picks the first value where `holds` is not 0, and the second one elsewhere; tuples element by element. `choice` has a 1 for all but 0. */
function pick(
	holds: Uint8Array,
	choice: Uint8Array,
	then: Argument,
	otherwise: Argument,
	resultType: DataType,
	context: FunctionContext,
): Column {
	const branches = [then, otherwise];
	if (branches.every(({ type }) => type instanceof TupleType)) {
		const elements = (resultType as TupleType).elements.map((type, i) =>
			pick(holds, choice, elementOf(then, i), elementOf(otherwise, i), type, context),
		);
		return new ColumnTuple(elements, holds.length);
	}
	if (isNullable(resultType) && isAlwaysNull(then) !== isAlwaysNull(otherwise))
		return pickOrNull(holds, then, otherwise, resultType, context);
	const hasNullMap = branches.some((branch) => isNullable(branch.type) && !branch.column.isConst && !isAlwaysNull(branch));
	if (hasNullMap && resultType instanceof DynamicType) {
		throw new DbError("ILLEGAL_COLUMN", `dynamic(max_types=${resultType.maxTypes}) cannot be inside Nullable column`);
	}
	const isPlain = hasNullMap || !branches.some(({ type }) => isNullable(type));
	const [a, b] = branches.map(({ type }) => removeNullable(type)) as [DataType, DataType];
	if (isPlain && isDecimal(a) && isDecimal(b) && a.scale !== b.scale) {
		throw new DbError("NOT_IMPLEMENTED", "Conditional functions with different decimal scales");
	}
	const convert = isPlain ? castWholeTexts : castColumn;
	const first = convert(then.column, then.type, targetOf(then.type, otherwise.type, resultType), context);
	const second = convert(otherwise.column, otherwise.type, targetOf(otherwise.type, then.type, resultType), context);
	const picked = selectRows(choice, [second, first], holds.length);
	if (choice !== holds && isPlain && !(first.isConst && second.isConst)) mixFloats(picked, holds, first, second);
	return picked;
}

/**
 * Proton takes a condition of 1 for granted when it picks floats. Any other one leaves the lowest bits of the first number as they are only
 * where `condition - 1` has a 0, and takes those of the other number elsewhere, so that `if(2, 5.5, 0.1)` can be off by a little.
 */
function mixFloats(result: Column, holds: Uint8Array, first: Column, second: Column): void {
	const numbers = result instanceof ColumnNullable ? result.nested : result;
	if (!(numbers instanceof ColumnVector) || (numbers.kind !== "f32" && numbers.kind !== "f64")) return;
	const width = numbers.kind === "f32" ? 4 : 8;
	const out = bytesOf(numbers);
	const [a, b] = [bytesOf(first), bytesOf(second)];
	const [stepA, stepB] = [first, second].map((column) => (column.isConst ? 0 : width)) as [number, number];
	for (let row = 0; row < holds.length; row++) {
		const mask = holds[row]! - 1;
		if (mask > 0) out[row * width] = (a[row * stepA]! & ~mask) | (b[row * stepB]! & mask);
	}
}

function bytesOf(column: Column): Uint8Array {
	const { data } = withoutNulls(dataOf(column)) as ColumnVector;
	return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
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
		const [, then, otherwise] = args as [Argument, Argument, Argument];
		const condition = computed(args[0]!);
		if (condition.column instanceof ColumnConst || onlyNull(condition.type)) return choose(args, resultType, rows, context);
		const holds = conditionMask(condition);
		const isOdd = removeNullable(condition.type).id !== "bool" && holds.some((value) => value > 1);
		const choice = isOdd ? holds.map((value) => (value === 0 ? 0 : 1)) : holds;
		const [first, second] = [then, otherwise].map((branch, i) => {
			if (!isLazy(branch.column)) return branch;
			const mask = i === 0 ? choice : choice.map((value) => value ^ 1);
			let count = 0;
			for (let row = 0; row < rows; row++) count += mask[row]!;
			return computedWhere(branch, mask, count);
		}) as [Argument, Argument];
		// The same constant in both branches leaves nothing to pick, but Proton makes tuples new.
		if (first.column === second.column && first.column.isConst && !(first.type instanceof TupleType)) return first.column;
		return pick(holds, choice, first, second, resultType, context);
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
