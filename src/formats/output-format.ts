import type { Column } from "../columns/index.ts";
import { Block, type Header } from "../common/block.ts";
import { ByteWriter } from "../common/bytes.ts";
import type { DbError } from "../common/errors.ts";
import { type FormatSettings, getSerialization, type Serialization } from "../serialization/index.ts";
import type { DataType } from "../types/index.ts";
import { fixUtf8, holdsOnlyUtf8 } from "./utf8.ts";

/** How far a query has come; all are numbers of rows and bytes. */
export interface Progress {
	readRows: number;
	readBytes: number;
	writtenRows: number;
	writtenBytes: number;
	totalRowsToRead: number;
}

/** Turns the blocks of a result into bytes. */
export abstract class OutputFormat {
	/** For the header of answers over HTTP. */
	readonly contentType: string = "text/plain; charset=UTF-8";
	/** What errors that end a query call the step that writes; empty if they say nothing of it. */
	readonly processor: string = "";
	/** What was written so far. The caller may take the bytes and clear it after every call. */
	readonly output: ByteWriter = new ByteWriter(4096);
	readonly header: Header;
	readonly settings: FormatSettings;
	protected readonly progress: Progress = { readRows: 0, readBytes: 0, writtenRows: 0, writtenBytes: 0, totalRowsToRead: 0 };
	/** How many rows there would have been without `LIMIT`, if the query has one. */
	protected rowsBeforeLimit: number | undefined;
	/** Text of the error that ended the query, for formats that show it as a part of the result. */
	protected exception = "";
	/** True if the output has to be valid UTF-8 and the values may not be. */
	protected checksUtf8 = false;
	protected totalsWritten = false;
	#startedAt = performance.now();
	#elapsed: number | undefined;
	#prefixWritten = false;
	#suffixWritten = false;
	#finished = false;

	constructor(header: Header, settings: FormatSettings) {
		this.header = header;
		this.settings = settings;
	}

	protected writePrefix(): void {}
	protected abstract writeBlock(block: Block): void;
	/** Called once behind the last block, before totals and extremes. */
	protected writeSuffix(): void {}
	protected writeTotals(_block: Block): void {}
	/** Gets a block with the least values in the first row and the greatest ones in the second. */
	protected writeExtremes(_block: Block): void {}
	protected writeEnd(): void {}

	#prefix(): void {
		if (this.#prefixWritten) return;
		this.#prefixWritten = true;
		this.writePrefix();
	}

	#suffix(): void {
		if (this.#suffixWritten) return;
		this.#suffixWritten = true;
		this.writeSuffix();
	}

	protected run(write: () => void): void {
		const start = this.output.length;
		this.#prefix();
		write();
		if (this.checksUtf8) fixUtf8(this.output, start);
	}

	/** Writes what stands before the first row, for a query whose rows are still to come. */
	start(): void {
		this.run(() => {});
	}

	write(block: Block): void {
		this.run(() => this.writeBlock(block));
	}

	totals(block: Block): void {
		if (block.rows === 0) return;
		this.run(() => {
			this.#suffix();
			this.writeTotals(block.rows > 1 ? block.slice(0, 1) : block);
			this.totalsWritten = true;
		});
	}

	extremes(block: Block): void {
		this.run(() => {
			this.#suffix();
			this.writeExtremes(block);
		});
	}

	/** Leaves out what stands before the first row, since the output goes behind another one of the same format. */
	skipPrefix(): void {
		this.#prefixWritten = true;
	}

	/** Adds to what the query has read and written so far. */
	addProgress(more: Partial<Progress>): void {
		for (const name of Object.keys(more) as (keyof Progress)[]) this.progress[name] += more[name] ?? 0;
	}

	setRowsBeforeLimit(rows: number): void {
		this.rowsBeforeLimit = rows;
	}

	/** Sets the time that the query took, in seconds. Without it, that is the time since the format was made. */
	setElapsed(seconds: number): void {
		this.#elapsed = seconds;
	}

	protected get elapsed(): number {
		return this.#elapsed ?? Math.round((performance.now() - this.#startedAt) * 1e6) / 1e9;
	}

	/** True if the format can show an error as a part of its output. */
	get showsExceptions(): boolean {
		return false;
	}

	setException(error: DbError | string): void {
		this.exception = typeof error === "string" ? error : error.message;
	}

	/** Called when the bytes are about to be sent, which streaming queries do after each block. */
	flush(): void {}

