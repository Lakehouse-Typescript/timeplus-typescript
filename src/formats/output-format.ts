import type { Column } from "../columns/index.ts";
import { Block, type Header } from "../common/block.ts";
import { ByteWriter } from "../common/bytes.ts";
import type { DbError } from "../common/errors.ts";
import { type CellSerialization, type CellWriter, type FormatSettings, newCellWriter, type TextMode } from "../serialization/index.ts";
import type { DataType } from "../types/index.ts";
import { type RowFrame, writeQuickly } from "./quick-rows.ts";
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

/** What stands around the values, for formats in which that is the same in every row. */
export interface RowLayout {
	/** How values are written; `binary` is the way of `RowBinary`. */
	readonly mode: TextMode | "binary";
	/** For JSON that puts parts of values on lines of their own. */
	readonly indent?: number;
	/** What stands in front of each value. */
	readonly before: readonly Uint8Array[];
	readonly rowEnd: Uint8Array;
	readonly betweenRows: Uint8Array;
}

/**
 * Writes a row. There are many formats, and a loop that asks each of them for every step is several times slower than this one, for which
 * all are the same.
 */
function writeLayoutRow(
	{ mode, indent, before, rowEnd }: RowLayout,
	writers: readonly CellWriter[],
	columns: readonly Column[],
	row: number,
	output: ByteWriter,
	settings: FormatSettings,
): void {
	for (let i = 0; i < columns.length; i++) {
		output.append(before[i]!);
		if (mode === "binary") writers[i]!.writeBinary(columns[i]!, row, output, settings);
		else if (indent === undefined) writers[i]!.writeText(mode, columns[i]!, row, output, settings);
		else writers[i]!.writeJsonPretty(columns[i]!, row, output, settings, indent);
	}
	output.append(rowEnd);
}

/** Formats that write rows one after the other, each made of the values of its columns. */
export abstract class RowOutputFormat extends OutputFormat {
	readonly types: readonly DataType[];
	readonly serializations: readonly CellWriter[];
	/** Takes the place of {@link writeField} and the methods for what stands around it, for rows of blocks. */
	protected layout: RowLayout | undefined;
	/** Number of the rows that were written, without totals and extremes. */
	protected rowCount = 0;
	/** Number of the column that is written now. */
	protected field = 0;
	/** Takes back what was written of a row if it cannot be finished. */
	protected undoesFailedRows = false;

	constructor(header: Header, settings: FormatSettings) {
		super(header, settings);
		this.types = header.map(({ type }) => type);
		this.serializations = this.types.map(newCellWriter);
	}

	override get writesRows(): boolean {
		return true;
	}

	/** True as soon as there was a row. */
	protected get hasRows(): boolean {
		return this.rowCount > 0;
	}

	override reset(): void {
		super.reset();
		this.rowCount = 0;
	}

	/** Writes one row as an output of its own. */
	writeOnly(columns: readonly Column[], row: number): void {
		this.reset();
		this.run(() => this.writeRow(columns, row));
		this.rowCount++;
		this.finish();
	}

	/** Adds one row to those that were written since the last {@link reset}. */
	writeNext(columns: readonly Column[], row: number): void {
		this.run(() => {
			if (this.hasRows) this.betweenRows();
			this.writeRow(columns, row);
		});
		this.rowCount++;
	}

	protected abstract writeField(serialization: CellSerialization, column: Column, row: number): void;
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
		const { output, settings, layout, serializations } = this;
		let start = 0;
		let row = 0;
		try {
			if (layout && layout.mode !== "binary" && layout.indent === undefined) {
				const frame = layout as RowLayout & RowFrame;
				row = writeQuickly(frame, serializations, columns, block.rows, this.hasRows, output, settings);
			}
			for (; row < block.rows; row++) {
				start = output.length;
				if (!layout) {
					if (row > 0 || this.hasRows) this.betweenRows();
					this.writeRow(columns, row);
				} else {
					if (row > 0 || this.hasRows) output.append(layout.betweenRows);
					writeLayoutRow(layout, serializations, columns, row, output, settings);
				}
			}
		} catch (error) {
			if (this.undoesFailedRows) output.length = start;
			throw error;
		} finally {
			this.rowCount += row;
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
