import { valuesEvaluator } from "../formats/evaluate-values.ts";
import type { InputParams } from "../formats/input-format.ts";
import { castColumn } from "./cast.ts";
import type { QueryContext } from "./context.ts";
import { FileOfErrors } from "./file-of-errors.ts";

/** What a format needs from the engine to read rows, for example those of an `INSERT` or of a file. */
export function inputParams(context: QueryContext): InputParams {
	const path = context.settings.string("input_format_record_errors_file_path");
	return {
		maxRows: context.settings.number("max_insert_block_size"),
		cast: (column, from, to) => castColumn(column, from, to, context),
		evaluate: valuesEvaluator(context),
		...(path !== "" && { openErrorLog: () => new FileOfErrors(path, context) }),
	};
}
