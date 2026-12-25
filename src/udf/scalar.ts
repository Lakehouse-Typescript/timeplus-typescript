import type { Column } from "../columns/index.ts";
import { DbError } from "../common/errors.ts";
import type { FunctionContext, FunctionDefinition } from "../functions/function.ts";
import { NotReady } from "../functions/not-ready.ts";
import { castColumn } from "../interpreter/cast.ts";
import { type DataType, parseType, removeLowCardinality } from "../types/index.ts";
import type { UserFunctionArgument } from "./definition.ts";

/** The result of a call, sooner or later. */
export interface PendingColumn {
	/** Settles, and never fails, once the result is there. Absent if it is there already. */
	readonly arrival?: Promise<void> | undefined;
	/** The result, or its error. */
	get(): Column;
}

/** The result of some work. */
export function pendingColumn(work: Promise<Column>): PendingColumn {
	let outcome: (() => Column) | undefined;
	const arrival = work.then(
		(column) => {
			outcome = () => column;
		},
		(error) => {
			outcome = () => {
				throw error;
			};
		},
	);
	return {
		get arrival() {
			return outcome ? undefined : arrival;
		},
		get: () => outcome!(),
	};
}

/** Computes a function for the rows of a block. Arguments have the types that the function was made with. */
export type ScalarRunner = (args: readonly Column[], rows: number) => PendingColumn;

export interface ScalarOptions {
	readonly name: string;
	readonly arguments: readonly UserFunctionArgument[];
	readonly returnType: string;
	/** Is asked once for each call in the text of a query, when there is something to compute. */
	runner(argumentTypes: readonly DataType[], resultType: DataType, context: FunctionContext): ScalarRunner;
}

/**
 * What a call in the text of a query has asked for. A function cannot wait for its result: it says that it is not ready, and is called
 * again with the same arguments. Then it has to give what it has asked for the first time.
 */
class CallLog {
	readonly #run: ScalarRunner;
	#asked: PendingColumn[] = [];
	#next = 0;
	#seen = NotReady.count;

	constructor(run: ScalarRunner) {
		this.#run = run;
	}

	compute(name: string, args: readonly Column[], rows: number): Column {
		// Whatever was not ready, all that is computed together starts again.
		if (this.#seen !== NotReady.count) this.#next = 0;
		this.#seen = NotReady.count;
		let result = this.#asked[this.#next];
		if (!result) {
			result = this.#run(args, rows);
			if (!result.arrival) return result.get();
			this.#asked.push(result);
		}
		if (result.arrival) {
			throw new NotReady(`Function ${name}`, result.arrival, () => {
				this.#asked = [];
				this.#next = 0;
			});
		}
		this.#next++;
		return result.get();
	}
}

/** A function of a user that gives a value for each row. */
export function scalarFunction({ name, arguments: parameters, returnType, runner }: ScalarOptions): FunctionDefinition {
	return {
		name,
		arity: parameters.length,
		deterministic: false,
		foldable: false,
		returnType: () => parseType(returnType),
		execute(args, resultType, rows, context) {
			if (rows === 0) return resultType.createColumn();
			const plainType = removeLowCardinality(resultType);
			const types = parameters.map(({ type }) => parseType(type));
			const columns = args.map(({ column, type }, i) => castColumn(column.full(), type, types[i]!, context, "accurate").full());
			const place = context.call ?? context.storage;
			const key = `user function ${name}`;
			let log = place.get(key) as CallLog | undefined;
			if (!log) {
				log = new CallLog(runner(types, plainType, context));
				place.set(key, log);
			}
			const result = log.compute(name, columns, rows);
			if (result.size === rows) return castColumn(result, plainType, resultType, context);
			throw new DbError("INVALID_DATA", `Function '${name}': wrong result, expected ${rows} row(s), actual ${result.size}`);
		},
	};
}
