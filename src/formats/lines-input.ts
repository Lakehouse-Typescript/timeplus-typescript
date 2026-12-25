import type { Header } from "../common/block.ts";
import { bytesToString, stringToBytes } from "../common/bstr.ts";
import { ByteReader } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { Regex } from "../common/regex/index.ts";
import type { FormatSettings } from "../serialization/index.ts";
import { inferField, JsonInference, unifyFieldTypes } from "../serialization/infer-type.ts";
import { expectByte, readEscaped, skipByteOrderMark, tryByte } from "../serialization/read-text.ts";
import { type DataType, isLowCardinality, isNullable } from "../types/index.ts";
import { type InputParams, RowInput } from "./input-format.ts";
import { defaultTypeOfRule, type FoundType, NamedSchemaReader, OrderedSchemaReader } from "./schema-reader.ts";
import { skipEscapedLine } from "./tsv-input.ts";

const tab = 9;
const lineFeed = 10;
const carriageReturn = 13;
const equalsSign = 61;
const backslash = 92;

const oneCharacterEscapes: Readonly<Record<string, string>> = {
	a: "\x07",
	b: "\b",
	e: "\x1b",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "\t",
	v: "\v",
	0: "\0",
};

/** Reads a name up to `=`, or up to the end of the field if it has no value. */
function readTskvName(input: ByteReader): { name: string; hasValue: boolean } {
	const { bytes, end, position: start } = input;
	let at = start;
	while (at < end) {
		const byte = bytes[at]!;
		if (byte === tab || byte === lineFeed || byte === equalsSign) break;
		at += byte === backslash ? 2 : 1;
	}
	if (at >= end) {
		input.position = end;
		if (at > end) throw new DbError("CANNOT_PARSE_ESCAPE_SEQUENCE", "Cannot parse escape sequence");
		throw new DbError("CANNOT_READ_ALL_DATA", "Unexpected end of stream while reading key name from TSKV format");
	}
	// Names have only escapes of one character.
	const name = bytesToString(bytes, start, at).replace(/\\([\s\S])/g, (_, char: string) => oneCharacterEscapes[char] ?? char);
	const hasValue = bytes[at] === equalsSign;
	input.position = at + (hasValue ? 1 : 0);
	return { name, hasValue };
}

function checkFieldWithoutValue(name: string): void {
	if (name !== "tskv") throw new DbError("INCORRECT_DATA", `Found field without value while parsing TSKV format: ${name}`);
}

/** Lines of `name=value` between tabs. */
export class TskvInput extends RowInput {
	readonly #places: ReadonlyMap<string, number>;
	readonly #seen: Uint8Array;
	/** The names in bytes with `=` behind them. */
	readonly #names: readonly Uint8Array[];
	/** The columns in the order of the row before, because most rows have the same fields. */
	readonly #order: number[] = [];

	constructor(header: Header, settings: FormatSettings, params: InputParams) {
		super(header, settings, params);
		this.#places = new Map(header.map(({ name }, i) => [name, i]));
		this.#seen = new Uint8Array(header.length);
		this.#names = header.map(({ name }) => stringToBytes(/[\\\t\n=]/.test(name) ? "" : `${name}=`));
	}

	protected override readPrefix(): void {
		skipByteOrderMark(this.input);
	}

	protected override get canSync(): boolean {
		return true;
	}

	protected override syncAfterError(): void {
		skipEscapedLine(this.input);
	}

	protected readRow(): boolean {
		const { input, cells } = this;
		const seen = this.#seen;
		if (input.atEnd) return false;
		seen.fill(0);
		if (!tryByte(input, lineFeed)) this.#readFields();
		for (let i = 0; i < cells.length; i++) {
			if (seen[i] !== 0) continue;
			cells[i]!.builder.appendDefault();
			this.markMissing(i);
		}
		return true;
	}

