import type { Column, ColumnBuilder } from "../columns/index.ts";
import { Block, type Header } from "../common/block.ts";
import type { ByteReader } from "../common/bytes.ts";
import { DbError, isTextError, markTextError } from "../common/errors.ts";
import type { Expression } from "../parser/ast.ts";
import {
	type EscapingRule,
	type FormatSettings,
	getSerialization,
	readTextOrDefault,
	type Serialization,
	type TextMode,
} from "../serialization/index.ts";
import { holdsNull } from "../serialization/nullable.ts";
import type { DataType } from "../types/index.ts";
import { modeOfRule } from "./escaping-rules.ts";
import { MissingValues } from "./missing-values.ts";
import type { CastColumn } from "./native.ts";

export type Awaitable<T> = T | Promise<T>;

/** A row that was left out because it could not be read. */
export interface SkippedRow {
	readonly row: number;
	readonly reason: string;
	readonly data: string;
}

/** What the expressions of a column in `VALUES` give. */
export interface EvaluatedCells {
	/** One row per expression. */
	readonly column: Column;
	/** Not 0 where the result is null and the column cannot hold that; the row has the default value then. */
	readonly nulls?: Uint8Array | undefined;
}

/** What an input needs besides its header and the settings. */
export interface InputParams {
	/** The most rows that one block gets; `max_insert_block_size` if it is left out. */
	readonly maxRows?: number;
	/** Changes columns whose type is not that of the header, for formats that have types of their own. */
	readonly cast?: CastColumn;
	/** Computes expressions in `VALUES`, all for one column of the given type. Errors name the `rows` of the cells. */
	readonly evaluate?: (
		cells: readonly Expression[],
		type: DataType,
		settings: FormatSettings,
		rows: readonly number[],
	) => Awaitable<EvaluatedCells>;
	/** What the fields of a row are for if there is no line with names, and the header has only some of them. */
	readonly fieldNames?: readonly string[];
	/** Where the data come from, for messages. */
	readonly source?: string;
	/** The format can be cut into pieces that are read at the same time; errors say less then. */
	readonly isInPieces?: boolean;
	/** Opens what hears of the rows that `input_format_allow_errors_num` lets pass. */
	readonly openErrorLog?: () => ErrorLog;
}

/** Keeps rows that could not be read. */
export interface ErrorLog {
	add(row: SkippedRow): void;
	finish(): void;
}

/** Rows of an input, and which of their cells were not there. */
export interface InputBlock {
	readonly block: Block;
	/** These cells have the default value of their type. The columns of the table may have other defaults. */
	readonly missing: MissingValues;
}

/**
 * Turns bytes into blocks. The bytes can come in pieces, each of which ends behind a row, unless `isPartial` says that it may not.
 * What a block has got from one piece stays until the next pieces have filled it.
 */
export abstract class InputFormat {
	readonly header: Header;
	readonly settings: FormatSettings;
	readonly params: InputParams;
	/** True if a piece may end anywhere, because rows can be told apart only by reading them. */
	readonly isPartial: boolean = false;
	/** The most rows of the next block. */
	maxRows: number;
	protected input!: ByteReader;
	protected isLastPiece = true;
	protected missing = new MissingValues();
	protected readonly errorLog: ErrorLog | undefined;

	constructor(header: Header, settings: FormatSettings, params: InputParams) {
		this.header = header;
		this.settings = settings;
		this.params = params;
		this.maxRows = Math.max(1, params.maxRows ?? settings.maxInsertBlockSize);
		this.errorLog = params.openErrorLog?.();
	}

	/** Gives the next piece, once the last one is used up. */
	feed(input: ByteReader, isLast = true): void {
		this.input = input;
		this.isLastPiece = isLast;
	}

	/** Reads the next block; nothing if the piece is used up. */
	abstract read(): Awaitable<InputBlock | undefined>;

	/** Hands out a block and starts anew. */
	protected finishBlock(columns: readonly Column[], rows: number): InputBlock {
		const { missing, header } = this;
		this.missing = new MissingValues();
		return {
			block: new Block(
				header.map((column, i) => ({ ...column, column: columns[i]! })),
				rows,
			),
			missing,
		};
	}

	/** Forgets all about earlier input, so that new input can follow. */
	reset(): void {
		this.missing = new MissingValues();
		this.isLastPiece = true;
	}

	/** Called when nothing is read any more. */
	close(): void {
		this.errorLog?.finish();
	}
}

