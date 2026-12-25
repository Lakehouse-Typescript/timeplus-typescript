import { valuesEvaluator } from "../formats/evaluate-values.ts";
import type { InputParams } from "../formats/input-format.ts";
import { castColumn } from "./cast.ts";
import type { QueryContext } from "./context.ts";

/** What a format needs from the engine to read rows, for example those of an `INSERT` or of a file. */
export function inputParams(context: QueryContext): InputParams {
	return {
		maxRows: context.settings.number("max_insert_block_size"),
		cast: (column, from, to) => castColumn(column, from, to, context),
		evaluate: valuesEvaluator(context),
	};
}
