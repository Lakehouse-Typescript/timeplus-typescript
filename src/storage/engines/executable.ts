import { bytesToString, decodeUtf8, encodeUtf8, stringToBytes } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { readBlocks } from "../../formats/read-blocks.ts";
import { findFormat } from "../../formats/registry.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { interpretQuery } from "../../interpreter/query.ts";
import type { Expression, SelectUnion } from "../../parser/ast.ts";
import { formatNode } from "../../parser/index.ts";
import { Chunk } from "../../processors/chunk.ts";
import { GeneratorOperator } from "../../processors/operator.ts";
import type { PlanStep } from "../../processors/plan.ts";
import { runPlan } from "../../processors/run.ts";
import { concatRows } from "../../processors/sort/merge-runs.ts";
import { formatSettingsFrom } from "../../serialization/index.ts";
import type { ColumnsDescription } from "../columns.ts";
import { FormatSink } from "../formatted-rows.ts";
import { pickColumns, readFromStorage } from "../rows-table.ts";
import { cannotStart, Pool, type ScriptInput, type ScriptProcess, withinPipeTime } from "../scripts.ts";
import { EngineSettings } from "../storage-settings.ts";
import { type ReadRequest, Table, type TableId, type TableMetadata } from "../table.ts";
import { normalPath } from "../user-files.ts";
import { textArgument } from "./file.ts";
import { plainMetadata } from "./plain-metadata.ts";
import { type EngineArguments, registerTableEngine } from "./registry.ts";

/** Rows that a program of the user writes. The rows of queries can be sent to it. */

const defaults = {
	send_chunk_header: 0,
	pool_size: 16,
	max_command_execution_time: 10,
	command_termination_timeout: 10,
	command_read_timeout: 10_000,
	command_write_timeout: 10_000,
} as const;

type Settings = EngineSettings<keyof typeof defaults>;

/** The settings of a table function, or of an engine. */
export const scriptSettings = (engine = "", changes?: ConstructorParameters<typeof EngineSettings>[2]): Settings =>
	new EngineSettings<keyof typeof defaults>(defaults, engine, changes);

/** The size of a pool that has no limit. */
const mostPools = 100;

export interface ScriptCall {
	/** The path below the folder of the scripts. */
	readonly name: string;
	readonly args: readonly string[];
	readonly format: string;
	readonly inputs: readonly SelectUnion[];
	readonly settings: Settings;
	/** Processes stay, and say how many rows they give each time. */
	readonly isPool: boolean;
	/** Seconds to wait for a process. */
	readonly patience: number;
}

export class ExecutableTable extends Table {
	readonly engine: "Executable" | "ExecutablePool";
	readonly #call: ScriptCall;
	#pool: Pool<ScriptProcess> | undefined;

	constructor(id: TableId, metadata: TableMetadata, call: ScriptCall) {
		super(id, metadata);
		this.#call = call;
		this.engine = call.isPool ? "ExecutablePool" : "Executable";
	}

	override read({ columns, context, maxBlockSize }: ReadRequest): PlanStep {
		const { name, format } = this.#call;
		const { scripts } = context.engine;
		const folder = scripts?.folder ?? "/user_scripts";
		const invalid = (problem: string): DbError =>
			new DbError("UNSUPPORTED_METHOD", `Executable file ${name} ${problem} user scripts folder ${encodeUtf8(folder)}/`);
		if (!`${normalPath(`${folder}/${decodeUtf8(name)}`)}/`.startsWith(`${folder}/`)) throw invalid("must be inside");
		if (!scripts?.exists(decodeUtf8(name))) throw invalid("does not exist inside");
		findFormat(format);
		const header = pickColumns(this, columns);
		return readFromStorage(this.engine, header, (inner) => new ScriptSource(header, () => this.#rows(columns, inner, maxBlockSize)), {
			processor: "ShellCommandSource",
		});
	}

