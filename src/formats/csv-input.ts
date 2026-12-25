import type { Header } from "../common/block.ts";
import type { ByteReader } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import type { FormatSettings } from "../serialization/index.ts";
import { expectByte, readCsvString, skipLine, tryByte } from "../serialization/read-text.ts";
import { FieldInput, FieldReader, type HeaderOptions } from "./field-input.ts";
import type { CellReader, InputParams } from "./input-format.ts";
import { foundInstead } from "./tsv-input.ts";

const tab = 9;
const lineFeed = 10;
const carriageReturn = 13;
const space = 32;

function skipSpacesAndTabs(input: ByteReader): void {
	const { bytes, end } = input;
	let at = input.position;
	while (at < end && (bytes[at] === space || bytes[at] === tab)) at++;
	input.position = at;
}

/** Fields between delimiters, in quotes where they need them. */
export class CsvReader extends FieldReader {
	readonly #delimiter: number;

	constructor(settings: FormatSettings) {
		super(settings);
		this.#delimiter = settings.csv.delimiter;
	}

	/** It looks for more rows already at the end of a row. */
	override sawEndInFirstRow(): boolean {
		return this.input.atEnd;
	}

	#readRow(keepQuotes: boolean): string[] {
		const { input } = this;
		const fields: string[] = [];
		do {
			skipSpacesAndTabs(input);
			fields.push(readCsvString(input, this.settings.csv, keepQuotes).toString());
			skipSpacesAndTabs(input);
		} while (tryByte(input, this.#delimiter));
		this.endRow();
		return fields;
	}

	override skipPrefix(): void {
		for (let i = 0; i < this.settings.csv.skipFirstLines; i++) this.readFields();
	}

	readNames(): string[] {
		return this.#readRow(false);
	}

	readTypes(): string[] {
		return this.#readRow(false);
	}

	override readFields(): string[] {
		return this.#readRow(true);
	}

	readField(cell: CellReader, isLast: boolean): boolean {
		const { input, settings } = this;
		skipSpacesAndTabs(input);
		if (settings.csv.emptyAsDefault) {
			const next = input.peek();
			if (next === this.#delimiter || (isLast && (next < 0 || next === lineFeed || next === carriageReturn))) {
				cell.builder.appendDefault();
				return false;
			}
		}
		return cell.read("csv", input, settings);
	}

	skipField(): void {
		skipSpacesAndTabs(this.input);
		readCsvString(this.input, this.settings.csv);
	}

	override betweenFields(): void {
		skipSpacesAndTabs(this.input);
		expectByte(this.input, this.#delimiter);
	}

	override endRow(): void {
		const { input } = this;
		skipSpacesAndTabs(input);
		if (input.atEnd) return;
		if (tryByte(input, this.#delimiter)) {
			skipSpacesAndTabs(input);
			if (input.atEnd) return;
		}
		if (tryByte(input, lineFeed)) tryByte(input, carriageReturn);
		else if (!tryByte(input, carriageReturn)) throw new DbError("INCORRECT_DATA", "Expected end of line");
		else if (!tryByte(input, lineFeed) && !this.settings.csv.allowCr) {
			throw new DbError(
				"INCORRECT_DATA",
				"Cannot parse CSV format: found \\r (CR) not followed by \\n (LF). Line must end by \\n (LF) or \\r\\n (CR LF) or \\n\\r.",
			);
		}
	}

	override atEnd(): boolean {
		const { input } = this;
		if (!this.settings.csv.skipTrailingEmptyLines) return input.atEnd;
		const start = input.position;
		while (tryByte(input, lineFeed) || tryByte(input, carriageReturn));
		if (input.atEnd) return true;
		input.position = start;
		return false;
	}

	override explainBetweenFields(out: string[]): boolean {
		const { input } = this;
		skipSpacesAndTabs(input);
		if (tryByte(input, this.#delimiter)) return true;
		const name = String.fromCharCode(this.#delimiter);
		const next = input.peek();
		if (next === lineFeed || next === carriageReturn) {
			out.push(
				`ERROR: Line feed found where delimiter (${name}) is expected. It's like your file has less columns than expected.\n`,
				"And if your file has the right number of columns, maybe it has unescaped quotes in values.\n",
			);
		} else out.push(foundInstead(input, `delimiter (${name})`));
		return false;
	}

	override explainRowEnd(out: string[]): boolean {
		const { input } = this;
		skipSpacesAndTabs(input);
		if (tryByte(input, this.#delimiter)) skipSpacesAndTabs(input);
		const next = input.peek();
		if (next < 0) return true;
		if (next !== lineFeed && next !== carriageReturn) {
			out.push(
				foundInstead(input, "line feed"),
				" It's like your file has more columns than expected.\n",
				"And if your file has the right number of columns, maybe it has an unquoted string value with a comma.\n",
			);
			return false;
		}
		this.endRow();
		return true;
	}

	override isGarbage(byte: number): boolean {
		return byte !== lineFeed && byte !== carriageReturn && byte !== this.#delimiter && byte !== space && byte !== tab;
	}
}

export class CsvInput extends FieldInput {
	constructor(header: Header, settings: FormatSettings, params: InputParams, lines: HeaderOptions) {
		const delimiter = String.fromCharCode(settings.csv.delimiter);
		if (" \t\"'.UL".includes(delimiter)) {
			throw new DbError(
				"BAD_ARGUMENTS",
				`CSV format may not work correctly with delimiter '${delimiter}'. Try use CustomSeparated format instead`,
			);
		}
		super(header, settings, params, new CsvReader(settings), { ...lines, detect: settings.csv.detectHeader });
	}

	protected override get canSync(): boolean {
		return true;
	}

	protected override syncAfterError(): void {
		skipLine(this.input);
	}
}

const isBlank = 1;
const isQuote = 2;
const isLineEnd = 3;
const isDelimiter = 4;

/** What bytes mean between fields; 0 for those that are nothing special. */
function kindsOfBytes(delimiter: number): Uint8Array {
	const kinds = new Uint8Array(256);
	kinds[space] = isBlank;
	kinds[34] = isQuote;
	kinds[39] = isQuote;
	kinds[lineFeed] = isLineEnd;
	kinds[carriageReturn] = isLineEnd;
	if (kinds[delimiter] === 0) kinds[delimiter] = isDelimiter;
	kinds[tab] = isBlank;
	return kinds;
}

/** Finds the end of the last line; line ends in quotes do not count. Gives 0 if there are fewer than `least`. */
export function findCsvEnd(bytes: Uint8Array, end: number, { csv }: FormatSettings, least: number, isLive = false): number {
	const wanted = least && least + csv.skipFirstLines;
	const kinds = kindsOfBytes(csv.delimiter);
	let lines = 0;
	let last = 0;
	let atFieldStart = true;
	for (let at = 0; at < end; at++) {
		const byte = bytes[at]!;
		const kind = kinds[byte]!;
		if (kind === 0) {
			atFieldStart = false;
			while (at + 1 < end && kinds[bytes[at + 1]!] === 0) at++;
		} else if (kind === isDelimiter) atFieldStart = true;
		else if (kind === isQuote) {
			// Text with quotes in it can have quotes again behind a pair of them.
			const startsText = atFieldStart || (at > 0 && bytes[at - 1] === byte);
			atFieldStart = byte === csv.delimiter;
			if (startsText && (byte === 34 ? csv.allowDoubleQuotes : csv.allowSingleQuotes)) {
				at++;
				while (at < end && bytes[at] !== byte) at++;
			}
		} else if (kind === isLineEnd) {
			atFieldStart = true;
			// The other half of the line end may be in the next piece.
			if (at + 1 === end && !(isLive && byte === lineFeed)) break;
			if (bytes[at + 1] === (byte === lineFeed ? carriageReturn : lineFeed)) at++;
			else if (byte === carriageReturn && !csv.allowCr) continue;
			lines++;
			last = at + 1;
		}
	}
	return lines >= wanted ? last : 0;
}
