import type { Header } from "../common/block.ts";
import { bytesToString } from "../common/bstr.ts";
import type { ByteReader } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { changeFormatSettings, type FormatSettings } from "../serialization/index.ts";
import { JsonInference } from "../serialization/infer-type.ts";
import { matchText, nextBytes, skipSpaces, takeText, tryByte } from "../serialization/read-text.ts";
import { readFieldByRule, readStringByRule, readStringOrFieldByRule, skipFieldByRule } from "./escaping-rules.ts";
import { FieldInput, FieldReader, type HeaderOptions } from "./field-input.ts";
import type { CellReader, InputParams } from "./input-format.ts";
import { FieldSchemaReader } from "./schema-reader.ts";
import { verboseText } from "./template-string.ts";

const lineFeed = 10;
const carriageReturn = 13;

/** Takes a text between fields or rows, or says what stands there instead. */
export function explainDelimiter(input: ByteReader, out: string[], delimiter: string, what: string, ignoresSpaces: boolean): boolean {
	if (ignoresSpaces) skipSpaces(input);
	try {
		takeText(input, delimiter, true);
		return true;
	} catch (error) {
		if (!(error instanceof DbError)) throw error;
		const got = input.atEnd ? "<End of stream>" : verboseText(nextBytes(input, delimiter.length + 10));
		out.push(`ERROR: There is no ${what}: expected ${verboseText(delimiter)}, got ${got}\n`);
		return false;
	}
}

/** Goes behind the next place where a text stands, or to the end. */
function skipBehindNext(input: ByteReader, text: string): void {
	if (text === "") return;
	const { bytes, end } = input;
	const first = text.charCodeAt(0);
	while (!input.atEnd) {
		const at = bytes.indexOf(first, input.position);
		if (at < 0 || at >= end) {
			input.position = end;
			return;
		}
		input.position = at;
		if (matchText(input, text)) return;
		input.position = at + 1;
	}
}

/** Finds the start of the next row by the texts that stand between rows. */
export function skipToNextRow(input: ByteReader, rowAfter: string, rowBetween: string, ignoresSpaces: boolean): void {
	if (rowAfter === "") {
		skipBehindNext(input, rowBetween);
		return;
	}
	while (!input.atEnd) {
		skipBehindNext(input, rowAfter);
		if (ignoresSpaces) skipSpaces(input);
		const start = input.position;
		if (matchText(input, rowBetween)) return;
		input.position = start;
	}
}

/** Settings for CSV in which a field ends where this text begins. An empty text leaves them as they are. */
export function withDelimiter(settings: FormatSettings, delimiter: string): FormatSettings {
	if (delimiter === "") return settings;
	if (delimiter.length === 1) return changeFormatSettings(settings, { csv: { delimiter: delimiter.charCodeAt(0), customDelimiter: "" } });
	return changeFormatSettings(settings, { csv: { customDelimiter: delimiter } });
}

type FieldKind = "text" | "field" | "either";

/** Rows whose delimiters are all set by the user. */
export class CustomReader extends FieldReader {
	readonly #ignoresSpaces: boolean;
	/** For fields of CSV, which end at a delimiter. */
	readonly #middle: FormatSettings;
	readonly #last: FormatSettings;
	/** How many fields a row has, once one was read. */
	#count = 0;

	constructor(settings: FormatSettings, ignoresSpaces: boolean) {
		super(settings);
		this.#ignoresSpaces = ignoresSpaces;
		const { escapingRule, fieldDelimiter, rowAfter } = settings.custom;
		const isCsv = escapingRule === "CSV";
		this.#middle = isCsv ? withDelimiter(settings, fieldDelimiter) : settings;
		this.#last = isCsv ? withDelimiter(this.#middle, rowAfter) : settings;
		if (isCsv && rowAfter === "") this.#last = changeFormatSettings(this.#middle, { csv: { customDelimiter: "" } });
	}

	#spaces(): void {
		if (this.#ignoresSpaces) skipSpaces(this.input);
	}