	#start(context: QueryContext): ScriptProcess {
		const { name, args, inputs } = this.#call;
		const path = decodeUtf8(name);
		try {
			return context.engine.scripts!.start(path, args.map(decodeUtf8), inputs.length);
		} catch (error) {
			throw cannotStart(path, error as Error);
		}
	}

	async *#rows(names: readonly string[], context: QueryContext, maxBlockSize: number): AsyncGenerator<Chunk, void> {
		const { inputs, settings, isPool, patience } = this.#call;
		this.#pool ??= new Pool(() => this.#start(context), settings.get("pool_size") || mostPools);
		const process = await this.#pool.borrow(patience * 1000);
		if (!process) {
			throw new DbError("TIMEOUT_EXCEEDED", `Could not get process from pool, max command execution timeout exceeded ${patience} seconds`);
		}
		let isUsable = false;
		let failure: unknown;
		const sent = Promise.all(inputs.map((query, i) => this.#send(query, process.inputs[i]!, context))).catch((error) => {
			failure = error;
		});
		try {
			const blocks = isPool ? this.#counted(process, context) : this.#all(process, context, maxBlockSize);
			for await (const chunk of blocks) {
				if (failure) break;
				const { columns } = this.metadata;
				yield new Chunk(
					names.map((name) => chunk.columns[columns.physical.findIndex((column) => column.name === name)]!),
					chunk.rows,
				);
			}
			await sent;
			if (failure) throw failure;
			isUsable = isPool;
		} finally {
			if (!isUsable) process.stop(settings.get("command_termination_timeout"));
			this.#pool.giveBack(isUsable ? process : undefined);
		}
	}

	/** Sends the rows of a query to a process. */
	async #send(query: SelectUnion, input: ScriptInput, context: QueryContext): Promise<void> {
		const { format, settings, isPool } = this.#call;
		const interpreter = await interpretQuery(query, context.child());
		const plan = await interpreter.plan();
		const timeout = settings.get("command_write_timeout");
		const write = (bytes: Uint8Array): Promise<void> => withinPipeTime(input.write(bytes), timeout, "write");
		const formatSettings = formatSettingsFrom(context.settings);
		const out = { write, finish() {}, abort() {} };
		const sink = new FormatSink(interpreter.header, format, formatSettings, out, { compression: "none" });
		const send = async (chunk: Chunk): Promise<void> => {
			if (chunk.rows === 0) return;
			if (settings.get("send_chunk_header")) await write(stringToBytes(`${chunk.rows}\n`));
			await sink.write(
				new Chunk(
					chunk.columns.map((column) => column.full()),
					chunk.rows,
				),
			);
		};
		if (isPool) {
			// It has to know how many rows there are.
			const chunks: Chunk[] = [];
			for await (const { columns, rows } of runPlan(plan, context)) {
				if (rows > 0)
					chunks.push(
						new Chunk(
							columns.map((column) => column.full()),
							rows,
						),
					);
			}
			const rows = chunks.reduce((sum, chunk) => sum + chunk.rows, 0);
			if (rows > 0) await send(new Chunk(concatRows(chunks), rows));
		} else for await (const chunk of runPlan(plan, context)) await send(chunk);
		await sink.finish();
		// Otherwise a program that reads up to the end would wait for ever.
		if (!isPool) input.close();
	}

	#output(process: ScriptProcess): () => Promise<Uint8Array | undefined> {
		const timeout = this.#call.settings.get("command_read_timeout");
		return () => withinPipeTime(process.read(), timeout, "read");
	}

	/** All that a process writes until it ends. */
	async *#all(process: ScriptProcess, context: QueryContext, maxRows: number): AsyncGenerator<Chunk, void> {
		const read = this.#output(process);
		const bytes = async function* (): AsyncGenerator<Uint8Array, void> {
			for (let piece = await read(); piece; piece = await read()) yield piece;
		};
		yield* this.#parsed(bytes(), context, maxRows);
	}

	/** The rows of a process that writes their number first, and then waits for the next query. */
	async *#counted(process: ScriptProcess, context: QueryContext): AsyncGenerator<Chunk, void> {
		const read = this.#output(process);
		let text = "";
		while (!/^\d+\D/.test(text)) {
			const piece = await read();
			if (!piece || /^\D/.test((text += bytesToString(piece)))) {
				throw new DbError("CANNOT_PARSE_NUMBER", `Cannot read the number of rows that a program gives: '${text}'`);
			}
		}
		const [digits] = /^\d+/.exec(text)!;
		const count = Number(digits);
		if (count === 0) return;
		const rest = stringToBytes(text.slice(digits.length + 1));
		const bytes = async function* (): AsyncGenerator<Uint8Array, void> {
			yield rest;
			for (let piece = await read(); piece; piece = await read()) yield piece;
		};
		let rows = 0;
		for await (const chunk of this.#parsed(bytes(), context, count, 1)) {
			yield chunk;
			rows += chunk.rows;
			if (rows >= count) return;
		}
	}

	async *#parsed(
		bytes: AsyncIterable<Uint8Array>,
		context: QueryContext,
		maxRows: number,
		pieceSize?: number,
	): AsyncGenerator<Chunk, void> {
		const header = this.metadata.columns.physical.map(({ name, type }) => ({ name, type }));
		const options = { maxRows, ...(pieceSize && { pieceSize }) };
		for await (const { block } of readBlocks(this.#call.format, header, bytes, formatSettingsFrom(context.settings), options)) {
			yield new Chunk(
				block.columns.map(({ column }) => column),
				block.rows,
			);
		}
	}

	override async shutdown(): Promise<void> {
		for (const process of this.#pool?.clear() ?? []) process.stop(this.#call.settings.get("command_termination_timeout"));
	}
}

class ScriptSource extends GeneratorOperator {
	readonly name = "ShellCommandSource";
	readonly #rows: () => AsyncGenerator<Chunk, void>;

	constructor(header: GeneratorOperator["header"], rows: () => AsyncGenerator<Chunk, void>) {
		super(header);
		this.#rows = rows;
	}

	protected run(): AsyncGenerator<Chunk, void> {
		return this.#rows();
	}
}

/** Reads the name of a program with its arguments, and takes the queries out of the other arguments. */
export function scriptCall(command: string, queries: readonly Expression[], owner: string): Pick<ScriptCall, "name" | "args" | "inputs"> {
	const [name, ...args] = command.split(" ");
	const inputs = queries.map((node) => {
		if (node.kind === "subquery") return node.query;
		throw new DbError("UNSUPPORTED_METHOD", `${owner} argument is invalid input query ${formatNode(node)}`);
	});
	return { name: name!, args, inputs };
}

/** A table for the function `executable`. */
export function scriptTable(id: TableId, columns: ColumnsDescription, call: Pick<ScriptCall, "name" | "args" | "inputs">, format: string) {
	const metadata: TableMetadata = { columns, comment: "", settings: [], version: 0 };
	return new ExecutableTable(id, metadata, { ...call, format, settings: scriptSettings(), isPool: false, patience: 10 });
}

async function create(given: EngineArguments, isPool: boolean): Promise<ExecutableTable> {
	const { args, id, storage, context } = given;
	if (args.length < 2) {
		throw new DbError(
			"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
			"StorageExecutable requires minimum 2 arguments: script_name, format, [input_query...]",
		);
	}
	const command = await textArgument(args, 0, "script_name_with_arguments_value", context);
	const format = await textArgument(args, 1, "format", context);
	const call = scriptCall(command, args.slice(2), "StorageExecutable");
	const settings = scriptSettings(isPool ? "ExecutablePool" : "Executable", storage?.settings);
	const longest = context.engine.settings.number("max_execution_time");
	const isGiven = storage?.settings?.some(({ name }) => name === "max_command_execution_time");
	const most = settings.get("max_command_execution_time");
	const patience = isPool && !isGiven && longest > 0 ? Math.min(most, longest) : most;
	return new ExecutableTable(id, plainMetadata(given), { ...call, format, settings, isPool, patience });
}

for (const name of ["Executable", "ExecutablePool"]) {
	registerTableEngine(name, { features: { settings: true }, create: (given) => create(given, name === "ExecutablePool") });
}
