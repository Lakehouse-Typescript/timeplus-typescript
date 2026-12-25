import type { Column } from "../../columns/index.ts";
import { Block, type Header } from "../../common/block.ts";
import { decodeUtf8, stringToBytes } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { readBlocks, readerName } from "../../formats/read-blocks.ts";
import { createOutput, findFormat } from "../../formats/registry.ts";
import { RowStream } from "../../formats/row-stream.ts";
import { formatSettingsFrom } from "../../serialization/index.ts";
import { cannotStart, nextOutput, outputOf, Pool, requireScript, type ScriptProcess, withinPipeTime } from "../../storage/scripts.ts";
import { timeText } from "./queries.ts";
import { registerSource } from "./registry.ts";
import {
	type Blocks,
	DictionarySource,
	keyedHeader,
	type Loading,
	refuseExpressions,
	type SourceArguments,
	sourceContext,
	whileExecuting,
} from "./source.ts";

/** The size of a pool that has no limit. */
const mostPools = 100;

/** Puts the keys that were asked for in front of rows that come without them, in the same order. */
async function* withKeys(blocks: Blocks, keys: Block): Blocks {
	let start = 0;
	for await (const { columns, rows } of blocks) {
		const end = start + rows;
		if (end > keys.rows) {
			const message = "Number of rows in block to add after cut must equal to number of rows in block from inner stream";
			throw new DbError("SIZES_OF_COLUMNS_DOESNT_MATCH", message);
		}
		yield new Block([...keys.columns.map((one) => ({ ...one, column: one.column.slice(start, end) })), ...columns], rows);
		start = end;
	}
}

/** A program that writes the rows. If there are keys to look up it gets them on its standard input. */
class ProgramSource extends DictionarySource {
	readonly description: string;
	/** Processes stay, and give a row for each key. */
	readonly #isPool: boolean;
	readonly #args: SourceArguments;
	readonly #command: string;
	/** Without them the command is for a shell. */
	readonly #arguments: readonly string[] | undefined;
	readonly #format: string;
	/** The program writes only the attributes. */
	readonly #hidesKeys: boolean;
	readonly #writesCount: boolean;
	readonly #updateField: string;
	readonly #updateLag: number;
	readonly #times: { readonly stop: number; readonly read: number; readonly write: number; readonly wait: number };
	/** Shared by all versions of the dictionary. */
	readonly #pool: Pool<ScriptProcess>;
	#updateTime = 0;

