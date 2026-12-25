import { decodeUtf8 } from "../common/bstr.ts";
import type { FunctionDefinition } from "../functions/function.ts";
import type { UserCode } from "./code.ts";
import type { CodeProgram } from "./code-host.ts";
import type { CodeFunction, ExecutableFunction, RemoteFunction } from "./definition.ts";
import { fromJavaScript, shapeOf, toJavaScript } from "./javascript/convert.ts";
import { type ScalarRunner, scalarFunction } from "./scalar.ts";

const MOST_MACHINES = 32;

/** What a function of a user is for queries. */
export function userScalar(definition: CodeFunction | RemoteFunction | ExecutableFunction, code: UserCode): FunctionDefinition {
	const { name, language } = definition;
	if (language !== "javascript") throw new Error("later");
	const { isAggregate } = definition;
	const source = decodeUtf8(definition.source);
	return scalarFunction({
		...definition,
		runner(types, resultType, context): ScalarRunner {
			const count = Math.min(context.settings.number("javascript_vms"), MOST_MACHINES) || 1;
			const programs: CodeProgram[] = [];
			const result = shapeOf(resultType);
			let turn = 0;
			return (args) => {
				let program = programs[turn];
				if (!program) {
					program = code.open(language, context);
					program.send({ do: "load", name, source, isAggregate, result });
					programs[turn] = program;
				}
				turn = (turn + 1) % count;
				const answer = program.send({ do: "call", args: args.map((column, i) => toJavaScript(column, types[i]!, context)) });
				return {
					get arrival() {
						return answer.arrival;
					},
					get: () => fromJavaScript(code.dataOf(answer.get(), language, name).data!, resultType),
				};
			};
		},
	});
}
