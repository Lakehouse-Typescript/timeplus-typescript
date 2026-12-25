import { DbError } from "../../common/errors.ts";
import { cloneNode } from "../../parser/index.ts";
import { scriptCall, scriptTable } from "../engines/executable.ts";
import { textArgument } from "../engines/file.ts";
import { columnsFromText } from "../make-columns.ts";
import { registerTableFunctions } from "./registry.ts";
import { functionId } from "./simple.ts";

registerTableFunctions({
	name: "executable",
	async execute(call, context) {
		const args = call.args.map(cloneNode);
		if (args.length < 3) {
			throw new DbError(
				"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
				"Function 'executable' requires minimum 3 arguments: script_name, format, structure, [input_query...]",
			);
		}
		const command = await textArgument(args, 0, "script_name_with_arguments_value", context);
		const format = await textArgument(args, 1, "format", context);
		const structure = await textArgument(args, 2, "structure", context);
		const script = scriptCall(command, args.slice(3), "Function 'executable'");
		return scriptTable(functionId(call), await columnsFromText(structure, context), script, format);
	},
});
