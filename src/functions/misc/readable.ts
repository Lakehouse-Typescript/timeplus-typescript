import type { Column } from "../../columns/index.ts";
import { encodeUtf8 } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { formatReadableDecimalSize, formatReadableQuantity, formatReadableSize } from "../../common/readable.ts";
import { type DataType, isDecimal, isNumber, types } from "../../types/index.ts";
import { convertNumbers, fromScaled } from "../core/convert-numbers.ts";
import { dataOf, register } from "../core/define.ts";
import type { Argument, FunctionDefinition } from "../function.ts";
import { isNativeNumber } from "../text/texts.ts";

/** Numbers as texts for people. */

function readable(name: string, format: (value: number) => string, anyCase = true): FunctionDefinition {
	return {
		name,
		arity: 1,
		anyCase,
		dynamicResult: types.string,
		returnType([arg]) {
			if (isNativeNumber(arg!.type)) return types.string;
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Cannot format ${arg!.type.name} because it's not a native numeric type`);
		},
		execute([arg], type, rows) {
			const { column } = arg!;
			const builder = type.builder(rows);
			for (let row = 0; row < rows; row++) builder.append(format(Number(column.get(row))));
			return builder.finish();
		},
	};
}

const block = encodeUtf8("█");
/** Blocks that are one to seven eighths wide. */
const partialBlocks = [..."▏▎▍▌▋▋▊"].map(encodeUtf8);
const fullBar = block.repeat(1000);

function barText(value: number, min: number, max: number, widest: number): string {
	let width = 0;
	if (value > min && !Number.isNaN(max)) width = value >= max ? widest : ((value - min) / (max - min)) * widest;
	if (!Number.isFinite(width)) throw new DbError("BAD_ARGUMENTS", "Value of width must not be NaN and Inf");
	const whole = Math.floor(width);
	const eighths = Math.floor((width - whole) * 8);
	const text = fullBar.slice(0, whole * block.length) + (eighths > 0 ? partialBlocks[eighths - 1] : "");
	return text.slice(0, Math.ceil(width - 0.125) * block.length);
}

/** Reads numbers of any type as doubles. */
function doubles({ column, type }: Argument): (row: number) => number {
	const data = dataOf(column);
	const plain: Column = isDecimal(type) ? fromScaled(data, type, "f64", data.size) : convertNumbers(data, "f64", data.size);
	return column.isConst ? () => plain.get(0) as number : (row) => plain.get(row) as number;
}

const isAnyNumber = (type: DataType) => isNumber(type) || isDecimal(type);

const bar: FunctionDefinition = {
	name: "bar",
	constantArguments: [3],
	dynamicResult: types.string,
	returnType(args) {
		if (args.length < 3 || args.length > 4) {
			throw new DbError(
				"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
				`Function bar requires from 3 or 4 parameters: value, min_value, max_value, [max_width_of_bar = 80]. Passed ${args.length}.`,
			);
		}
		if (args.every((arg) => isAnyNumber(arg.type))) return types.string;
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "All arguments for function bar must be numeric.");
	},
	execute(args, type, rows) {
		const [value, min, max] = args.slice(0, 3).map(doubles) as [(row: number) => number, (row: number) => number, (row: number) => number];
		const widest = args[3] ? doubles(args[3])(0) : 80;
		if (Number.isNaN(widest)) throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Argument 'max_width' must not be NaN");
		if (widest < 1) throw new DbError("ARGUMENT_OUT_OF_BOUND", "Argument 'max_width' must be >= 1");
		if (widest > 1000) throw new DbError("ARGUMENT_OUT_OF_BOUND", "Argument 'max_width' must be <= 1000");
		const builder = type.builder(rows);
		for (let row = 0; row < rows; row++) builder.append(barText(value(row), min(row), max(row), widest));
		return builder.finish();
	},
};

register(
	readable("format_readable_size", formatReadableSize),
	readable("format_readable_decimal_size", formatReadableDecimalSize, false),
	readable("format_readable_quantity", formatReadableQuantity),
	bar,
);