	/** Takes the name of the column that came at this place in the row before. */
	#takeUsualName(field: number): number | undefined {
		const column = this.#order[field];
		if (column === undefined) return undefined;
		const name = this.#names[column]!;
		const { bytes, end, position } = this.input;
		if (name.length === 0 || position + name.length > end) return undefined;
		for (let i = 0; i < name.length; i++) if (bytes[position + i] !== name[i]) return undefined;
		this.input.position = position + name.length;
		return column;
	}

	#readFields(): void {
		const { input, cells, settings } = this;
		for (let field = 0; ; field++) {
			const usual = this.#takeUsualName(field);
			const { name, hasValue } = usual === undefined ? readTskvName(input) : { name: cells[usual]!.name, hasValue: true };
			if (hasValue) {
				const column = usual ?? this.#places.get(name);
				if (column === undefined) {
					if (!settings.skipUnknownFields) {
						throw new DbError("INCORRECT_DATA", `Unknown field found while parsing TSKV format: ${name}`);
					}
					readEscaped(input);
				} else {
					if (this.#seen[column] !== 0) {
						throw new DbError("INCORRECT_DATA", `Duplicate field found while parsing TSKV format: ${name}`);
					}
					this.#seen[column] = 1;
					this.#order[field] = column;
					if (!cells[column]!.read("escaped", input, settings)) this.markMissing(column);
				}
			} else checkFieldWithoutValue(name);
			if (input.atEnd) {
				throw new DbError("CANNOT_READ_ALL_DATA", `Unexpected end of stream after field in TSKV format: ${name}`);
			}
			if (tryByte(input, tab)) continue;
			if (tryByte(input, lineFeed)) return;
			throw new DbError("CANNOT_PARSE_INPUT_ASSERTION_FAILED", `Found garbage after field in TSKV format: ${name}`);
		}
	}
}

export class TskvSchemaReader extends NamedSchemaReader {
	#isFirst = true;

	constructor(settings: FormatSettings) {
		super(settings, defaultTypeOfRule("Escaped"));
	}

	protected rowFields(): readonly { readonly name: string; readonly type: FoundType }[] | undefined {
		const { input, settings } = this;
		if (this.#isFirst) skipByteOrderMark(input);
		this.#isFirst = false;
		if (input.atEnd) return undefined;
		if (tryByte(input, lineFeed)) return [];
		const found: { name: string; type: FoundType }[] = [];
		do {
			const { name, hasValue } = readTskvName(input);
			if (hasValue) {
				const value = stringToBytes(readEscaped(input)!.toString());
				found.push({ name, type: inferField(value, settings, "Escaped") });
			} else checkFieldWithoutValue(name);
		} while (tryByte(input, tab));
		expectByte(input, lineFeed);
		return found;
	}
}

/** Each line is one value. */
export class LineAsStringInput extends RowInput {
	constructor(header: Header, settings: FormatSettings, params: InputParams) {
		super(header, settings, params);
		if (header.length > 1 || header[0]!.type.id !== "string") {
			throw new DbError("INCORRECT_QUERY", "This input format is only suitable for streams with a single column of type string.");
		}
	}

	protected readRow(): boolean {
		const { input } = this;
		if (input.atEnd) return false;
		const { bytes, end, position } = input;
		const found = bytes.indexOf(lineFeed, position);
		// Proton takes the last byte away even if it is no line end.
		const last = found < 0 || found >= end ? end - 1 : found;
		this.cells[0]!.builder.append(bytesToString(bytes, position, last));
		input.position = last + 1;
		return true;
	}
}

/** All data are one value. */
export class RawBlobInput extends RowInput {
	constructor(header: Header, settings: FormatSettings, params: InputParams) {
		super(header, settings, params);
		const only = "This input format is only suitable for streams with a single column of type String but the";
		if (header.length > 1) throw new DbError("BAD_ARGUMENTS", `${only} number of columns is ${header.length}`);
		const { type } = header[0]!;
		const plain = isLowCardinality(type) ? type.nested : type;
		if ((isNullable(plain) ? plain.nested : plain).id !== "string") {
			throw new DbError("BAD_ARGUMENTS", `${only} column type is ${type.name}`);
		}
	}

