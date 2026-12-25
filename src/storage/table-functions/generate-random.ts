import { DbError } from "../../common/errors.ts";
import { formatNode } from "../../parser/index.ts";
import { GenerateRandomTable, readRandomArguments } from "../engines/generate-random.ts";
import { columnsFromText } from "../make-columns.ts";
import { metadataOf } from "../rows-table.ts";
import { registerTableFunctions } from "./registry.ts";
import { functionId } from "./simple.ts";

const help = " structure, [random_seed, max_string_length, max_array_length].";

registerTableFunctions({
	name: "generate_random",
	allowReadonly: true,
	async execute(call, context) {
		const { args, name } = call;
		const wrongNumber = (wanted: string): DbError =>
			new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `Function '${name}' requires ${wanted}`);
		if (args.length === 0) throw wrongNumber(`at least one argument:${help}`);
		if (args.length > 4) throw wrongNumber(`at most four arguments: ${help}`);
		for (const arg of args) {
			if (arg.kind === "literal") continue;
			throw new DbError("BAD_ARGUMENTS", `All arguments of function '${name}' must be literals. Got '${formatNode(arg)}' instead`);
		}
		const [structure, ...rest] = args;
		const text = structure!.kind === "literal" ? structure!.value : undefined;
		if (text?.type !== "string") {
			throw new DbError("BAD_ARGUMENTS", `Argument 'structure' must be a literal with type string, got ${text?.type}`);
		}
		// Proton has the wrong name for the last one.
		const options = readRandomArguments(rest, "max_string_length");
		return new GenerateRandomTable(functionId(call), metadataOf(await columnsFromText(text.value, context)), options);
	},
});
