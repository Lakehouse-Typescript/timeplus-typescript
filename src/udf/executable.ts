import { type Column, concatColumns } from "../columns/index.ts";
import { Block } from "../common/block.ts";
import { decodeUtf8, stringToBytes } from "../common/bstr.ts";
import { ByteReader } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { type InputBlock, type InputFormat, isEndOfInput } from "../formats/input-format.ts";
import type { OutputFormat } from "../formats/output-format.ts";
import { joinBytes } from "../formats/read-blocks.ts";
import { createInput, createOutput, findFormat } from "../formats/registry.ts";
import type { FunctionContext } from "../functions/function.ts";
import { type FormatSettings, formatSettingsFrom } from "../serialization/index.ts";
import { Pool, type ScriptProcess, type Scripts, withinPipeTime } from "../storage/scripts.ts";
import type { DataType } from "../types/index.ts";
import type { ExecutableFunction } from "./definition.ts";
import { noRows, resultHeader } from "./remote.ts";
import { pendingColumn, type ScalarRunner } from "./scalar.ts";

/**
 * Functions that a program of the user computes. It stays as long as the query, gets one block of arguments after the other on its
 * standard input, and has to answer each with as many rows.
 */

/** Rows of these are over without anything behind them. */
const objects: ReadonlySet<string> = new Set(["JSONEachRow", "JSONLines", "NDJSON", "JSONStringsEachRow", "JSONAsString", "JSONAsObject"]);

/** Reads just as many rows as are wanted from bytes that go on for ever. */
class RowStream {
	readonly #format: InputFormat;
	readonly #findRowsEnd: ReturnType<typeof findFormat>["findRowsEnd"];
	readonly #settings: FormatSettings;
	readonly #next: () => Promise<Uint8Array | undefined>;
	#bytes: Uint8Array = new Uint8Array();
	#isFirst = true;
	#hasEnded = false;

	constructor(format: string, input: InputFormat, settings: FormatSettings, next: () => Promise<Uint8Array | undefined>) {
		this.#format = input;
		const { findRowsEnd } = findFormat(format);
		// An object is whole when the next one can begin.
		this.#findRowsEnd = objects.has(format)
			? (bytes, end, ...more) => findRowsEnd!(joinBytes([bytes, stringToBytes("{")]), end + 1, ...more)
			: findRowsEnd;
		this.#settings = settings;
		this.#next = next;
	}

	/** Gives fewer rows only if there are no more. */
	async take(rows: number): Promise<readonly Column[]> {
		const parts: Column[] = [];
		for (let missing = rows; missing > 0; ) {
			this.#format.maxRows = missing;
			const read = await this.#read();
			if (read && read.block.rows > 0) {
				parts.push(read.block.columns[0]!.column);
				missing -= read.block.rows;
			} else if (this.#hasEnded) break;
			else {
				const more = await this.#next();
				if (more) this.#bytes = joinBytes([this.#bytes, more]);
				else this.#hasEnded = true;
			}
		}
		return parts;
	}

	/** Reads a block, if there are enough bytes for it. */
	async #read(): Promise<InputBlock | undefined> {
		const bytes = this.#bytes;
		const isWhole = this.#hasEnded || !this.#findRowsEnd;
		const end = isWhole ? bytes.length : this.#findRowsEnd!(bytes, bytes.length, this.#settings, this.#isFirst);
		if (end === 0 && !this.#hasEnded) return undefined;
		const input = new ByteReader(bytes, 0, end);
		// These have to be read to know whether all of a block is there.
		const isTry = !this.#findRowsEnd && !this.#format.isPartial;
		this.#format.feed(input, isTry || this.#hasEnded);
		let read: InputBlock | undefined;
		try {
			read = await this.#format.read();
		} catch (error) {
			if (isTry && !this.#hasEnded && isEndOfInput(error)) return undefined;
			throw error;
		}
		this.#bytes = bytes.subarray(input.position);
		if (input.position > 0) this.#isFirst = false;
		return read;
	}
}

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
		// These throw for formats that there are not.
		const output = createOutput(format, header, formatSettings);
		const input = createInput(format, resultHeader(resultType), formatSettings, {});
		const { folder } = scripts!;
		const process = scripts!.start(decodeUtf8(command).slice(folder.length + 1), [], 1);
		// A program that cannot be started has nothing to say, just as one that has ended.
		const next = () =>
			withinPipeTime(
				process.read().catch(() => undefined),
				readTimeout,
				"read",
			);
		const program = { process, output, rows: new RowStream(format, input, formatSettings, next) };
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
			const parts = await rows.take(block.rows);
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
