import type { Header } from "../../../common/block.ts";
import { DbError } from "../../../common/errors.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import { runTableFunction } from "../../../interpreter/find-table.ts";
import type { Expression } from "../../../parser/ast.ts";
import type { Chunk } from "../../../processors/chunk.ts";
import type { PlanStep } from "../../../processors/plan.ts";
import type { TableCode, TableProgram, TableUse } from "../../../udf/python/table-program.ts";
import { readFromStorage } from "../../rows-table.ts";
import { nameWithUuid, type ReadRequest, type Sink, type Table } from "../../table.ts";
import { ExternalStream, type ExternalStreamArguments, registerExternalStreamType } from "../stream.ts";
import { PythonSource } from "./source.ts";

/** Reads what a function in Python gives, and writes by calling one. The code is in the definition of the stream. */

const modes = ["auto", "streaming", "batch"] as const;

/** Starts the code, which can log in to the server that it runs in. */
export function openProgram(code: TableCode, use: TableUse, context: QueryContext): TableProgram {
	const { access, userFunctions } = context.engine;
	return userFunctions.code.openTable(code, { ...use, user: access?.localUser }, context);
}

/** The step for a function that gives rows. The function is called at once, which tells whether it gives them step by step. */
export async function readFromFunction(engine: string, code: TableCode, columns: Header, request: ReadRequest): Promise<PlanStep> {
	const isEndless = request.streaming !== undefined;
	const program = openProgram(code, { columns, wanted: request.columns, isEndless }, request.context);
	const { header } = program;
	const chunk = await program.start().catch((error) => {
		program.close();
		throw error;
	});
	if (chunk) {
		program.close();
		return readFromStorage(engine, header, chunk.rows > 0 ? [chunk] : [], { streaming: isEndless });
	}
	const options = { processor: "PythonStreamingSource", streaming: isEndless };
	return readFromStorage(engine, header, () => new PythonSource(program, isEndless), options);
}

/** Gives rows to a function. `flush` is the name of one that is called when all that came so far has to be written down. */
export class PythonSink implements Sink {
	readonly header: Header;
	readonly #program: TableProgram;
	readonly #flush: string;

	constructor(columns: Header, code: TableCode, flush: string, context: QueryContext) {
		this.header = columns.map(({ name, type }) => ({ name, type }));
		this.#program = openProgram(code, { columns: [], wanted: [] }, context);
		this.#flush = flush;
	}

	async write({ columns, rows }: Chunk): Promise<void> {
		if (rows > 0) await this.#program.take(this.header, columns);
	}

	async flush(): Promise<void> {
		if (this.#flush !== "") await this.#program.flush(this.#flush);
	}

	async finish(): Promise<void> {
		await this.#program.end();
		this.#program.close();
	}

	abort(error: unknown): void {
		this.#program.close(error);
	}
}

export class PythonStream extends ExternalStream {
	readonly kind = "PythonTable";
	readonly code: TableCode;

	constructor(given: ExternalStreamArguments) {
		super(given);
		const { settings, query, id } = given;
		const source = query.script;
		if (!source) {
			const message = "Python external stream requires python body defined in CREATE EXTERNAL STREAM ... AS $$...$$";
			throw new DbError("BAD_ARGUMENTS", message);
		}
		const wanted = settings.string("mode").trim().toLowerCase() || "auto";
		const mode = modes.find((one) => one === wanted);
		if (!mode) throw new DbError("BAD_ARGUMENTS", `Invalid mode '${wanted}', expected 'auto', 'streaming', or 'batch'`);
		const init = settings.string("init_function_name");
		const parameters = settings.string("init_function_parameters");
		if (parameters && !init) {
			const message = "Setting 'init_function_parameters' requires 'init_function_name' to be configured";
			throw new DbError("INVALID_SETTING_VALUE", message);
		}
		this.code = {
			source,
			name: settings.string("read_function_name") || id.name,
			mode,
			init: init ? { name: init, parameters } : undefined,
			last: this.#names("deinit_function_name"),
		};
	}

	/** Names of functions that the settings have. */
	#names(...settings: readonly string[]): string[] {
		return settings.map((name) => this.settings.string(name)).filter((name) => name !== "");
	}

	/** `stream(source, column, …)` is short for `python_table(stream, source, column, …)`. */
	override async called(args: readonly Expression[], context: QueryContext): Promise<Table> {
		if (args.length === 0) return this;
		const own: Expression = { kind: "identifier", parts: [this.id.database, this.id.name] };
		try {
			return await runTableFunction({ kind: "function", name: "python_table", args: [own, ...args] }, context);
		} catch (error) {
			if (error instanceof DbError) error.addMessage(` while resolving Python external stream '${nameWithUuid(this.id)}'`);
			throw error;
		}
	}

	override read(request: ReadRequest): Promise<PlanStep> {
		return readFromFunction(this.kind, this.code, [...this.metadata.columns], request);
	}

	override write(context: QueryContext): Sink {
		const code = {
			...this.code,
			name: this.settings.string("write_function_name") || this.code.name,
			last: this.#names("flush_function_name", "deinit_function_name"),
		};
		return new PythonSink(this.metadata.columns.physical, code, this.settings.string("flush_function_name"), context);
	}
}

registerExternalStreamType("python", { create: (given) => new PythonStream(given) });
