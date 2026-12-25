import type { Column } from "../columns/index.ts";
import type { Header } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import type { QueryContext } from "../interpreter/context.ts";
import type { Chunk } from "../processors/chunk.ts";
import { parseType } from "../types/index.ts";
import type { CodeRunner } from "../udf/code.ts";
import type { CodeFunction } from "../udf/definition.ts";

/** A type that takes anything that a function returns. */
const anything = parseType("nothing");

/** Calls a function of a user for what it does with whole blocks of rows. Nobody looks at what it returns. */
export class FunctionCaller {
	readonly name: string;
	/** The arguments of the function. */
	readonly header: Header;
	readonly #runner: CodeRunner;

	/** The function ends with the query of the context. */
	constructor(name: string, context: QueryContext) {
		const { userFunctions } = context.engine;
		const definition = userFunctions.get(name);
		if (!definition) throw new DbError("RESOURCE_NOT_FOUND", `UDF ${name} was not found`);
		if (!("isAggregate" in definition)) throw new DbError("UDF_INTERNAL_ERROR", `UDF '${name}' is not a Python function`);
		this.name = name;
		this.header = definition.arguments.map((argument) => ({ name: argument.name, type: parseType(argument.type) }));
		this.#runner = userFunctions.code.run(definition satisfies CodeFunction, anything, context);
	}

	/** Takes rows with some of the arguments. The others get default values. */
	async call(given: Header, { columns, rows }: Chunk): Promise<void> {
		const args = this.header.map(({ name, type }) => {
			const i = given.findIndex((one) => one.name === name);
			const column: Column = i < 0 ? type.columnOf(new Array(rows).fill(type.defaultValue())) : columns[i]!;
			return this.#runner.toWire(column.full(), type);
		});
		const answer = this.#runner.send({ do: "call", args });
		await answer.arrival;
		this.#runner.read(answer);
	}
}