const parseErrors: ReadonlySet<string> = new Set([
	"CANNOT_PARSE_INPUT_ASSERTION_FAILED",
	"CANNOT_PARSE_QUOTED_STRING",
	"CANNOT_PARSE_DATE",
	"CANNOT_PARSE_DATETIME",
	"CANNOT_READ_ARRAY_FROM_TEXT",
	"CANNOT_PARSE_NUMBER",
	"CANNOT_PARSE_UUID",
	"CANNOT_READ_ALL_DATA",
	"TOO_LARGE_STRING_SIZE",
	"ARGUMENT_OUT_OF_BOUND",
	"INCORRECT_DATA",
	"CANNOT_PARSE_DOMAIN_VALUE_FROM_STRING",
	"CANNOT_PARSE_IPV4",
	"CANNOT_PARSE_IPV6",
]);

/** True for errors that say something about the data, and not about the query. */
export function isParseError(error: unknown): error is DbError {
	return error instanceof DbError && parseErrors.has(error.codeName);
}

/** Adds the row of `VALUES` to an error in a text. */
export function addRow(error: unknown, row: number): void {
	if (!isParseError(error)) return;
	error.addMessage(` at row ${row}`);
	markTextError(error);
}

/** True for errors that more input could make go away. */
export function isEndOfInput(error: unknown): error is DbError {
	return error instanceof DbError && (error.codeName === "CANNOT_READ_ALL_DATA" || error.codeName === "ATTEMPT_TO_READ_AFTER_EOF");
}

/** Reads the values of one column of the header. */
export class CellReader {
	readonly name: string;
	readonly type: DataType;
	readonly serialization: Serialization;
	readonly builder: ColumnBuilder;
	/** Null gives the default value. */
	readonly nullIsDefault: boolean;

	constructor(name: string, type: DataType, settings: FormatSettings) {
		this.name = name;
		this.type = type;
		this.serialization = getSerialization(type);
		this.builder = type.builder();
		this.nullIsDefault = settings.nullAsDefault && !holdsNull(this.serialization);
	}

	/** Reads a value; gives false if the cell counts as missing. */
	read(mode: TextMode, input: ByteReader, settings: FormatSettings): boolean {
		if (this.nullIsDefault) return readTextOrDefault(this.serialization, mode, input, this.builder, settings);
		this.serialization.readText(mode, input, this.builder, settings);
		return true;
	}

	readByRule(rule: EscapingRule, input: ByteReader, settings: FormatSettings): boolean {
		if (rule === "None" || rule === "XML") {
			throw new DbError("BAD_ARGUMENTS", `Escaping rule ${rule} is not suitable for deserialization`);
		}
		return this.read(modeOfRule(rule), input, settings);
	}
}

/** Inputs that read one row after the other, and can go on behind rows that are wrong. */
export abstract class RowInput extends InputFormat {
	protected readonly cells: readonly CellReader[];
	/** Rows of the block that is being read. */
	protected rows = 0;
	protected totalRows = 0;
	#errors = 0;
	#prefixRead = false;
	#keepsRows = false;

	constructor(header: Header, settings: FormatSettings, params: InputParams) {
		super(header, settings, params);
		this.cells = header.map(({ name, type }) => new CellReader(name, type, settings));
	}

	/** Reads what comes before the first row of all. */
	protected readPrefix(): void {}
	/** Appends one row to every column, or gives false if there are no more. */
	protected abstract readRow(): boolean;
	/** Reads what comes behind the last row of all. */
	protected readSuffix(): void {}
	/** Finds the start of the next row after an error. */
	protected syncAfterError(): void {
		throw new DbError("NOT_IMPLEMENTED", `Method syncAfterError is not implemented for input format ${this.constructor.name}`);
	}
	protected get canSync(): boolean {
		return false;
	}
	/** Says where in the last rows the error is. */
	protected explain(): string {
		return "";
	}
	/** The same for a log: what is wrong in the last row, and its text. */
	protected explainRow(): { reason: string; data: string } {
		return { reason: "", data: "" };
	}

	/** Marks a cell of the row that is being read as missing. */
	protected markMissing(column: number): void {
		if (this.settings.defaultsForOmittedFields) this.missing.add(column, this.rows);
	}

	read(): Awaitable<InputBlock | undefined> {
		if (!this.#prefixRead) {
			if (this.isPartial && !this.isLastPiece) {
				if (!this.#attempt(() => this.#outsideRows(() => this.readPrefix()))) return undefined;
			} else this.#outsideRows(() => this.readPrefix());
			this.#prefixRead = true;
		}
		try {
			while (this.rows < this.maxRows && this.#nextRow());
			if (this.rows < this.maxRows && !this.isLastPiece) return undefined;
			if (this.rows > 0) {
				const { rows } = this;
				this.rows = 0;
				return this.finishBlock(
					this.cells.map(({ builder }) => builder.finish()),
					rows,
				);
			}
		} catch (error) {
			this.dropBlock();
			throw this.#withPlace(error);
		}
		this.#outsideRows(() => this.readSuffix());
		return undefined;
	}

	/** Errors before and behind the rows have no diagnostics. */
	#outsideRows(step: () => void): void {
		try {
			step();
		} catch (error) {
			const { source } = this.params;
			throw markTextError(error, source && this.isInPieces ? `: (in file/uri ${source})\n` : "");
		}
	}

	/** True if pieces of the data would be read at the same time, as Proton does it. */
	protected get isInPieces(): boolean {
		return this.params.isInPieces === true;
	}

	/** Forgets the rows of the block that is being read. */
	protected dropBlock(): void {
		for (const { builder } of this.cells) if (builder.size > 0) builder.finish();
		this.rows = 0;
	}

	/** Does something that needs more input than there may be, and takes back the step if it does. */
	#attempt(step: () => void): boolean {
		const { position } = this.input;
		try {
			step();
			return true;
		} catch (error) {
			if (!isEndOfInput(error)) throw error;
			this.input.position = position;
			return false;
		}
	}

