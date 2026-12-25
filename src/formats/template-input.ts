import type { Header } from "../common/block.ts";
import { stringToBytes } from "../common/bstr.ts";
import type { ByteReader } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import type { EscapingRule, FormatSettings } from "../serialization/index.ts";
import { inferField, JsonInference, unifyFieldTypes } from "../serialization/infer-type.ts";
import { matchText, nextBytes, skipSpaces, takeText } from "../serialization/read-text.ts";
import type { DataType } from "../types/index.ts";
import { explainDelimiter, skipToNextRow, withDelimiter } from "./custom-input.ts";
import { readFieldByRule, skipFieldByRule } from "./escaping-rules.ts";
import { ExplainingRowInput } from "./field-input.ts";
import type { CellReader, InputParams } from "./input-format.ts";
import { defaultTypeOfRule, type FoundType, OrderedSchemaReader } from "./schema-reader.ts";
import { TemplateString, verboseText } from "./template-string.ts";

/** Errors that only say that a text is not what was looked for. */
const mismatches: ReadonlySet<string> = new Set([
	"ATTEMPT_TO_READ_AFTER_EOF",
	"CANNOT_PARSE_ESCAPE_SEQUENCE",
	"CANNOT_PARSE_QUOTED_STRING",
]);

const isMismatch = (error: unknown): boolean => error instanceof DbError && mismatches.has(error.codeName);

function endInRow(row: number): never {
	throw new DbError(
		"CANNOT_READ_ALL_DATA",
		`Unexpected EOF while parsing row ${row}. Maybe last row has wrong format or input doesn't contain specified suffix before EOF.`,
	);
}

/** Runs a step and says in which row the input ended if it did. */
function inRow<T>(row: number, step: () => T): T {
	try {
		return step();
	} catch (error) {
		if (error instanceof DbError && error.codeName === "ATTEMPT_TO_READ_AFTER_EOF") endInRow(row);
		throw error;
	}
}

function resultTemplate(settings: FormatSettings): TemplateString {
	const { resultset } = settings.template;
	const findPart = (name: string): number => {
		if (name === "data") return 0;
		throw new DbError("SYNTAX_ERROR", `Unknown input part ${name}`);
	};
	return resultset === "" ? new TemplateString("$" + "{data}", findPart) : TemplateString.fromFile(resultset, settings, findPart);
}

function rowTemplate(settings: FormatSettings, findColumn: (name: string) => number, allowsIndexes: boolean): TemplateString {
	return TemplateString.fromFile(settings.template.row, settings, findColumn, allowsIndexes);
}

/** Takes the texts of the templates from the input. */
class TemplateReader {
	readonly result: TemplateString;
	readonly row: TemplateString;
	/** Which part of the result has the rows. */
	readonly dataPart: number;
	input!: ByteReader;
	rows = 0;
	/** The search for the end of the result went through all that is left. */
	hasSeenEnd = false;
	/** As in Proton, skipped fields end where the last read field without quotes would have ended. */
	skipSettings: FormatSettings;
	readonly #settings: FormatSettings;
	readonly #ignoresSpaces: boolean;

	constructor(settings: FormatSettings, ignoresSpaces: boolean, row: TemplateString) {
		this.#settings = settings;
		this.skipSettings = settings;
		this.#ignoresSpaces = ignoresSpaces;
		this.result = resultTemplate(settings);
		this.row = row;
		const { result } = this;
		let data = -1;
		const noXml = "XML deserialization is not supported";
		result.columns.forEach((part, i) => {
			if (part === undefined) {
				if (result.rules[i] === "XML") result.fail(noXml, i);
				return;
			}
			if (part !== 0) result.fail("Invalid input part", i);
			if (data >= 0) result.fail("$" + "{data} can occur only once", i);
			if (result.rules[i] !== "None") result.fail("$" + "{data} must have empty or None deserialization type", i);
			data = i;
		});
		this.dataPart = Math.max(data, 0);
		row.rules.forEach((rule, i) => {
			if (rule === "XML") row.fail(noXml, i);
		});
	}

	spaces(): void {
		if (this.#ignoresSpaces) skipSpaces(this.input);
	}

	#take(delimiter: string): void {
		this.spaces();
		takeText(this.input, delimiter, true);
	}

	skipField(rule: EscapingRule): void {
		inRow(this.rows, () => skipFieldByRule(this.input, rule, this.skipSettings));
	}

