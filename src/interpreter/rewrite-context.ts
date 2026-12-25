import { aggregateProperties } from "../aggregates/index.ts";
import type { NameAndType } from "../common/block.ts";
import { type FunctionDefinition, findFunction } from "../functions/function.ts";
import type { Expression, FunctionCall } from "../parser/ast.ts";
import type { DataType } from "../types/index.ts";
import { evaluateSync } from "./constant.ts";
import type { QueryContext } from "./context.ts";
import { buildExpressions } from "./expression.ts";
import { type AggregateTraits, type Constant, type Counters, newCounters, type RewriteContext } from "./rewrite/index.ts";

const countersKey = "rewrite counters";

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
		return this.#userFunctions?.find(name, this.#context) ?? findFunction(name);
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
		const list = [...columns];
		return buildExpressions([expression], list, this.#context, { project: true }).outputs[0]!.type;
	}
}