	constructor(args: SourceArguments, isPool: boolean, pool?: Pool<ScriptProcess>) {
		super();
		const { config, structure, engine } = args;
		const name = isPool ? "executable_pool" : "executable";
		refuseExpressions(structure, name);
		if (!config.isTrusted) {
			// Whoever can make a dictionary must not be able to run just any program.
			const message = `Dictionaries with ${name.replace("_", " ")} dictionary source are not allowed to be created from DDL query`;
			throw new DbError("DICTIONARY_ACCESS_DENIED", message);
		}
		const options = config.sourceOptions;
		this.#args = args;
		this.#isPool = isPool;
		const longest = Number(config.sourceSettings.get("max_execution_time") ?? engine.settings.number("max_execution_time"));
		const wait = isPool ? options.number("max_command_execution_time", 10) : 10;
		const [command, ...rest] = options.flag("execute_direct", false) ? options.text("command").split(" ") : [options.text("command")];
		this.#command = command!;
		if (options.flag("execute_direct", false)) this.#arguments = rest;
		this.#updateField = isPool ? "" : options.text("update_field", "");
		this.#updateLag = isPool ? 0 : options.number("update_lag", 1);
		this.#hidesKeys = options.flag("implicit_key", false);
		this.#format = options.text("format");
		this.#times = {
			stop: options.number("command_termination_timeout", 10),
			read: options.number("command_read_timeout", 10_000),
			write: options.number("command_write_timeout", 10_000),
			wait: longest > 0 ? Math.min(wait, longest) : wait,
		};
		const size = isPool ? options.number("pool_size", 16) : mostPools;
		this.#writesCount = options.flag("send_chunk_header", false);
		this.#pool = pool ?? new Pool(() => this.#start(), size || mostPools);
		this.description = isPool ? `ExecutablePool size: ${size} command: ${this.#command}` : `Executable: ${this.#command}`;
	}

	override clone(): ProgramSource {
		const copy = new ProgramSource(this.#args, this.#isPool, this.#pool);
		copy.#updateTime = this.#updateTime;
		return copy;
	}

	#start(more: readonly string[] = []): ScriptProcess {
		const { scripts } = this.#args.engine;
		const command = this.#command;
		const args = this.#arguments;
		if (args) {
			const found = requireScript(scripts, command);
			return found.start(decodeUtf8(command), [...args, ...more].map(decodeUtf8), 1);
		}
		if (scripts?.shell) return scripts.shell(decodeUtf8([command, ...more].join(" ")));
		throw cannotStart(command, new Error("there is no shell"));
	}

	/** Sends the keys, if there are any, and reads the rows. */
	async *#run(process: ScriptProcess, header: Header, keys?: Block): Blocks {
		const settings = formatSettingsFrom(sourceContext(this.#args).settings);
		let failure: unknown;
		const sent = (keys ? this.#send(process, keys) : Promise.resolve()).catch((error) => {
			failure = error;
		});
		const { read } = this.#times;
		const blocks =
			this.#isPool && keys
				? whileExecuting(
						readerName(this.#format, false),
						new RowStream(this.#format, header, settings, nextOutput(process, read)).take(keys.rows),
					)
				: readBlocks(
						this.#format,
						header,
						whileExecuting(readerName(this.#format, settings.parallelParsing), outputOf(process, read)),
						settings,
					);
		for await (const { block } of blocks) {
			if (failure) break;
			yield block;
		}
		await sent;
		if (failure) throw failure;
	}

	async #send(process: ScriptProcess, keys: Block): Promise<void> {
		const [input] = process.inputs;
		const output = createOutput(this.#format, keys.columns, formatSettingsFrom(sourceContext(this.#args).settings));
		const write = (bytes: Uint8Array): Promise<void> => withinPipeTime(input!.write(bytes), this.#times.write, "write");
		if (this.#writesCount) await write(stringToBytes(`${keys.rows}\n`));
		output.write(keys);
		output.finish();
		await write(output.take());
		// A program that reads up to the end would wait for ever otherwise.
		if (!this.#isPool) input!.close();
	}

	async *#readAll(more?: readonly string[]): Blocks {
		const process = this.#start(more);
		try {
			yield* whileExecuting("ShellCommandSource", this.#run(process, this.#args.structure.sourceHeader));
		} finally {
			process.stop(this.#times.stop);
		}
	}

	#refuseAll(method: string): void {
		if (!this.#isPool && !this.#hidesKeys) return;
		const what = this.#isPool ? "ExecutablePoolDictionarySource" : "ExecutableDictionarySource with implicit_key";
		throw new DbError("UNSUPPORTED_METHOD", `${what} does not support ${method} method`);
	}

	loadAll(): Loading {
		this.#refuseAll("loadAll");
		return this.#readAll();
	}

	override loadUpdated(): Loading {
		this.#refuseAll("loadUpdatedAll");
		const since = this.#updateTime;
		this.#updateTime = Date.now();
		if (since === 0) return this.#readAll();
		return this.#readAll([this.#updateField, timeText(since - this.#updateLag * 1000, this.#args.engine.timeZone)]);
	}

	override loadKeys(columns: readonly Column[]): Loading {
		const { structure } = this.#args;
		findFormat(this.#format);
		const keys = new Block(structure.keyHeader.map((one, i) => ({ ...one, column: columns[i]! })));
		const whole = keyedHeader(structure);
		if (!this.#hidesKeys) return this.#lookUp(keys, whole);
		return withKeys(this.#lookUp(keys, whole.slice(structure.keyHeader.length)), keys);
	}

	async *#lookUp(keys: Block, header: Header): Blocks {
		const process = await this.#pool.borrow(this.#times.wait * 1000);
		if (!process) {
			const message = `Could not get process from pool, max command execution timeout exceeded ${this.#times.wait} seconds`;
			throw new DbError("TIMEOUT_EXCEEDED", message);
		}
		let isUsable = false;
		try {
			yield* whileExecuting("ShellCommandSource", this.#run(process, header, keys));
			isUsable = this.#isPool;
		} finally {
			if (!isUsable) process.stop(this.#times.stop);
			this.#pool.giveBack(isUsable ? process : undefined);
		}
	}

	override get canLoadKeys(): boolean {
		return true;
	}

	override get hasUpdateField(): boolean {
		return this.#updateField !== "";
	}

	override close(): void {
		for (const process of this.#pool.clear()) process.stop(this.#times.stop);
	}
}

registerSource("executable", (args) => new ProgramSource(args, false));
registerSource("executable_pool", (args) => new ProgramSource(args, true));
