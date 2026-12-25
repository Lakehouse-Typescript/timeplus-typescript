import type { Header } from "../common/block.ts";
import { ByteReader } from "../common/bytes.ts";
import { DbError, markTextError } from "../common/errors.ts";
import { VERSION } from "../common/version.ts";
import type { FormatSettings } from "../serialization/index.ts";
import { matchText, nextBytes, skipByteOrderMark } from "../serialization/read-text.ts";
import { type DataType, isLowCardinality, isNullable, isTuple, isVariant, parseType } from "../types/index.ts";
import { type CellReader, type InputParams, RowInput } from "./input-format.ts";
import { verboseText } from "./template-string.ts";
import { holdsOnlyUtf8 } from "./utf8.ts";

/** Reads the parts of rows whose fields stand in a fixed order. */
export abstract class FieldReader {
	readonly settings: FormatSettings;
	input!: ByteReader;

	constructor(settings: FormatSettings) {
		this.settings = settings;
	}

	/** Reads what stands before the lines with names and types. */
	skipPrefix(): void {}
	abstract readNames(): string[];
	abstract readTypes(): string[];
	/** Reads a row that may turn out to have names or types. */
	readPossibleHeader(): string[] {
		return this.readNames();
	}
	/** Reads the fields of a row as they stand there, to find their types. */
	readFields(): string[] {
		throw new DbError("NOT_IMPLEMENTED", "Method readRowAndGetFieldsAndDataTypes is not implemented");
	}

	startRow(): void {}
	betweenFields(): void {}
	endRow(): void {}
	betweenRows(): void {}
	/** Gives false if the field has no value, and appends the default value then. */
	abstract readField(cell: CellReader, isLast: boolean): boolean;
	abstract skipField(position: number, isLast: boolean): void;
	/** The search for the end of the data went through all that is left. */
	hasSeenEnd = false;

	/** True if there are no more rows; takes what stands behind them. */
	atEnd(): boolean {
		return this.input.atEnd;
	}
	/** Forgets what earlier rows were like. */
	reset(): void {}

	// These take the same parts again after an error, to say what is wrong with them. They give false and write a line if something is.
	explainEnd(_out: string[]): boolean {
		return true;
	}
	explainRowStart(_out: string[]): boolean {
		return true;
	}
	explainBetweenFields(_out: string[]): boolean {
		return true;
	}
	explainRowEnd(_out: string[]): boolean {
		return true;
	}
	explainBetweenRows(_out: string[]): boolean {
		return true;
	}
	/** Called before earlier rows are read again. */
	beforeExplaining(): void {}
	/** Called before a field is read again; throws if it is clear already what is wrong. */
	beforeField(_cell: CellReader): void {}
	/** True if the first row, where names were looked for, went up to the end of the data. Then it cannot be read again. */
	sawEndInFirstRow(): boolean {
		return false;
	}
	/** True if a value cannot end before this byte. */
	isGarbage(_byte: number): boolean {
		return false;
	}
}

export interface HeaderOptions {
	readonly names: boolean;
	readonly types: boolean;
	/** The first rows are looked at to find out if they hold names and types. */
	readonly detect?: boolean;
	readonly isBinary?: boolean;
}

/** Which column of the header each field of a row goes to. */
interface Mapping {
	/** The number of a column, or -1 for a field that is skipped. */
	readonly columns: readonly number[];
	readonly names: readonly string[];
	/** Columns that the input does not have. */
	readonly absent: readonly number[];
}

function mappingOfHeader(header: Header): Mapping {
	return { columns: header.map((_, i) => i), names: header.map(({ name }) => name), absent: [] };
}

function mappingOfNames(names: readonly string[], header: Header, settings: FormatSettings): Mapping {
	const known = new Map(header.map(({ name }, i) => [name, i]));
	const seen = new Set<number>();
	const columns = names.map((name, position) => {
		const column = known.get(name);
		if (column === undefined) {
			if (settings.skipUnknownFields) return -1;
			throw new DbError(
				"INCORRECT_DATA",
				`Unknown field found in format header: '${name}' at position ${position}\nSet the 'input_format_skip_unknown_fields' parameter explicitly to ignore and proceed`,
			);
		}
		if (seen.has(column)) throw new DbError("INCORRECT_DATA", `Duplicate field found while parsing format header: ${name}`);
		seen.add(column);
		return column;
	});
	return { columns, names, absent: header.map((_, i) => i).filter((i) => !seen.has(i)) };
}

