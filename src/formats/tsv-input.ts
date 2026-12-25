import type { Header } from "../common/block.ts";
import type { ByteReader } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import type { FormatSettings } from "../serialization/index.ts";
import { readTsvField } from "../serialization/read-field.ts";
import { expectByte, nextBytes, readEscaped, readUntilTab, tryByte } from "../serialization/read-text.ts";
import { FieldInput, FieldReader, type HeaderOptions } from "./field-input.ts";
import type { CellReader, InputParams } from "./input-format.ts";
import { verboseText } from "./template-string.ts";

const tab = 9;
const lineFeed = 10;
const carriageReturn = 13;
const backslash = 92;

/** Takes the rest of a line, in which a line end behind a backslash does not count. */
export function skipEscapedLine(input: ByteReader): void {
	const { bytes, end } = input;
	let at = input.position;
	while (at < end && bytes[at] !== lineFeed) at += bytes[at] === backslash ? 2 : 1;
	input.position = Math.min(at + 1, end);
}

/** Says what stands in the place of something that was expected. */
export function foundInstead(input: ByteReader, what: string): string {
	return `ERROR: There is no ${what}. ${verboseText(nextBytes(input, 1))} found instead.\n`;
}

const carriageReturnFound = `
You have carriage return (\\r, 0x0D, ASCII 13) at end of first row.
It's like your input data has DOS/Windows style line separators, that are illegal in TabSeparated format. You must transform your file to Unix format.
But if you really need carriage return at end of string value of last column, you need to escape it as \\r.`;

/** Fields between tabs, with escapes or as they are. */
export class TsvReader extends FieldReader {
	readonly #isRaw: boolean;
	#isFirstRow = true;

	constructor(settings: FormatSettings, isRaw: boolean) {
		super(settings);
		this.#isRaw = isRaw;
	}

	override reset(): void {
		this.#isFirstRow = true;
	}

	#readRow(read: (input: ByteReader) => string): string[] {
		const fields: string[] = [];
		do fields.push(read(this.input));
		while (tryByte(this.input, tab));
		this.endRow();
		return fields;
	}

	override skipPrefix(): void {
		for (let i = 0; i < this.settings.tsv.skipFirstLines; i++) this.readFields();
	}

	readNames(): string[] {
		return this.#readRow(this.#isRaw ? (input) => readUntilTab(input).toString() : (input) => readEscaped(input).toString());
	}

	readTypes(): string[] {
		return this.readNames();
	}

	override readFields(): string[] {
		return this.#readRow(this.#isRaw ? (input) => readUntilTab(input).toString() : (input) => readTsvField(input).toString());
	}

	readField(cell: CellReader, isLast: boolean): boolean {
		const { input, settings } = this;
		if (settings.tsv.emptyAsDefault) {
			const next = input.peek();
			if (isLast ? next < 0 || next === lineFeed : next === tab) {
				cell.builder.appendDefault();
				return false;
			}
		}
		return cell.read(this.#isRaw ? "raw" : "escaped", input, settings);
	}

	skipField(): void {
		if (this.#isRaw) readUntilTab(this.input);
		else readEscaped(this.input, this.settings.tsv.crlfInput);
	}

	override betweenFields(): void {
		expectByte(this.input, tab);
	}

	override endRow(): void {
		const { input } = this;
		if (input.atEnd) return;
		if (this.#isFirstRow) {
			const { bytes, position } = input;
			if (bytes[position] === carriageReturn || (position > 0 && bytes[position - 1] === carriageReturn)) {
				throw new DbError("INCORRECT_DATA", carriageReturnFound);
			}
			this.#isFirstRow = false;
		}
		expectByte(input, lineFeed);
	}

	override explainBetweenFields(out: string[]): boolean {
		const { input } = this;
		if (tryByte(input, tab)) return true;
		const next = input.peek();
		if (next === lineFeed) {
			out.push(
				"ERROR: Line feed found where tab is expected. It's like your file has less columns than expected.\n",
				"And if your file has the right number of columns, maybe it has an unescaped backslash in value before tab, which causes the tab to be escaped.\n",
			);
		} else if (next === carriageReturn) out.push("ERROR: Carriage return found where tab is expected.\n");
		else out.push(foundInstead(input, "tab"));
		return false;
	}

	override explainRowEnd(out: string[]): boolean {
		const { input } = this;
		if (input.atEnd || tryByte(input, lineFeed)) return true;
		const next = input.peek();
		if (next === tab) {
			out.push(
				"ERROR: Tab found where line feed is expected. It's like your file has more columns than expected.\n",
				"And if your file has the right number of columns, maybe it has an unescaped tab in a value.\n",
			);
		} else if (next === carriageReturn) {
			out.push(
				"ERROR: Carriage return found where line feed is expected.",
				" It's like your file has DOS/Windows style line separators, that is illegal in TabSeparated format.\n",
			);
		} else out.push(foundInstead(input, "line feed"));
		return false;
	}

	override isGarbage(byte: number): boolean {
		return byte !== lineFeed && byte !== tab;
	}
}

export class TabSeparatedInput extends FieldInput {
	constructor(header: Header, settings: FormatSettings, params: InputParams, lines: HeaderOptions, isRaw: boolean) {
		super(header, settings, params, new TsvReader(settings, isRaw), { ...lines, detect: settings.tsv.detectHeader });
	}

	protected override get canSync(): boolean {
		return true;
	}

	protected override syncAfterError(): void {
		skipEscapedLine(this.input);
	}
}
