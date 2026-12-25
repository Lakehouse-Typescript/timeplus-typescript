import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, openSync, writeSync } from "node:fs";
import type { Writable } from "node:stream";
import type { Block } from "../common/block.ts";
import { decodeUtf8, encodeUtf8, stringToBytes } from "../common/bstr.ts";
import { type ByteTransform, chooseCompressionMethod, newCompressor } from "../common/compression/index.ts";
import { DbError } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import { createOutput, formatOfFile, formatSettingsFrom } from "../formats/index.ts";
import type { OutputFormat } from "../formats/output-format.ts";
import type { Statement } from "../parser/index.ts";
import { SystemFailure } from "./errors.ts";
import type { QueryProgress } from "./link.ts";

/** Where the rows of a result go: to the standard output, through a pager, or to a file. */

/** Where a client writes. Tests put other streams here. */
export const outputs: { out: Writable; error: Writable } = { out: process.stdout, error: process.stderr };

/** Set when nobody reads the standard output any more. */
let broken: DbError | undefined;
process.stdout.on("error", (error) => {
	broken = new SystemFailure("CANNOT_WRITE_TO_FILE_DESCRIPTOR", "Cannot write to file (fd = 1)", error);
});
process.stderr.on("error", () => {});

/** Waits while whoever reads the output is slower. */
export function writeTo(stream: Writable, bytes: Uint8Array): Promise<void> | undefined {
	if (broken && stream === outputs.out) throw broken;
	if (bytes.length === 0 || stream.write(bytes)) return undefined;
	return new Promise((done) => {
		const end = (): void => {
			stream.off("drain", end);
			stream.off("close", end);
			done();
		};
		stream.once("drain", end);
		stream.once("close", end);
	});
}

/** Texts are byte strings here as everywhere in the engine. */
export const print = (text: string): void => void outputs.out.write(stringToBytes(text));
export const printError = (text: string): void => void outputs.error.write(stringToBytes(text));

interface Target {
	write(bytes: Uint8Array): Promise<void> | undefined;
	finish(): Promise<void> | undefined;
}

const standardOutput: Target = {
	write: (bytes) => writeTo(outputs.out, bytes),
	finish: () => {
		if (broken) throw broken;
		return undefined;
	},
};

/** Rows go into the standard input of a command. */
class Pager implements Target {
	readonly #process: ChildProcess;

	constructor(command: string) {
		this.#process = spawn("/bin/sh", ["-c", command], { stdio: ["pipe", "inherit", "inherit"] });
		// It may end before it has read everything.
		this.#process.stdin!.on("error", () => {});
	}

	write(bytes: Uint8Array): Promise<void> | undefined {
		const input = this.#process.stdin!;
		return input.writable ? writeTo(input, bytes) : undefined;
	}

	finish(): Promise<void> {
		return new Promise((done) => {
			this.#process.once("close", () => done());
			this.#process.stdin!.end();
		});
	}
}

/** `INTO OUTFILE` makes a new file. */
class OutputFile implements Target {
	readonly #file: number;
	readonly #transform: ByteTransform | undefined;

	constructor(path: string, compression: string | undefined) {
		const method = chooseCompressionMethod(path, compression);
		try {
			this.#file = openSync(decodeUtf8(path), "wx");
		} catch (error) {
			const system = error as NodeJS.ErrnoException;
			throw new SystemFailure(system.code === "ENOENT" ? "FILE_DOESNT_EXIST" : "CANNOT_OPEN_FILE", `Cannot open file ${path}`, system);
		}
		this.#transform = method === "none" ? undefined : newCompressor(method);
	}

	write(bytes: Uint8Array): undefined {
		const all = this.#transform ? this.#transform.push(bytes) : bytes;
		for (let at = 0; at < all.length; ) at += writeSync(this.#file, all, at);
	}

	finish(): undefined {
		if (this.#transform) {
			const rest = this.#transform.finish();
			for (let at = 0; at < rest.length; ) at += writeSync(this.#file, rest, at);
		}
		closeSync(this.#file);
	}
}

export interface ResultOptions {
	readonly settings: Settings;
	readonly format: string;
	/** The format was not asked for. */
	readonly isDefaultFormat: boolean;
	readonly isInteractive: boolean;
	/** The query ended with `\G`. */
	readonly isVertical: boolean;
	readonly pager: string;
}

/** Writes one result. */
export class ResultOutput {
	readonly isFile: boolean;
	readonly #target: Target;
	readonly #output: OutputFormat;
	#isDone = false;

	constructor(header: Block, statement: Statement, options: ResultOptions) {
		const { settings, isDefaultFormat, isInteractive, isVertical, pager } = options;
		const { format, outfile, compression } =
			(statement as { output?: { format?: string; outfile?: string; compression?: string } }).output ?? {};
		let name = options.format;
		this.isFile = outfile !== undefined;
		if (outfile !== undefined) {
			this.#target = new OutputFile(outfile, compression);
			if (isInteractive && isDefaultFormat) name = "TabSeparated";
		} else this.#target = pager === "" ? standardOutput : new Pager(pager);
		if (format !== undefined) {
			if (isVertical) throw new DbError("CLIENT_OUTPUT_FORMAT_SPECIFIED", "Output format already specified");
			name = format;
		} else if (outfile !== undefined) name = formatOfFile(outfile) ?? name;
		if (isVertical) name = "Vertical";
		const own = { ...formatSettingsFrom(settings), terminal: process.stdout.isTTY === true };
		this.#output = createOutput(name, header.header, own);
	}

	#send(): Promise<void> | undefined {
		return this.#target.write(this.#output.take());
	}

	write(block: Block): Promise<void> | undefined {
		this.#output.write(block);
		this.#output.flush();
		return this.#send();
	}

	setTotals(block: Block): void {
		this.#output.totals(block);
	}

	setExtremes(block: Block): void {
		this.#output.extremes(block);
	}

	setRowsBeforeLimit(rows: number): void {
		this.#output.setRowsBeforeLimit(rows);
	}

	addProgress(progress: QueryProgress): void {
		this.#output.addProgress(progress);
	}

	/** Writes what comes behind the rows. Called again it does nothing. */
	async finish(elapsed: number): Promise<void> {
		if (this.#isDone) return;
		this.#isDone = true;
		try {
			this.#output.setElapsed(elapsed);
			this.#output.finish();
			await this.#send();
		} finally {
			await this.#target.finish();
		}
	}
}

/** Text of an error that JavaScript itself throws. */
export const messageOf = (error: unknown): string => encodeUtf8(error instanceof Error ? error.message : String(error));
