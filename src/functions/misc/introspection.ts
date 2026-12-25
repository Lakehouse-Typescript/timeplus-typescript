/** Functions that look into the program itself. No C++ code and no Python runs here, so there is little to find. */
import { encodeUtf8 } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { ArrayType, type DataType, types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import type { FunctionContext } from "../function.ts";

/** Most users must not see how the server works inside. `right` is what they would need. */
export function checkIntrospection(context: FunctionContext, right: string): void {
	const { settings, currentUser } = context;
	context.checkRight?.(right);
	if (settings.bool("allow_introspection_functions")) return;
	throw new DbError(
		"FUNCTION_NOT_ALLOWED",
		`${encodeUtf8(currentUser)}: Introspection functions are disabled, because setting 'allow_introspection_functions' is set to 0.`,
	);
}

const addressFunctions: Readonly<Record<string, readonly [right: string, DataType]>> = {
	address_to_symbol: ["addressToSymbol", types.string],
	address_to_line: ["addressToLine", types.string],
	address_to_line_with_inlines: ["addressToLineWithInlines", new ArrayType(types.string)],
};

for (const [name, [right, result]] of Object.entries(addressFunctions)) {
	register({
		name,
		returnType(args, context) {
			checkIntrospection(context, right);
			if (args.length !== 1) {
				throw new DbError(
					"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
					`Number of arguments for function ${name} doesn't match: passed ${args.length}, should be 1`,
				);
			}
			const { type } = args[0]!;
			if (type.id !== "uint64") {
				throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `The only argument for function ${name} must be uint64. Found ${type.name} instead.`);
			}
			return result;
		},
		execute: (_args, type, rows) => type.defaults(rows),
	});
}

register({
	name: "python_status",
	arity: 0,
	returnType: () => types.string,
	execute: (_args, type, rows) => type.constant('{"initialized": false}', rows),
});

/** Only gives a storage engine its parameters. */
register({
	name: "meili_match",
	deterministic: false,
	returnType: () => types.uint8,
	execute: (_args, type, rows) => type.constant(1, rows),
});