/** True if every value of `part` is one of `all`. */
function isPartOf(part: readonly string[], all: readonly string[]): boolean {
	return part.every((value) => all.includes(value));
}

export function isTypeName(text: string): boolean {
	try {
		parseType(text);
		return true;
	} catch (error) {
		if (error instanceof DbError) return false;
		throw error;
	}
}

const simpleKinds = /^(u?int(8|16|32|64)|float(32|64)|bool|date|datetime|datetime64)$/;
const kindsWithLimit =
	/^(u?int\d+|float\d+|bool|date|date32|datetime|datetime64|decimal\d*|enum\d+|fixed_string|ipv[46]|nothing|uuid|interval)$/;

function hasLimitedSize(type: DataType): boolean {
	if (isNullable(type) || isLowCardinality(type)) return hasLimitedSize(type.nested);
	if (isTuple(type)) return type.elements.every(hasLimitedSize);
	return isVariant(type) ? type.variants.every(hasLimitedSize) : kindsWithLimit.test(type.id);
}

/** Inputs that can say what is wrong with a row by going through the last rows again. */
export abstract class ExplainingRowInput extends RowInput {
	#current = -1;
	#previous = -1;
	/** The buffers in which these rows start. */
	#currentBuffer = 0;
	#previousBuffer = 0;
	protected rowNumber = 0;

	protected startOfRow(): void {
		this.rowNumber++;
		this.#previousBuffer = this.#currentBuffer;
		this.#currentBuffer = this.#buffer;
		this.#previous = this.#current;
		this.#current = this.input.position;
	}

	override feed(input: ByteReader, isLast?: boolean): void {
		super.feed(input, isLast);
		this.#current = -1;
	}

	override reset(): void {
		super.reset();
		this.#current = -1;
		this.#previous = -1;
		this.#currentBuffer = 0;
		this.#previousBuffer = 0;
		this.rowNumber = 0;
	}

	/** Goes through the row at the position of the input. Gives false if something is wrong with it. */
	protected abstract explainAt(out: string[]): boolean;
	protected abstract reread(cell: CellReader | undefined, position: number): void;
	protected isGarbage(_byte: number): boolean {
		return false;
	}
	protected beforeExplaining(): void {}

	protected override explain(): string {
		return this.#explain(true);
	}