	/** Writes what comes behind the last row. */
	finish(): void {
		if (this.#finished) return;
		this.#finished = true;
		this.run(() => {
			this.#suffix();
			this.writeEnd();
		});
	}

	/** True for formats that write rows one after the other. */
	get writesRows(): boolean {
		return false;
	}

	/** Forgets what was written and starts a new output with the same columns. */
	reset(): void {
		this.output.clear();
		this.#startedAt = performance.now();
		this.#prefixWritten = false;
		this.#suffixWritten = false;
		this.#finished = false;
	}

	/** Takes the bytes that were written since the last call. */
	take(): Uint8Array {
		const bytes = this.output.copy();
		this.output.clear();
		return bytes;
	}
}

/** Formats that write rows one after the other, each made of the values of its columns. */
export abstract class RowOutputFormat extends OutputFormat {
	readonly types: readonly DataType[];
	readonly serializations: readonly Serialization[];
	/** True as soon as there was a row. */
	protected hasRows = false;
	/** Number of the column that is written now. */
	protected field = 0;
	/** Takes back what was written of a row if it cannot be finished. */
	protected undoesFailedRows = false;

	constructor(header: Header, settings: FormatSettings) {
		super(header, settings);
		this.types = header.map(({ type }) => type);
		this.serializations = this.types.map(getSerialization);
	}

	override get writesRows(): boolean {
		return true;
	}

	override reset(): void {
		super.reset();
		this.hasRows = false;
	}

	/** Writes one row as an output of its own. */
	writeOnly(columns: readonly Column[], row: number): void {
		this.reset();
		this.run(() => this.writeRow(columns, row));
		this.hasRows = true;
		this.finish();
	}

	/** Adds one row to those that were written since the last {@link reset}. */
	writeNext(columns: readonly Column[], row: number): void {
		this.run(() => {
			if (this.hasRows) this.betweenRows();
			this.writeRow(columns, row);
		});
		this.hasRows = true;
	}

	protected abstract writeField(serialization: Serialization, column: Column, row: number): void;
	protected fieldDelimiter(): void {}
	protected rowStart(): void {}
	protected rowEnd(): void {}
	protected betweenRows(): void {}
	protected beforeTotals(): void {}
	protected afterTotals(): void {}
	protected beforeExtremes(): void {}
	protected afterExtremes(): void {}

	protected writeRow(columns: readonly Column[], row: number): void {
		this.rowStart();
		for (this.field = 0; this.field < columns.length; this.field++) {
			if (this.field > 0) this.fieldDelimiter();
			this.writeField(this.serializations[this.field]!, columns[this.field]!, row);
		}
		this.rowEnd();
	}

	protected writeBlock(block: Block): void {
		const columns = fullColumns(block);
		for (let row = 0; row < block.rows; row++) {
			const start = this.output.length;
			try {
				if (this.hasRows) this.betweenRows();
				this.writeRow(columns, row);
			} catch (error) {
				if (this.undoesFailedRows) this.output.length = start;
				throw error;
			}
			this.hasRows = true;
		}
	}

	protected writeTotalsRow(columns: readonly Column[], row: number): void {
		this.writeRow(columns, row);
	}

	protected writeExtreme(_name: "min" | "max", columns: readonly Column[], row: number): void {
		this.writeRow(columns, row);
	}

	protected override writeTotals(block: Block): void {
		this.beforeTotals();
		this.writeTotalsRow(fullColumns(block), 0);
		this.afterTotals();
	}

	protected override writeExtremes(block: Block): void {
		const columns = fullColumns(block);
		this.beforeExtremes();
		this.writeExtreme("min", columns, 0);
		this.betweenRows();
		this.writeExtreme("max", columns, 1);
		this.afterExtremes();
	}
}

/** The columns of a block, with constants written out. */
export function fullColumns(block: Block): Column[] {
	return block.columns.map(({ column }) => column.full());
}

/** True if text of these types may have bytes that are not UTF-8. */
export function mayBreakUtf8(header: Header): boolean {
	return header.some(({ type }) => !holdsOnlyUtf8(type));
}

/** Joins blocks, for formats that need all rows at once. */
export function joinBlocks(blocks: readonly Block[]): Block | undefined {
	const [first] = blocks;
	if (!first || blocks.length === 1) return first;
	const rows = blocks.reduce((sum, block) => sum + block.rows, 0);
	return new Block(
		first.columns.map((column, i) => {
			const builder = column.column.full().builder(rows);
			for (const block of blocks) builder.appendRange(block.columns[i]!.column.full(), 0, block.rows);
			return { ...column, column: builder.finish() };
		}),
		rows,
	);
}
