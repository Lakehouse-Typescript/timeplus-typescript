/** `starts_with` and `ends_with`, for texts and for arrays. */
import { type ColumnArray, ColumnNullable, ColumnVector } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { type ArrayType, getLeastSupertype, isArray, isStringOrFixedString, types } from "../../types/index.ts";
import { castColumn } from "../core/cast.ts";
import { dataOf, register } from "../core/define.ts";
import type { Argument, FunctionContext, FunctionDefinition } from "../function.ts";
import { textsOf } from "./texts.ts";

function compareTexts(args: readonly Argument[], rows: number, atEnd: boolean): Uint8Array {
	const [text, part] = args.map(({ column }) => textsOf(column)) as [ReturnType<typeof textsOf>, ReturnType<typeof textsOf>];
	const result = new Uint8Array(rows);
	for (let row = 0; row < rows; row++) {
		const start = text.offsets[row * text.step]!;
		const end = text.offsets[row * text.step + 1]!;
		const partStart = part.offsets[row * part.step]!;
		const length = part.offsets[row * part.step + 1]! - partStart;
		if (length > end - start) continue;
		const from = atEnd ? end - length : start;
		let i = 0;
		while (i < length && text.chars[from + i] === part.chars[partStart + i]) i++;
		result[row] = i === length ? 1 : 0;
	}
	return result;
}

function compareArrays(args: readonly Argument[], rows: number, atEnd: boolean, context: FunctionContext): Uint8Array {
	const common = getLeastSupertype(args.map(({ type }) => type)) as ArrayType;
	const [first, second] = args.map(({ column, type }) => castColumn(column, type, common, context));
	const [a, b] = [dataOf(first!) as ColumnArray, dataOf(second!) as ColumnArray];
	const [aStep, bStep] = args.map(({ column }) => (column.isConst ? 0 : 1)) as [number, number];
	const values = a.data instanceof ColumnNullable ? a.data.nested : a.data;
	const isFloat = values instanceof ColumnVector && values.kind.startsWith("f");
	const isNan = (row: number) => isFloat && !a.data.isNullAt(row) && Number.isNaN(values.get(row));
	const result = new Uint8Array(rows);
	for (let row = 0; row < rows; row++) {
		const start = a.offsets[row * aStep]!;
		const end = a.offsets[row * aStep + 1]!;
		const partStart = b.offsets[row * bStep]!;
		const length = b.offsets[row * bStep + 1]! - partStart;
		if (length > end - start) continue;
		const from = atEnd ? end - length : start;
		let i = 0;
		while (i < length && a.data.compare(from + i, b.data, partStart + i, 1) === 0 && !isNan(from + i)) i++;
		result[row] = i === length ? 1 : 0;
	}
	return result;
}

function endsFunction(name: string, atEnd: boolean): FunctionDefinition {
	return {
		name,
		arity: 2,
		dynamicResult: types.uint8,
		returnType(args) {
			const [a, b] = args.map(({ type }) => type);
			if ((isStringOrFixedString(a!) && isStringOrFixedString(b!)) || (isArray(a!) && isArray(b!))) return types.bool;
			throw new DbError(
				"ILLEGAL_TYPE_OF_ARGUMENT",
				`Illegal types ${a!.name} ${b!.name} of arguments of function ${name}. Both must be string or array`,
			);
		},
		execute(args, _resultType, rows, context) {
			const isText = !isArray(args[0]!.type);
			return new ColumnVector("u8", isText ? compareTexts(args, rows, atEnd) : compareArrays(args, rows, atEnd, context));
		},
	};
}

register(endsFunction("starts_with", false), endsFunction("ends_with", true));