	protected override explainRow(): { reason: string; data: string } {
		if (this.input.atEnd) {
			const reason = "Buffer has gone, cannot extract information about what has been parsed.";
			return { reason, data: reason };
		}
		const { bytes, end } = this.input;
		let at = Math.max(this.#current, 0);
		const start = at;
		while (at < end && bytes[at] !== 10 && bytes[at] !== 13 && bytes[at] !== 0) at++;
		return { reason: this.#explain(false), data: nextBytes(new ByteReader(bytes, start, at), at - start) };
	}

	/** The number of the buffer in which Proton is, if the data are a file. */
	get #buffer(): number {
		const { position, buffers } = this.input;
		return buffers ? Math.floor((buffers.start + position) / buffers.size) : 0;
	}

	/** True if the start of the row before is not at hand any more. */
	protected get isGone(): boolean {
		return this.#buffer !== this.#previousBuffer;
	}

	#explain(withPrevious: boolean): string {
		if (this.input.atEnd) return "Buffer has gone, cannot extract information about what has been parsed.";
		if (this.#current < 0) return "Could not print diagnostic info because parsing of data hasn't started.\n";
		if (this.isGone) return "Could not print diagnostic info because two last rows aren't in buffer (rare case)\n";
		const out: string[] = [];
		this.dropRow();
		this.beforeExplaining();
		if (withPrevious && this.#previous >= 0) {
			this.input.position = this.#previous;
			out.push(`\nRow ${this.rowNumber - 1}:\n`);
			if (!this.#explainRow(out)) return out.join("");
		}
		this.input.position = this.#current;
		out.push(`\nRow ${this.rowNumber}:\n`);
		this.#explainRow(out);
		out.push("\n");
		return out.join("");
	}

	#explainRow(out: string[]): boolean {
		try {
			return this.explainAt(out);
		} finally {
			this.dropRow();
		}
	}

	/** Reads a field again and writes what it was read as. */
	protected explainField(out: string[], column: number, position: number): boolean {
		const { input, header } = this;
		const cell = column < 0 ? undefined : this.cells[column]!;
		const typeName = cell?.type.name ?? "nothing";
		const width = (texts: readonly string[]): number => Math.max(0, ...texts.map((text) => text.length));
		const aligned = (text: string, size: number): string => `${text}, ${" ".repeat(Math.max(0, size - text.length))}`;
		const names = width(header.map(({ name }) => name));
		const typeNames = width(header.map(({ type }) => type.name));
		const indent = " ".repeat(Math.max(0, 3 - String(position).length));
		const start = input.position;
		out.push(`Column ${position}, ${indent}name: ${aligned(cell?.name ?? "<SKIPPED COLUMN>", names)}type: ${aligned(typeName, typeNames)}`);
		let problem: unknown;
		try {
			this.reread(cell, position);
		} catch (error) {
			problem = markTextError(error);
		}
		const textFrom = (from: number, to: number): string => {
			const text = new ByteReader(input.bytes, from, input.end);
			if (input.buffers) text.buffers = input.buffers;
			return verboseText(nextBytes(text, to - from));
		};
		const { position: end } = input;
		if (simpleKinds.test(cell?.type.id ?? "") && end === start) {
			out.push(`ERROR: text ${textFrom(start, start + 10)} is not like ${typeName}\n`);
			return false;
		}
		const dateTime = "ERROR: datetime must be in YYYY-MM-DD hh:mm:ss or NNNNNNNNNN (unix timestamp, exactly 10 digits) format.\n";
		const date = "ERROR: date must be in YYYY-MM-DD format.\n";
		const hint = typeName === "datetime" ? dateTime : typeName === "date" ? date : "";
		out.push(`parsed text: ${textFrom(start, end)}`);
		if (problem) {
			out.push(hint || "ERROR\n", problem instanceof DbError ? `${problem.display()} (version ${VERSION})` : String(problem), "\n");
			return false;
		}
		out.push("\n");
		if ((!cell || hasLimitedSize(cell.type)) && end < input.end && this.isGarbage(input.bytes[end]!)) {
			out.push(`ERROR: garbage after ${typeName}: ${textFrom(end, end + 10)}\n`, hint);
			return false;
		}
		return true;
	}
}

/** Rows whose fields stand in a fixed order, maybe with their names and types in the first lines. */
export class FieldInput extends ExplainingRowInput {
	protected readonly reader: FieldReader;
	readonly #options: HeaderOptions;
	#mapping: Mapping | undefined;
	#hasHeader = false;
	/** The end of the data was found, or there is nothing behind an error. */
	protected hasEnded = false;
	/** The first row was all there is when names were looked for in it. */
	#hadOneRow = false;

	constructor(header: Header, settings: FormatSettings, params: InputParams, reader: FieldReader, options: HeaderOptions) {
		super(header, settings, params);
		this.reader = reader;
		this.#options = options;
	}

	override feed(input: ByteReader, isLast?: boolean): void {
		super.feed(input, isLast);
		this.reader.input = input;
		this.hasEnded = false;
	}

	override reset(): void {
		super.reset();
		this.reader.reset();
		this.#mapping = undefined;
		this.#hasHeader = false;
		this.hasEnded = false;
	}

	protected override readPrefix(): void {
		const { reader, header, settings } = this;
		const { names: hasNames, types: hasTypes, detect, isBinary } = this.#options;
		if (!isBinary && (hasNames || hasTypes || (header.length > 0 && holdsOnlyUtf8(header[0]!.type)))) skipByteOrderMark(this.input);
		reader.skipPrefix();
		let names: string[] = [];
		let typeNames: string[] = [];
		if (hasNames) names = reader.readNames();
		if (hasTypes) {
			reader.betweenRows();
			typeNames = reader.readTypes();
		}
		this.#hasHeader = hasNames || hasTypes;
		if (!this.#hasHeader && detect) [names, typeNames] = this.#detectHeader();
		const { fieldNames } = this.params;
		if (names.length > 0 && settings.withNamesUseHeader) this.#mapping = mappingOfNames(names, header, settings);
		else if (fieldNames && names.length === 0) {
			this.#mapping = mappingOfNames(fieldNames, header, { ...settings, skipUnknownFields: true });
		} else this.#mapping = mappingOfHeader(header);
		if (typeNames.length > 0 && settings.withTypesUseHeader) this.#checkTypes(typeNames, this.#mapping.columns);
	}

	/** Says which columns the fields are for, if something else than lines with names tells that. */
	protected useNames(names: readonly string[] | undefined): void {
		this.#mapping = names ? mappingOfNames(names, this.header, this.settings) : mappingOfHeader(this.header);
	}

	#checkTypes(typeNames: readonly string[], columns: readonly number[]): void {
		if (typeNames.length !== columns.length) {
			throw new DbError("INCORRECT_DATA", "The number of data types differs from the number of column names in input data");
		}
		columns.forEach((column, i) => {
			if (column < 0) return;
			const { name, type } = this.header[column]!;
			if (type.name !== typeNames[i]) throw new DbError("INCORRECT_DATA", `Type of '${name}' must be ${type.name}, not ${typeNames[i]}`);
		});
	}

