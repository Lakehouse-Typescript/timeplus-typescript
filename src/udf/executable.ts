import { type Column, concatColumns } from "../columns/index.ts";
import { Block } from "../common/block.ts";
import { decodeUtf8 } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";
import type { OutputFormat } from "../formats/output-format.ts";
import { createOutput } from "../formats/registry.ts";
import { RowStream } from "../formats/row-stream.ts";
import type { FunctionContext } from "../functions/function.ts";
import { formatSettingsFrom } from "../serialization/index.ts";
import { Pool, type ScriptProcess, type Scripts, withinPipeTime } from "../storage/scripts.ts";
import type { DataType } from "../types/index.ts";
import type { ExecutableFunction } from "./definition.ts";
import { noRows, resultHeader } from "./remote.ts";
import { pendingColumn, type ScalarRunner } from "./scalar.ts";

/**
 * Functions that a program of the user computes. It stays as long as the query, gets one block of arguments after the other on its
 * standard input, and has to answer each with as many rows.
 */

/** A program that runs, with what it gets and gives. */
interface Program {
	readonly process: ScriptProcess;
	readonly output: OutputFormat;
	readonly rows: RowStream;
}

/** Runs the program for one call of a function. */
export function executableRunner(
	definition: ExecutableFunction,
	scripts: Scripts | undefined,
	types: readonly DataType[],
	resultType: DataType,
	{ settings, onEnd }: FunctionContext,
): ScalarRunner {
	const { command, format, readTimeout, writeTimeout, executionTimeout, terminationTimeout } = definition;
	const formatSettings = formatSettingsFrom(settings);
	const header = definition.arguments.map(({ name }, i) => ({ name, type: types[i]! }));
	const running = new Set<Program>();
	const stop = (program: Program): void => {
		running.delete(program);
		program.process.stop(terminationTimeout);
	};
	onEnd?.(() => {
		for (const program of running) stop(program);
	});

	const start = (): Program => {
		// A program that cannot be started has nothing to say, just as one that has ended.
		const next = () =>
			withinPipeTime(
				process.read().catch(() => undefined),
				readTimeout,
				"read",
			);
		// These throw for formats that there are not.
		const output = createOutput(format, header, formatSettings);
		const rows = new RowStream(format, resultHeader(resultType), formatSettings, next);
		const process = scripts!.start(decodeUtf8(command).slice(scripts!.folder.length + 1), [], 1);
		const program = { process, output, rows };
		running.add(program);
		return program;
	};
	const pool = new Pool(start, definition.poolSize);

	const call = async (block: Block): Promise<Column> => {
		if (!command || !scripts) throw noRows(readTimeout);
		const program = await pool.borrow(executionTimeout * 1000);
		if (!program) {
			const reason = `Could not get process from pool, max command execution timeout exceeded ${executionTimeout} seconds`;
			throw new DbError("TIMEOUT_EXCEEDED", reason);
		}
		let isUsable = false;
		try {
			const { process, output, rows } = program;
			output.write(block);
			// If the program does not take its input there are no results either.
			const written = withinPipeTime(process.inputs[0]!.write(output.take()), writeTimeout, "write").catch(() => {});
			const parts: Column[] = [];
			for await (const { block: read } of rows.take(block.rows)) parts.push(read.columns[0]!.column);
			if (parts.length === 0) throw noRows(readTimeout);
			await written;
			const result = concatColumns(parts);
			isUsable = result.size === block.rows;
			return result;
		} finally {
			if (!isUsable) stop(program);
			pool.giveBack(isUsable ? program : undefined);
		}
	};

	return (args, rows) =>
		pendingColumn(
			call(
				new Block(
					header.map((column, i) => ({ ...column, column: args[i]! })),
					rows,
				),
			),
		);
}