	#take(delimiter: string): void {
		this.#spaces();
		takeText(this.input, delimiter, true);
	}

	#tryTake(delimiter: string): boolean {
		const start = this.input.position;
		if (matchText(this.input, delimiter)) return true;
		if (this.input.atEnd && start < this.input.end) this.hasSeenEnd = true;
		this.input.position = start;
		return false;
	}

	override skipPrefix(): void {
		this.#take(this.settings.custom.resultBefore);
	}

	override startRow(): void {
		this.#take(this.settings.custom.rowBefore);
	}

	override betweenFields(): void {
		this.#take(this.settings.custom.fieldDelimiter);
	}

	override endRow(): void {
		this.#take(this.settings.custom.rowAfter);
	}

	override betweenRows(): void {
		this.#take(this.settings.custom.rowBetween);
	}

	/** As in Proton, skipped fields end where the last read field without quotes would have ended. */
	#skipSettings: FormatSettings | undefined;

	#settingsFor(isLast: boolean): FormatSettings {
		this.#skipSettings = isLast ? this.#last : this.#middle;
		return this.#skipSettings;
	}

	readField(cell: CellReader, isLast: boolean): boolean {
		this.#spaces();
		return cell.readByRule(this.settings.custom.escapingRule, this.input, this.#settingsFor(isLast));
	}

	skipField(): void {
		this.#spaces();
		skipFieldByRule(this.input, this.settings.custom.escapingRule, this.#skipSettings ?? this.settings);
	}

	#skipEmptyLines(): void {
		const { input } = this;
		tryByte(input, lineFeed);
		if (this.settings.custom.skipTrailingEmptyLines) while (tryByte(input, lineFeed) || tryByte(input, carriageReturn));
	}

	#isSuffix(wantsEnd: boolean): boolean {
		const { input } = this;
		const { resultAfter } = this.settings.custom;
		this.#spaces();
		if (resultAfter === "") {
			if (!wantsEnd) return false;
			this.#skipEmptyLines();
			return input.atEnd;
		}
		if (!this.#tryTake(resultAfter)) return false;
		this.#spaces();
		if (!wantsEnd) return true;
		this.#skipEmptyLines();
		return input.atEnd;
	}

	override atEnd(): boolean {
		const start = this.input.position;
		if (this.#isSuffix(true)) return true;
		if (this.input.atEnd && start < this.input.end) this.hasSeenEnd = true;
		this.input.position = start;
		return false;
	}

	#atRowEnd(): boolean {
		const { input } = this;
		const start = input.position;
		const { rowAfter, rowBetween } = this.settings.custom;
		this.#spaces();
		let isEnd = false;
		if (this.#tryTake(rowAfter)) {
			const behind = input.position;
			this.#spaces();
			isEnd = this.#tryTake(rowBetween);
			if (!isEnd) {
				input.position = behind;
				isEnd = this.#isSuffix(true);
				if (input.atEnd) this.hasSeenEnd = true;
			}
		}
		input.position = start;
		return isEnd;
	}

	/** Reads text without quotes up to one of the delimiters, because it is not known if more fields follow. */
	#readUpToDelimiter(): string {
		const { input } = this;
		const { fieldDelimiter, rowAfter } = this.settings.custom;
		if (fieldDelimiter === "" || rowAfter === "") {
			throw new DbError(
				"BAD_ARGUMENTS",
				`Cannot read CSV field with two possible delimiters, one of delimiters '${fieldDelimiter}' and '${rowAfter}' is empty`,
			);
		}
		const start = input.position;
		for (let at = start; at < input.end; at++) {
			input.position = at;
			if (!this.#tryTake(fieldDelimiter) && !this.#tryTake(rowAfter)) continue;
			input.position = at;
			return bytesToString(input.bytes, start, at);
		}
		input.position = input.end;
		throw new DbError(
			"INCORRECT_DATA",
			`Unexpected EOF while reading CSV string, expected on of delimiters "${fieldDelimiter}" or "${rowAfter}"`,
		);
	}

	#readText(kind: FieldKind, isLast: boolean, isUnknown: boolean): string {
		const { input } = this;
		const { escapingRule } = this.settings.custom;
		this.#spaces();
		const settings = this.#settingsFor(isLast);
		if (isUnknown && escapingRule === "CSV") {
			const next = input.peek();
			const { allowDoubleQuotes, allowSingleQuotes } = settings.csv;
			if (!((next === 39 && allowSingleQuotes) || (next === 34 && allowDoubleQuotes))) return this.#readUpToDelimiter();
		}
		if (kind === "text") return readStringByRule(input, escapingRule, settings);
		return (kind === "field" ? readFieldByRule : readStringOrFieldByRule)(input, escapingRule, settings);
	}

	#readRow(kind: FieldKind): string[] {
		const values: string[] = [];
		this.startRow();
		if (this.#count === 0 || this.settings.custom.allowVariableColumns) {
			do {
				if (values.length > 0) this.betweenFields();
				values.push(this.#readText(kind, false, true));
			} while (!this.#atRowEnd());
			this.#count = values.length;
		} else {
			for (let i = 0; i < this.#count; i++) {
				if (i > 0) this.betweenFields();
				values.push(this.#readText(kind, i + 1 === this.#count, false));
			}
		}
		this.endRow();
		return values;
	}

	readNames(): string[] {
		return this.#readRow("text");
	}

	readTypes(): string[] {
		return this.#readRow("text");
	}

	override readPossibleHeader(): string[] {
		return this.#readRow("either");
	}

	override readFields(): string[] {
		return this.#readRow("field");
	}

	override explainEnd(out: string[]): boolean {
		const { input } = this;
		const start = input.position;
		if (this.#isSuffix(false)) {
			out.push(input.atEnd ? "<End of stream>\n" : " There is some data after suffix\n");
			return false;
		}
		input.position = start;
		return true;
	}

	override explainRowStart(out: string[]): boolean {
		return explainDelimiter(this.input, out, this.settings.custom.rowBefore, "delimiter before first field", this.#ignoresSpaces);
	}

	override explainBetweenFields(out: string[]): boolean {
		return explainDelimiter(this.input, out, this.settings.custom.fieldDelimiter, "delimiter between fields", this.#ignoresSpaces);
	}

	override explainRowEnd(out: string[]): boolean {
		return explainDelimiter(this.input, out, this.settings.custom.rowAfter, "delimiter after last field", this.#ignoresSpaces);
	}

	override explainBetweenRows(out: string[]): boolean {
		return explainDelimiter(this.input, out, this.settings.custom.rowBetween, "delimiter between rows", this.#ignoresSpaces);
	}
}

export class CustomSeparatedInput extends FieldInput {
	readonly #ignoresSpaces: boolean;

	constructor(header: Header, settings: FormatSettings, params: InputParams, lines: HeaderOptions, ignoresSpaces: boolean) {
		const { fieldDelimiter, rowAfter, rowBetween, detectHeader } = settings.custom;
		super(header, settings, params, new CustomReader(settings, ignoresSpaces), { ...lines, detect: detectHeader });
		this.#ignoresSpaces = ignoresSpaces;
		if ((lines.names || lines.types) && settings.withNamesUseHeader && fieldDelimiter === rowAfter && rowBetween === "") {
			throw new DbError(
				"BAD_ARGUMENTS",
				"Input format CustomSeparatedWithNames(AndTypes) cannot work properly with enabled setting input_format_with_names_use_header, when format_custom_field_delimiter and format_custom_row_after_delimiter are the same and format_custom_row_between_delimiter is empty.",
			);
		}
	}

	protected override get canSync(): boolean {
		const { rowAfter, rowBetween } = this.settings.custom;
		return rowAfter !== "" || rowBetween !== "";
	}

	protected override syncAfterError(): void {
		const { rowAfter, rowBetween } = this.settings.custom;
		skipToNextRow(this.input, rowAfter, rowBetween, this.#ignoresSpaces);
		this.hasEnded = this.input.atEnd;
	}
}

export class CustomSchemaReader extends FieldSchemaReader {
	#isFirst = true;
	#hasEnded = false;
	readonly #hasLines: boolean;

	constructor(settings: FormatSettings, lines: HeaderOptions, ignoresSpaces: boolean) {
		const { escapingRule, detectHeader } = settings.custom;
		super(settings, new CustomReader(settings, ignoresSpaces), escapingRule, { ...lines, detect: detectHeader }, new JsonInference());
		this.#hasLines = lines.names || lines.types;
	}

	protected override fields(): string[] {
		const { reader } = this;
		this.#hasEnded ||= reader.atEnd();
		if (this.#hasEnded) return [];
		if (!this.#isFirst || this.#hasLines) reader.betweenRows();
		this.#isFirst = false;
		return reader.readFields();
	}
}
