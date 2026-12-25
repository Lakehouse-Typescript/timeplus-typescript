import type { FunctionDefinition } from "../functions/function.ts";
import type { WebAccess } from "../storage/http.ts";
import type { Scripts } from "../storage/scripts.ts";
import type { CodeRunner, UserCode } from "./code.ts";
import type { CodeFunction, ExecutableFunction, RemoteFunction } from "./definition.ts";
import { executableRunner } from "./executable.ts";
import { remoteRunner } from "./remote.ts";
import { type ScalarRunner, scalarFunction } from "./scalar.ts";

const MOST_MACHINES = 32;

/** Where functions are computed. */
export interface FunctionPlaces {
	readonly code: UserCode;
	/** For functions that are on other servers. */
	readonly web?: WebAccess | undefined;
	/** For functions that are programs. */
	readonly scripts?: Scripts | undefined;
}

/** What a function of a user is for queries. */
export function userScalar(
	definition: CodeFunction | RemoteFunction | ExecutableFunction,
	{ code, web, scripts }: FunctionPlaces,
): FunctionDefinition {
	switch (definition.language) {
		case "remote":
			return scalarFunction({ ...definition, runner: (...call) => remoteRunner(definition, web, ...call) });
		case "executable":
			return scalarFunction({ ...definition, runner: (...call) => executableRunner(definition, scripts, ...call) });
		default:
			return codeScalar(definition, code);
	}
}

function codeScalar(definition: CodeFunction, code: UserCode): FunctionDefinition {
	return scalarFunction({
		...definition,
		runner(types, resultType, context): ScalarRunner {
			// The blocks go to several copies of the function in turn, each with global variables of its own.
			const machines = definition.language === "javascript" ? context.settings.number("javascript_vms") : 1;
			const count = Math.min(machines, MOST_MACHINES) || 1;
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