	/** Looks if the first row has names of columns, and the second types. */
	#detectHeader(): [names: string[], types: string[]] {
		const { reader, input } = this;
		if (reader.atEnd()) {
			this.hasEnded = true;
			return [[], []];
		}
		let start = input.position;
		const first = reader.readPossibleHeader();
		const names = this.header.map(({ name }) => name);
		if (!isPartOf(first, names) && !isPartOf(names, first)) {
			this.#hadOneRow = reader.sawEndInFirstRow();
			input.position = start;
			return [[], []];
		}
		this.#hasHeader = true;
		if (reader.atEnd()) {
			this.hasEnded = true;
			return [first, []];
		}
		start = input.position;
		reader.betweenRows();
		const second = reader.readPossibleHeader();
		if (second.every(isTypeName)) return [first, second];
		input.position = start;
		return [first, []];
	}

	protected readRow(): boolean {
		const { reader, cells } = this;
		if (this.hasEnded || reader.atEnd()) {
			this.hasEnded = true;
			return false;
		}
		this.startOfRow();
		if (this.rowNumber !== 1 || this.#hasHeader) reader.betweenRows();
		reader.startRow();
		const { columns, absent } = this.#mapping!;
		const last = columns.length - 1;
		for (let i = 0; i <= last; i++) {
			const column = columns[i]!;
			const isLast = i === last;
			if (column < 0) reader.skipField(i, isLast);
			else if (!reader.readField(cells[column]!, isLast)) this.markMissing(column);
			if (!isLast) reader.betweenFields();
		}
		reader.endRow();
		for (const column of absent) {
			cells[column]!.builder.appendDefault();
			this.markMissing(column);
		}
		return true;
	}

	protected override explainAt(out: string[]): boolean {
		const { reader } = this;
		const { columns } = this.#mapping!;
		if (this.input.atEnd) {
			out.push("<End of stream>\n");
			return false;
		}
		if (!reader.explainEnd(out)) return false;
		if (this.rowNumber !== 1 && !reader.explainBetweenRows(out)) return false;
		if (!reader.explainRowStart(out)) return false;
		for (let i = 0; i < columns.length; i++) {
			if (!this.explainField(out, columns[i]!, i)) return false;
			if (i + 1 < columns.length && !reader.explainBetweenFields(out)) return false;
		}
		return reader.explainRowEnd(out);
	}

	protected override reread(cell: CellReader | undefined, position: number): void {
		const isLast = position + 1 === this.#mapping!.columns.length;
		if (cell) {
			this.reader.beforeField(cell);
			this.reader.readField(cell, isLast);
		} else this.reader.skipField(position, isLast);
	}

	protected override get isGone(): boolean {
		return this.#hadOneRow || this.reader.hasSeenEnd || super.isGone;
	}

	protected override isGarbage(byte: number): boolean {
		return this.reader.isGarbage(byte);
	}

	protected override beforeExplaining(): void {
		this.reader.beforeExplaining();
	}
}

/** Looks for text and stops behind it, or at the end if it is not there. */
export function skipBehind(input: ByteReader, text: string): void {
	for (const first = text.charCodeAt(0); !input.atEnd; ) {
		const at = input.bytes.indexOf(first, input.position);
		input.position = at < 0 || at > input.end ? input.end : at;
		if (input.atEnd) return;
		if (matchText(input, text)) return;
		input.position = at + 1;
	}
}
