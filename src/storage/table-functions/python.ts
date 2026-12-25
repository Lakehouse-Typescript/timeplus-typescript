import type { Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { stringArgument } from "../../interpreter/evaluate.ts";
import { findTable, getTable, resolveTableId, tableOfCall } from "../../interpreter/find-table.ts";
import { describeQuery } from "../../interpreter/query.ts";
import type { Expression, FunctionCall, SelectUnion } from "../../parser/ast.ts";
import { formatNode } from "../../parser/index.ts";
import type { PlanStep } from "../../processors/plan.ts";
import { parseType } from "../../types/index.ts";
import type { CodeFunction } from "../../udf/definition.ts";
import type { TableCode } from "../../udf/python/table-program.ts";
import { ColumnsDescription } from "../columns.ts";
import { PythonPipe } from "../external/python/pipe.ts";
import { PythonSink, PythonStream, readFromFunction } from "../external/python/stream.ts";
import { columnsFromText } from "../make-columns.ts";
import { ProxyTable } from "../proxy-table.ts";
import { metadataOf } from "../rows-table.ts";
import { nameOf, type ReadRequest, type Sink, Table, type TableId } from "../table.ts";
import { registerTableFunctions } from "./registry.ts";
import { functionId } from "./simple.ts";

/** `python`, `python_table` and `call`: functions in Python that give tables, make them out of others, or take rows. */

/** The function that the only argument names. */
async function functionOf({ name, args }: FunctionCall, context: QueryContext): Promise<CodeFunction> {
	if (args.length !== 1) {
		throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `Function '${name}' requires 1 argument but got ${args.length}`);
	}
	const wanted = await stringArgument(args[0]!, "function_name", context);
	const found = context.engine.userFunctions.get(wanted);
	if (!found) throw new DbError("UNKNOWN_FUNCTION", `Failed to load UDF ${wanted}, error=UDF is not found`);
	if (found.language !== "python") throw new DbError("UDF_INTERNAL_ERROR", `UDF '${wanted}' is not a Python function`);
	return found;
}

/** These functions do not know of anything that is called before or after them. */
const codeOf = ({ name, source }: CodeFunction): TableCode => ({ name, source, mode: "auto", last: [] });

/** What `TABLE(name type, …)` has between its brackets. */
function structureOf(returnType: string): string {
	const text = returnType.trim();
	if (!/^table/i.test(text)) {
		const message = `Python table function requires RETURN TABLE(...), but UDF return type is ${returnType}`;
		throw new DbError("UNSUPPORTED", message);
	}
	const [start, end] = [text.indexOf("("), text.lastIndexOf(")")];
	if (start < 0 || end <= start + 1) throw new DbError("BAD_ARGUMENTS", `Invalid TABLE return type format: ${returnType}`);
	return text.slice(start + 1, end).trim();
}

/** The rows that a function returns. */
class PythonResult extends Table {
	readonly engine = "PythonTable";
	readonly #code: TableCode;

	constructor(id: TableId, columns: ColumnsDescription, code: TableCode) {
		super(id, metadataOf(columns));
		this.#code = code;
	}

	override read(request: ReadRequest): Promise<PlanStep> {
		return readFromFunction(this.engine, this.#code, [...this.metadata.columns], request);
	}
}

/** Gives what is written to it to a function. */
class PythonTarget extends Table {
	readonly engine = "PythonUDF";
	readonly #code: TableCode;

	constructor(id: TableId, args: Header, code: TableCode) {
		super(id, metadataOf(ColumnsDescription.of(args)));
		this.#code = code;
	}

	override get features() {
		return { subcolumns: true, insertBlocks: "as they come" as const };
	}

	override write(context: QueryContext): Sink {
		return new PythonSink(this.metadata.columns.physical, this.#code, "", context);
	}
}

/** The stream that the first argument of `python_table` names. */
async function streamOf(argument: Expression, context: QueryContext): Promise<PythonStream> {
	const id =
		argument.kind === "identifier"
			? resolveTableId(argument, context)
			: { database: context.currentDatabase, name: await stringArgument(argument, "external_table_name", context) };
	const table = findTable(id, context);
	if (!table) throw new DbError("UNKNOWN_TABLE", `Python external stream '${nameOf(id)}' not found`);
	if (!(table instanceof PythonStream)) {
		throw new DbError("BAD_ARGUMENTS", `Table '${nameOf(id)}' is not a Python external stream`);
	}
	return table;
}

/** What the second argument stands for, with the names of its columns. */
async function sourceOf(
	argument: Expression,
	name: string,
	context: QueryContext,
): Promise<{ source: Table | SelectUnion; columns: { has(name: string): boolean } }> {
	if (argument.kind === "subquery") {
		const { query } = argument;
		const { header } = await describeQuery(query, formatNode(query), context, { isSubquery: true });
		return { source: query, columns: new Set(header.map((column) => column.name)) };
	}
	if (argument.kind !== "function" && argument.kind !== "identifier") {
		const message = `Second argument of table function '${name}' must be a table name, table function, or subquery`;
		throw new DbError("BAD_ARGUMENTS", message);
	}
	const source = argument.kind === "function" ? await tableOfCall(argument, context) : getTable(resolveTableId(argument, context), context);
	return { source, columns: source.metadata.columns };
}

const pipeName = "python_table";

async function makePipe({ args }: FunctionCall, context: QueryContext): Promise<Table> {
	const name = pipeName;
	if (args.length < 3) {
		const message = `Table function '${name}' requires at least 3 arguments: external_stream_name, source, and column names. `;
		const usage = `Usage: ${name}(py_external_stream, source_table_or_subquery, col1, col2, ...)`;
		throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", message + usage);
	}
	const { code, metadata } = await streamOf(args[0]!, context);
	const inputs = args.slice(2).map((arg, i) => {
		if (arg.kind === "identifier") return arg.parts.join(".");
		throw new DbError("BAD_ARGUMENTS", `Argument ${i + 3} of table function '${name}' must be a column name identifier`);
	});
	const { source, columns } = await sourceOf(args[1]!, name, context);
	const missing = inputs.find((input) => !columns.has(input));
	if (missing !== undefined) {
		throw new DbError("BAD_ARGUMENTS", `Column '${missing}' not found in source for table function '${name}'`);
	}
	return new PythonPipe({ database: "_table_function", name }, { code, columns: metadata.columns, source, inputs });
}

registerTableFunctions(
	{
		name: "python",
		aliases: ["python_query"],
		allowReadonly: true,
		async execute(call, context) {
			const definition = await functionOf({ ...call, name: "python" }, context);
			if (definition.isAggregate) {
				throw new DbError("UNSUPPORTED", `python table function does not support aggregation UDF ${definition.name}`);
			}
			if (definition.arguments.length > 0) throw new DbError("UNSUPPORTED", "python table function only supports UDFs without arguments");
			const columns = await columnsFromText(structureOf(definition.returnType), context);
			const id = functionId(call);
			const source = new PythonResult(id, columns, codeOf(definition));
			const semantic = await source.facts(context);
			return new ProxyTable(id, { func: "python", source, columns, semantic, streaming: false });
		},
	},
	{
		name: pipeName,
		aliases: ["python_pipe"],
		description: "Call a Python external stream as a table function with input data",
		execute: makePipe,
	},
	{
		name: "call",
		async execute(call, context) {
			const definition = await functionOf(call, context);
			const args = definition.arguments.map(({ name, type }) => ({ name, type: parseType(type) }));
			return new PythonTarget(functionId(call), args, codeOf(definition));
		},
	},
);
