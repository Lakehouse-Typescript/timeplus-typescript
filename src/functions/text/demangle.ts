/** `demangle`: names of C++ symbols as they are written in C++. */
import { bytesToString, stringToBytes } from "../../common/bstr.ts";
import { demangle } from "../../common/demangle/index.ts";
import { DbError } from "../../common/errors.ts";
import { types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import { TextWriter, textsOf } from "./texts.ts";

register({
	name: "demangle",
	returnType(args, { settings, currentUser }) {
		if (!settings.bool("allow_introspection_functions")) {
			throw new DbError(
				"FUNCTION_NOT_ALLOWED",
				`${currentUser}: Introspection functions are disabled, because setting 'allow_introspection_functions' is set to 0.`,
			);
		}
		if (args.length !== 1) {
			throw new DbError(
				"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
				`Number of arguments for function demangle doesn't match: passed ${args.length}, should be 1`,
			);
		}
		const { type } = args[0]!;
		if (type.id !== "string") {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `The only argument for function demangle must be string. Found ${type.name} instead.`);
		}
		return types.string;
	},
	execute([arg], _resultType, rows) {
		const { chars, offsets } = textsOf(arg!.column);
		const writer = new TextWriter(rows, 2 * (offsets[rows]! - offsets[0]!));
		for (let row = 0; row < rows; row++) {
			const start = offsets[row]!;
			const end = offsets[row + 1]!;
			// Names end with the first zero.
			const zero = chars.subarray(start, end).indexOf(0);
			const name = demangle(bytesToString(chars, start, zero < 0 ? end : start + zero));
			if (name === undefined) writer.add(chars, start, end);
			else writer.add(stringToBytes(name));
			writer.endRow();
		}
		return writer.finish();
	},
});
