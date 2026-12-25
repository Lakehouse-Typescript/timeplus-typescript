import type { FunctionDefinition } from "../functions/function.ts";
import type { CodeRunner, UserCode } from "./code.ts";
import type { CodeFunction, ExecutableFunction, RemoteFunction } from "./definition.ts";
import { type ScalarRunner, scalarFunction } from "./scalar.ts";

const MOST_MACHINES = 32;

/** What a function of a user is for queries. */
export function userScalar(definition: CodeFunction | RemoteFunction | ExecutableFunction, code: UserCode): FunctionDefinition {
	const { language } = definition;
	if (language !== "javascript") throw new Error("later");
	return scalarFunction({
		...definition,
		runner(types, resultType, context): ScalarRunner {
			// The blocks go to several copies of the function in turn, each with global variables of its own.
			const count = Math.min(context.settings.number("javascript_vms"), MOST_MACHINES) || 1;
			const runners: CodeRunner[] = [];
			let turn = 0;
			return (args) => {
				runners[turn] ??= code.run(definition, resultType, context);
				const runner = runners[turn]!;
				turn = (turn + 1) % count;
				const answer = runner.send({ do: "call", args: args.map((column, i) => runner.toWire(column, types[i]!)) });
				return {
					get arrival() {
						return answer.arrival;
					},
					get: () => runner.toColumn(runner.read(answer).data!),
				};
			};
		},
	});
}
