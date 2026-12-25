import { aggregateProperties } from "../aggregates/index.ts";
import type { NameAndType } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import { type FunctionDefinition, findFunction } from "../functions/function.ts";
import type { Expression, FunctionCall } from "../parser/ast.ts";
import type { DataType } from "../types/index.ts";
import { evaluateSync } from "./constant.ts";
import type { QueryContext } from "./context.ts";
import { buildExpressions } from "./expression.ts";
import { type AggregateTraits, type Constant, type Counters, columnsFor, newCounters, type RewriteContext } from "./rewrite/index.ts";

const countersKey = "rewrite counters";

/** Functions that are no ordinary ones: queries compute them in their own ways. */
const ownFunctions = new Map(
	["array_join", "grouping", "emit_version"].map((name): [string, FunctionDefinition] => {
		const notOrdinary = (): never => {
			throw new DbError("FUNCTION_NOT_ALLOWED", `Function ${name} can't be used here`);
		};
		const deterministic = name === "grouping";
		return [
			name,
			{
				name,
				anyCase: true,
				foldable: false,
				deterministic,
				deterministicInQuery: deterministic,
				returnType: notOrdinary,
				execute: notOrdinary,
			},
		];
	}),
);

/** Lets the rewriting of a query ask for functions, constants and types. */
export class QueryRewriteContext implements RewriteContext {
	readonly #context: QueryContext;
	readonly counters: Counters;

	constructor(context: QueryContext) {
		this.#context = context;
		let counters = context.storage.get(countersKey) as Counters | undefined;
		if (!counters) {
			counters = newCounters();
			context.storage.set(countersKey, counters);
		}
		this.counters = counters;
	}

	get settings() {
		return this.#context.settings;
	}

	get #userFunctions() {
		return this.#context.services.userFunctions;
	}

	findFunction(name: string): FunctionDefinition | undefined {
		return this.#userFunctions?.find(name, this.#context) ?? findFunction(name) ?? ownFunctions.get(name.toLowerCase());
	}

	findAggregateFunction(name: string): AggregateTraits | undefined {
		return aggregateProperties(name) ?? (this.#userFunctions?.isAggregate(name) ? { userDefined: true } : undefined);
	}

	sqlFunction(name: string): FunctionCall | undefined {
		return this.#userFunctions?.sql(name);
	}

	evaluate(expression: Expression): Constant {
		return evaluateSync(expression, this.#context);
	}

	typeOf(expression: Expression, columns: Iterable<NameAndType>): DataType {
		return buildExpressions([expression], columnsFor([expression], [...columns]), this.#context, { project: true }).outputs[0]!.type;
	}
}