	protected readRow(): boolean {
		const { input } = this;
		if (input.atEnd) return false;
		this.cells[0]!.builder.append(bytesToString(input.bytes, input.position, input.end));
		input.position = input.end;
		return false;
	}
}

/** Finds the groups of an expression in lines. */
class LineMatcher {
	readonly fields: number;
	readonly #regex: Regex;
	readonly #slots: Int32Array;
	readonly #skipsUnmatched: boolean;

	constructor(settings: FormatSettings) {
		const { pattern, skipUnmatched } = settings.regexp;
		this.#regex = new Regex(`^(?:${pattern})\\z`);
		this.fields = this.#regex.groups;
		this.#slots = new Int32Array(2 * (this.fields + 1));
		this.#skipsUnmatched = skipUnmatched;
	}

	/** Takes a line; gives false if it does not match and may be skipped. */
	take(input: ByteReader): boolean {
		const { bytes, end, position: start } = input;
		const found = bytes.indexOf(lineFeed, start);
		const lineEnd = found < 0 || found >= end ? end : found;
		const textEnd = lineEnd > start && bytes[lineEnd - 1] === carriageReturn ? lineEnd - 1 : lineEnd;
		const matches = this.#regex.find(bytes, start, textEnd, start, this.#slots);
		if (!matches && !this.#skipsUnmatched) {
			throw new DbError("INCORRECT_DATA", `Line "${bytesToString(bytes, start, textEnd)}" doesn't match the regexp.`);
		}
		input.position = Math.min(lineEnd + 1, end);
		if (!matches) this.#slots.fill(0);
		return matches;
	}

	/** The text of a group; groups that took no part are empty. */
	field(input: ByteReader, index: number): ByteReader {
		const start = Math.max(this.#slots[2 * index + 2]!, 0);
		return new ByteReader(input.bytes, start, Math.max(this.#slots[2 * index + 3]!, start));
	}
}

/** Lines whose fields are the groups of a regular expression. */
export class RegexpInput extends RowInput {
	readonly #matcher: LineMatcher;

	constructor(header: Header, settings: FormatSettings, params: InputParams) {
		super(header, settings, params);
		this.#matcher = new LineMatcher(settings);
	}

	protected readRow(): boolean {
		const { input, cells, settings } = this;
		if (input.atEnd) return false;
		if (!this.#matcher.take(input)) return true;
		if (this.#matcher.fields !== cells.length) {
			throw new DbError("INCORRECT_DATA", "The number of matched fields in line doesn't match the number of columns.");
		}
		for (let i = 0; i < cells.length; i++) {
			const cell = cells[i]!;
			try {
				if (!cell.readByRule(settings.regexp.escapingRule, this.#matcher.field(input, i), settings)) this.markMissing(i);
			} catch (error) {
				if (error instanceof DbError) error.addMessage(`(while reading the value of column ${cell.name})`);
				throw error;
			}
		}
		return true;
	}
}

export class RegexpSchemaReader extends OrderedSchemaReader {
	readonly #matcher: LineMatcher;
	readonly #info = new JsonInference();

	constructor(settings: FormatSettings) {
		super(settings, defaultTypeOfRule(settings.regexp.escapingRule));
		this.#matcher = new LineMatcher(settings);
	}

	protected rowTypes(): FoundType[] {
		const { input, settings } = this;
		if (input.atEnd) return [];
		this.#matcher.take(input);
		return Array.from({ length: this.#matcher.fields }, (_, i) => {
			const { bytes, position, end } = this.#matcher.field(input, i);
			return inferField(bytes.slice(position, end), settings, settings.regexp.escapingRule, this.#info);
		});
	}

	protected override unify(pair: DataType[]): void {
		unifyFieldTypes(pair, this.settings, this.settings.regexp.escapingRule, this.#info);
	}
}