	#nextRow(): boolean {
		const { cells } = this;
		this.totalRows++;
		const start = this.input.position;
		try {
			const goesOn = this.readRow();
			if (cells.length > 0) this.rows = cells[0]!.builder.size;
			else if (goesOn) this.rows++;
			if (!goesOn) this.totalRows--;
			return goesOn;
		} catch (error) {
			if (this.isPartial && !this.isLastPiece && isEndOfInput(error)) {
				this.dropRow();
				this.totalRows--;
				// The caller finds what is left by the position, and brings it again with more behind it.
				this.input.position = start;
				return false;
			}
			this.#skipRow(error);
			return true;
		}
	}

	/** Takes back what was read of a row. */
	protected dropRow(): void {
		for (const { builder } of this.cells) if (builder.size > this.rows) builder.pop(builder.size - this.rows);
		this.missing.truncate(this.rows);
	}

	/** Goes on behind a row that is wrong, or throws if there were too many of them. */
	#skipRow(error: unknown): void {
		const { allowErrors, allowErrorsRatio } = this.settings;
		if (!isParseError(error) || (allowErrors === 0 && allowErrorsRatio === 0)) throw error;
		if (this.errorLog) {
			const { position } = this.input;
			const { reason, data } = this.explainRow();
			this.input.position = position;
			this.errorLog.add({ row: this.totalRows, reason: reason.replace(/^\n+|\n+$/g, ""), data });
		}
		this.#errors++;
		const ratio = this.#errors / this.totalRows;
		if (this.#errors > allowErrors && ratio > allowErrorsRatio) {
			throw error.addMessage(`(Already have ${this.#errors} errors out of ${this.totalRows} rows, which is ${ratio} of all rows)`);
		}
		if (!this.canSync) throw error.addMessage("(Input format doesn't allow to skip errors)");
		this.syncAfterError();
		this.dropRow();
	}

	#withPlace(error: unknown): unknown {
		if (!isParseError(error)) return error;
		let explanation: string;
		try {
			explanation = this.explain();
		} catch (problem) {
			explanation = `Cannot get verbose diagnostic: ${problem instanceof Error ? problem.message : problem}`;
		}
		const { source } = this.params;
		const file = source ? `(in file/uri ${source})` : "";
		const row = `(at row ${this.totalRows})\n`;
		if (isTextError(error)) {
			if (explanation) error.addMessage(explanation);
			error.place = `${file && ": "}${file}: ${row}`;
		} else {
			// Several threads read pieces that do not know the file they are from.
			if (file && !this.isInPieces) error.addMessage(file);
			error.addMessage(row);
			if (explanation) error.addMessage(explanation);
		}
		return error;
	}

	/** Has to be awaited before {@link readMessage}: fetches the schema that the message names, if there is a server for them. */
	prepareMessage(_message: ByteReader): Promise<void> | undefined {
		return undefined;
	}

	/**
	 * Reads the rows of a message, which is an input of its own, and puts them behind those of the messages before. Gives their number,
	 * or throws and drops them. {@link takeRows} gives the rows of all messages.
	 */
	readMessage(message: ByteReader): number {
		const { rows } = this;
		this.#keepsRows = true;
		this.reset();
		this.#keepsRows = false;
		this.feed(message);
		try {
			this.readPrefix();
			while (this.#nextRow());
			this.readSuffix();
		} catch (error) {
			this.rows = rows;
			this.dropRow();
			throw this.#withPlace(error);
		}
		return this.rows - rows;
	}

	takeRows(): InputBlock {
		const { rows } = this;
		this.rows = 0;
		return this.finishBlock(
			this.cells.map(({ builder }) => builder.finish()),
			rows,
		);
	}

	override reset(): void {
		const { missing } = this;
		super.reset();
		if (this.#keepsRows) this.missing = missing;
		else this.dropBlock();
		this.totalRows = 0;
		this.#errors = 0;
		this.#prefixRead = false;
	}
}