	/** Reads the parts of the result from `first` to `last`; `onPart` gets the number of each one that begins. */
	takeParts(first: number, last: number, onPart: (part: number) => void): void {
		const { delimiters, rules } = this.result;
		onPart(first);
		this.#take(delimiters[first]!);
		for (let part = first; part < last; part++) {
			this.spaces();
			this.skipField(rules[part]!);
			onPart(part + 1);
			this.#take(delimiters[part + 1]!);
		}
	}

	readPrefix(): void {
		let part = 0;
		try {
			this.takeParts(0, this.dataPart, (next) => {
				part = next;
			});
		} catch (error) {
			if (!(error instanceof DbError)) throw error;
			this.result.fail(`${error.message} While parsing prefix`, part);
		}
	}

	#matchParts(first: number, last: number): boolean {
		const { delimiters, rules } = this.result;
		this.spaces();
		if (!matchText(this.input, delimiters[first]!)) return false;
		for (let part = first; part < last; part++) {
			this.spaces();
			this.skipField(rules[part]!);
			this.spaces();
			if (!matchText(this.input, delimiters[part + 1]!)) return false;
		}
		return true;
	}

	/** True if the end of the result comes next; takes it then. */
	atEnd(): boolean {
		const { input, result } = this;
		const start = input.position;
		try {
			if (this.#matchParts(this.dataPart + 1, result.fields)) {
				this.spaces();
				if (input.atEnd) return true;
			}
		} catch (error) {
			if (!isMismatch(error)) throw error;
		}
		if (input.atEnd && start < input.end) this.hasSeenEnd = true;
		input.position = start;
		return false;
	}

	beforeField(index: number): void {
		this.#take(this.row.delimiters[index]!);
		this.spaces();
	}

	endRow(): void {
		this.rows++;
		this.beforeField(this.row.fields);
	}

	betweenRows(): void {
		this.#take(this.#settings.template.rowsBetween);
		this.spaces();
	}

	/** Settings for each field, because text without quotes ends where the next delimiter begins. */
	settingsOfFields(): FormatSettings[] {
		const { rules, delimiters } = this.row;
		return rules.map((rule, i) => (rule === "CSV" ? withDelimiter(this.#settings, delimiters[i + 1]!) : this.#settings));
	}
}

export class TemplateInput extends ExplainingRowInput {
	readonly #reader: TemplateReader;
	readonly #ignoresSpaces: boolean;
	readonly #fieldSettings: readonly FormatSettings[];
	readonly #absent: readonly number[];
	#hasEnded = false;

	constructor(header: Header, settings: FormatSettings, params: InputParams, ignoresSpaces: boolean) {
		super(header, settings, params);
		this.#ignoresSpaces = ignoresSpaces;
		const findColumn = (name: string): number => {
			const index = header.findIndex((column) => column.name === name);
			if (index >= 0) return index;
			const names = header.map((column) => column.name).join(", ");
			throw new DbError("NOT_FOUND_COLUMN_IN_BLOCK", `Not found column ${name} in block. There are only columns: ${names}`);
		};
		const row = rowTemplate(settings, findColumn, true);
		this.#reader = new TemplateReader(settings, ignoresSpaces, row);
		const seen = new Set<number>();
		row.columns.forEach((column, i) => {
			if (column === undefined) return;
			if (column >= header.length) row.fail(`Column index ${column} must be less then number of columns (${header.length})`, i);
			if (row.rules[i] === "None") row.fail("Column is not skipped, but deserialization type is None", i);
			if (seen.has(column)) row.fail("Duplicate column", i);
			seen.add(column);
		});
		this.#absent = header.map((_, i) => i).filter((i) => !seen.has(i));
		this.#fieldSettings = this.#reader.settingsOfFields();
	}

	override feed(input: ByteReader, isLast?: boolean): void {
		super.feed(input, isLast);
		this.#reader.input = input;
	}

	override reset(): void {
		super.reset();
		this.#hasEnded = false;
		this.#reader.hasSeenEnd = false;
	}

	protected override readPrefix(): void {
		this.#reader.readPrefix();
	}

	protected readRow(): boolean {
		const reader = this.#reader;
		if (this.#hasEnded || reader.atEnd()) {
			this.#hasEnded = true;
			return false;
		}
		this.startOfRow();
		if (this.rowNumber !== 1) reader.betweenRows();
		const { columns } = reader.row;
		for (let i = 0; i < columns.length; i++) {
			reader.beforeField(i);
			const column = columns[i];
			if (column === undefined) reader.skipField(reader.row.rules[i]!);
			else if (!this.#readCell(this.cells[column]!, i)) this.markMissing(column);
		}
		reader.endRow();
		for (const column of this.#absent) {
			this.cells[column]!.builder.appendDefault();
			this.markMissing(column);
		}
		return true;
	}

	#readCell(cell: CellReader, position: number): boolean {
		const settings = this.#fieldSettings[position]!;
		const rule = this.#reader.row.rules[position]!;
		if (rule === "CSV") this.#reader.skipSettings = settings;
		return inRow(this.rowNumber, () => cell.readByRule(rule, this.input, settings));
	}

	protected override reread(cell: CellReader | undefined, position: number): void {
		if (cell) this.#readCell(cell, position);
		else this.#reader.skipField(this.#reader.row.rules[position]!);
	}

	protected override get canSync(): boolean {
		return this.#rowAfter !== "" || this.settings.template.rowsBetween !== "";
	}

	get #rowAfter(): string {
		return this.#reader.row.delimiters.at(-1)!;
	}

	protected override syncAfterError(): void {
		skipToNextRow(this.input, this.#rowAfter, this.settings.template.rowsBetween, this.#ignoresSpaces);
		this.#hasEnded = this.input.atEnd;
	}

	protected override get isGone(): boolean {
		return this.#reader.hasSeenEnd || super.isGone;
	}

	protected override explainAt(out: string[]): boolean {
		const reader = this.#reader;
		const { input } = this;
		const { result, row } = reader;
		const spaces = this.#ignoresSpaces;
		out.push("Suffix does not match: ");
		const start = input.position;
		let part = reader.dataPart + 1;
		try {
			reader.takeParts(part, result.fields, (next) => {
				part = next;
			});
			const got = verboseText(nextBytes(input, 16));
			input.position = start;
			out.push(` There is some data after suffix (EOF expected, got ${got}). `);
		} catch (error) {
			if (!(error instanceof DbError)) throw error;
			input.position = start;
			out.push(`${error.message} Near column ${part}`);
		}
		out.push(` Format string (from format_schema): \n${result.dump()}\n`);
		out.push(`\nUsing format string (from format_schema_rows): ${row.dump()}\n`);
		out.push("\nTrying to parse next row, because suffix does not match:\n");
		if (this.rowNumber !== 1 && !explainDelimiter(input, out, this.settings.template.rowsBetween, "delimiter between rows", spaces))
			return false;
		for (let i = 0; i < row.fields; i++) {
			if (!explainDelimiter(input, out, row.delimiters[i]!, `delimiter before field ${i}`, spaces)) return false;
			reader.spaces();
			const column = row.columns[i] ?? -1;
			if (this.explainField(out, column, i)) continue;
			if (column >= 0) out.push(`Maybe it's not possible to deserialize field ${i} as ${row.rules[i]}`);
			return false;
		}
		return explainDelimiter(input, out, this.#rowAfter, "delimiter after last field", spaces);
	}
}

export class TemplateSchemaReader extends OrderedSchemaReader {
	readonly #reader: TemplateReader;
	readonly #info = new JsonInference();
	readonly #fieldSettings: readonly FormatSettings[];
	#isFirst = true;

	constructor(settings: FormatSettings, ignoresSpaces: boolean) {
		let count = 0;
		const row = rowTemplate(settings, () => count++, false);
		super(settings);
		this.#reader = new TemplateReader(settings, ignoresSpaces, row);
		this.#fieldSettings = this.#reader.settingsOfFields();
		this.names = row.names;
	}

	protected override rowTypes(): FoundType[] {
		const reader = this.#reader;
		reader.input = this.input;
		if (this.#isFirst) reader.readPrefix();
		if (reader.atEnd()) return [];
		if (!this.#isFirst) reader.betweenRows();
		this.#isFirst = false;
		const found = reader.row.rules.map((rule, i) => {
			reader.beforeField(i);
			const settings = this.#fieldSettings[i]!;
			return inferField(stringToBytes(readFieldByRule(this.input, rule, settings)), settings, rule, this.#info);
		});
		reader.endRow();
		return found;
	}

	protected override defaultTypeOf(field: number): FoundType {
		return defaultTypeOfRule(this.#reader.row.rules[field]!);
	}

	protected override unify(pair: DataType[], field: number): void {
		unifyFieldTypes(pair, this.settings, this.#reader.row.rules[field]!, this.#info);
	}
}
