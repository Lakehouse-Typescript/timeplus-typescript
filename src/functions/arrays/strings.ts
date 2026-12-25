import { type ColumnConst, ColumnNullable, ColumnString } from "../../columns/index.ts";
import { castColumn } from "../../interpreter/cast.ts";
import { type ArrayType, isArray, removeNullable, types } from "../../types/index.ts";
import { checkArguments } from "../arguments.ts";
import { register } from "../core/define.ts";
import type { FunctionDefinition } from "../function.ts";
import { arraysOf } from "./support.ts";

/** Joins the elements of arrays, as text, with a separator between them. */
const arrayStringConcat: FunctionDefinition = {
	name: "array_string_concat",
	constantArguments: [1],
	dynamicResult: types.string,
	returnType(args) {
		checkArguments(
			"array_string_concat",
			args,
			[{ name: "arr", expected: "Array", accepts: isArray }],
			[{ name: "separator", expected: "const String", accepts: ({ id }) => id === "string", mustBeConstant: true }],
		);
		return types.string;
	},
	execute([list, separator], _type, rows, context) {
		const { offsets, data } = arraysOf(list!.column);
		const { nested } = list!.type as ArrayType;
		const nulls = data instanceof ColumnNullable ? data.nulls : undefined;
		const texts = castColumn(data instanceof ColumnNullable ? data.nested : data, removeNullable(nested), types.string, context);
		const { chars, offsets: ends } = texts.full() as ColumnString;
		const between = separator ? ((separator.column as ColumnConst).data as ColumnString) : ColumnString.of([""]);
		const gap = between.chars.subarray(between.offsets[0], between.offsets[1]);

		const result = new Uint8Array(chars.length + gap.length * data.size);
		const resultOffsets = new Uint32Array(rows + 1);
		let at = 0;
		for (let row = 0; row < rows; row++) {
			const start = at;
			let isFirst = true;
			for (let i = offsets[row]!; i < offsets[row + 1]!; i++) {
				if (nulls !== undefined && nulls[i] !== 0) continue;
				if (!isFirst) for (let k = 0; k < gap.length; k++) result[at++] = gap[k]!;
				isFirst = false;
				for (let k = ends[i]!; k < ends[i + 1]!; k++) result[at++] = chars[k]!;
			}
			resultOffsets[row] = start;
		}
		resultOffsets[rows] = at;
		return new ColumnString(resultOffsets, result.subarray(0, at));
	},
};

register(arrayStringConcat);
