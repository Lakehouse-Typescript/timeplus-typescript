/** Checks of arguments that are described one by one, as `validateFunctionArgumentTypes` of Proton does them. */
import { DbError } from "../common/errors.ts";
import type { DataType } from "../types/index.ts";
import type { ArgumentInfo } from "./function.ts";

export interface ArgumentDescription {
	/** Shown in messages, as the text about what is expected is. */
	readonly name?: string;
	readonly expected?: string;
	readonly accepts?: (type: DataType) => boolean;
	readonly mustBeConstant?: boolean;
}

function describe({ name, expected = "" }: ArgumentDescription): string {
	return name ? `'${name}' : ${expected}` : expected;
}

/** Throws if the number, the type or the constness of an argument is wrong. */
export function checkArguments(
	functionName: string,
	args: readonly ArgumentInfo[],
	needed: readonly ArgumentDescription[],
	optional: readonly ArgumentDescription[] = [],
): void {
	const most = needed.length + optional.length;
	if (args.length < needed.length || args.length > most) {
		const given = args.length > 0 ? ` (${args.map(({ type }) => type.name).join(", ")})` : "";
		const more = optional.length > 0;
		throw new DbError(
			"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
			`Incorrect number of arguments for function ${functionName} provided ${args.length}${given}, ` +
				`expected ${needed.length}${more ? ` to ${most}` : ""} ` +
				`(${needed.map(describe).join(", ")}${more ? `, [${optional.map(describe).join(", ")}]` : ""})`,
		);
	}
	for (const [i, { name, expected, accepts, mustBeConstant }] of [...needed, ...optional].entries()) {
		const arg = args[i];
		if (!arg) return;
		const isRightType = !accepts || accepts(arg.type);
		if (isRightType && (!mustBeConstant || arg.constant)) continue;
		throw new DbError(
			isRightType ? "ILLEGAL_COLUMN" : "ILLEGAL_TYPE_OF_ARGUMENT",
			`Illegal type of argument #${i + 1}${name ? ` '${name}'` : ""} of function ${functionName}` +
				`${expected ? `, expected ${expected}` : ""}, got ${arg.type.name}`,
		);
	}
}
