import { type Column, ColumnArray, ColumnNullable, ColumnVector, ColumnWide } from "../columns/index.ts";
import { Block, type Header } from "../common/block.ts";
import { stringToBytes } from "../common/bstr.ts";
import { ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { encodeDataType } from "../serialization/binary-types.ts";
import {
	type CellSerialization,
	type FormatSettings,
	getSerialization,
	type Serialization,
	type TextMode,
} from "../serialization/index.ts";
import { writeCsvString, writeEscaped, writeTskvName, writeXmlText } from "../serialization/write-text.ts";
import { type DataType, isDecimal, removeNullable } from "../types/index.ts";
import { modeOfRule, writeStringByRule } from "./escaping-rules.ts";
import { withoutLowCardinality } from "./low-cardinality.ts";
import { NativeWriter } from "./native.ts";
import { fullColumns, mayBreakUtf8, OutputFormat, RowOutputFormat } from "./output-format.ts";
import { alignsRight } from "./pretty-output.ts";
import { textWidth } from "./utf8.ts";

/** Which lines stand in front of the rows. */
export interface HeaderLines {
	readonly names: boolean;
	readonly types: boolean;
}

/** Names of types in ClickHouse where they are not those of Proton in other letters. */
const clickhouseNames: Readonly<Record<string, string>> = {
	void: "Void",
	bool: "Bool",
	json: "JSON",
	fixed_string: "FixedString",
	datetime: "DateTime",
	datetime64: "DateTime64",
	uuid: "UUID",
	ipv4: "IPv4",
	ipv6: "IPv6",
	low_cardinality: "LowCardinality",
	multipolygon: "MultiPolygon",
};
const sameNames =
	/^(int(8|16|32|64|128|256)|float(32|64)|string|date|date32|array|nullable|tuple|enum|enum8|enum16|decimal(32|64|128|256)?|map|point|ring|polygon)$/;

/** The name of a type as ClickHouse writes it. */
export function clickhouseTypeName(name: string): string {
	return name.replace(/[A-Za-z0-9_]+/g, (word) => {
		if (Object.hasOwn(clickhouseNames, word)) return clickhouseNames[word]!;
		if (sameNames.test(word)) return word[0]!.toUpperCase() + word.slice(1);
		return /^uint(8|16|32|64|128|256)$/.test(word) ? `UInt${word.slice(4)}` : word;
	});
}

/** `TabSeparated` and `TabSeparatedRaw`. */
export class TabSeparatedOutput extends RowOutputFormat {
	override readonly contentType: string = "text/tab-separated-values; charset=UTF-8";
	readonly #lines: HeaderLines;
	readonly #mode: TextMode;
	readonly #lineEnd: string;

	constructor(header: Header, settings: FormatSettings, lines: HeaderLines, isRaw = false) {
		super(header, settings);
		this.#lines = lines;
		this.#mode = isRaw ? "raw" : "escaped";
		this.#lineEnd = settings.tsv.crlf ? "\r\n" : "\n";
		this.layout = {
			mode: this.#mode,
			before: header.map((_, i) => stringToBytes(i === 0 ? "" : "\t")),
			rowEnd: stringToBytes(""),
			betweenRows: stringToBytes(this.#lineEnd),
		};
	}

	#writeLine(values: readonly string[]): void {
		values.forEach((value, i) => {
			if (i > 0) this.output.u8(9);
			if (this.#mode === "raw") this.output.text(value);
			else writeEscaped(this.output, stringToBytes(value));
		});
		this.betweenRows();
	}

	protected override writePrefix(): void {
		if (this.#lines.names) this.#writeLine(this.header.map(({ name }) => name));
		if (this.#lines.types) {
			this.#writeLine(this.types.map(({ name }) => (this.settings.clickhouseCompatible ? clickhouseTypeName(name) : name)));
		}
	}

	protected writeField(serialization: CellSerialization, column: Column, row: number): void {
		serialization.writeText(this.#mode, column, row, this.output, this.settings);
	}

	protected override fieldDelimiter(): void {
		this.output.u8(9);
	}

	protected override betweenRows(): void {
		this.output.text(this.#lineEnd);
	}

	protected override writeSuffix(): void {
		if (this.hasRows) this.betweenRows();
	}

	protected override beforeTotals(): void {
		this.betweenRows();
	}

	protected override afterTotals(): void {
		this.betweenRows();
	}

	protected override beforeExtremes(): void {
		this.betweenRows();
	}

	protected override afterExtremes(): void {
		this.betweenRows();
	}
}

/** `TSKV`: every value has the name of its column in front of it. */
export class TskvOutput extends TabSeparatedOutput {
	readonly #names: readonly Uint8Array[];

	constructor(header: Header, settings: FormatSettings) {
		super(header, settings, { names: false, types: false });
		this.#names = header.map(({ name }) => {
			const output = new ByteWriter();
			writeTskvName(output, stringToBytes(name));
			return output.copy();
		});
		this.layout = undefined;
	}

	protected override writeField(serialization: CellSerialization, column: Column, row: number): void {
		this.output.append(this.#names[this.field]!);
		super.writeField(serialization, column, row);
	}

	protected override betweenRows(): void {
		this.output.u8(10);
	}
}

export class CsvOutput extends RowOutputFormat {
	override readonly contentType: string;
	readonly #lines: HeaderLines;
	readonly #lineEnd: string;

	constructor(header: Header, settings: FormatSettings, lines: HeaderLines) {
		super(header, settings);
		this.#lines = lines;
		this.#lineEnd = settings.csv.crlf ? "\r\n" : "\n";
		this.layout = {
			mode: "csv",
			before: header.map((_, i) => (i === 0 ? new Uint8Array(0) : Uint8Array.of(settings.csv.delimiter))),
			rowEnd: stringToBytes(""),
			betweenRows: stringToBytes(this.#lineEnd),
		};
		this.contentType = `text/csv; charset=UTF-8; header=${lines.names ? "present" : "absent"}`;
	}

	#writeLine(values: readonly string[]): void {
		values.forEach((value, i) => {
			if (i > 0) this.fieldDelimiter();
			writeCsvString(this.output, stringToBytes(value));
		});
		this.betweenRows();
	}

	protected override writePrefix(): void {
		if (this.#lines.names) this.#writeLine(this.header.map(({ name }) => name));
		if (this.#lines.types) this.#writeLine(this.types.map(({ name }) => name));
	}

	protected writeField(serialization: CellSerialization, column: Column, row: number): void {
		serialization.writeText("csv", column, row, this.output, this.settings);
	}

	protected override fieldDelimiter(): void {
		this.output.u8(this.settings.csv.delimiter);
	}

	protected override betweenRows(): void {
		this.output.text(this.#lineEnd);
	}

	protected override writeSuffix(): void {
		if (this.hasRows) this.betweenRows();
	}

	protected override beforeTotals(): void {
		this.betweenRows();
	}

	protected override afterTotals(): void {
		this.betweenRows();
	}

	protected override beforeExtremes(): void {
		this.betweenRows();
	}

	protected override afterExtremes(): void {
		this.betweenRows();
	}
}

/** `CustomSeparated`: what stands between values and rows is a matter of settings. */
export class CustomSeparatedOutput extends RowOutputFormat {
	readonly #lines: HeaderLines;

	constructor(header: Header, settings: FormatSettings, lines: HeaderLines) {
		super(header, settings);
		this.#lines = lines;
	}

	#writeLine(values: readonly string[]): void {
		this.rowStart();
		values.forEach((value, i) => {
			if (i > 0) this.fieldDelimiter();
			writeStringByRule(this.output, value, this.settings.custom.escapingRule, this.settings);
		});
		this.rowEnd();
		this.betweenRows();
	}

	protected override writePrefix(): void {
		this.output.text(this.settings.custom.resultBefore);
		if (this.#lines.names) this.#writeLine(this.header.map(({ name }) => name));
		if (this.#lines.types) this.#writeLine(this.types.map(({ name }) => name));
	}

	protected override writeSuffix(): void {
		this.output.text(this.settings.custom.resultAfter);
	}

	protected writeField(serialization: CellSerialization, column: Column, row: number): void {
		serialization.writeText(modeOfRule(this.settings.custom.escapingRule), column, row, this.output, this.settings);
	}

	protected override rowStart(): void {
		this.output.text(this.settings.custom.rowBefore);
	}

	protected override fieldDelimiter(): void {
		this.output.text(this.settings.custom.fieldDelimiter);
	}

	protected override rowEnd(): void {
		this.output.text(this.settings.custom.rowAfter);
	}

	protected override betweenRows(): void {
		this.output.text(this.settings.custom.rowBetween);
	}
}

export class ValuesOutput extends RowOutputFormat {
	constructor(header: Header, settings: FormatSettings) {
		super(header, settings);
		this.layout = {
			mode: "quoted",
			before: header.map((_, i) => stringToBytes(i === 0 ? "(" : ",")),
			rowEnd: stringToBytes(")"),
			betweenRows: stringToBytes(","),
		};
	}

	protected writeField(serialization: CellSerialization, column: Column, row: number): void {
		serialization.writeText("quoted", column, row, this.output, this.settings);
	}

	protected override fieldDelimiter(): void {
		this.output.u8(44);
	}

	protected override rowStart(): void {
		this.output.u8(40);
	}

	protected override rowEnd(): void {
		this.output.u8(41);
	}

	protected override betweenRows(): void {
		this.output.u8(44);
	}
}

/** `Null` writes nothing. */
export class NullOutput extends OutputFormat {
	protected writeBlock(): void {}
}

/** `RawBLOB`: the bytes of the values and nothing else. */
export class RawBlobOutput extends RowOutputFormat {
	protected writeField(_serialization: CellSerialization, column: Column, row: number): void {
		this.#writeRaw(column, row, this.types[this.field]!);
	}

	#writeRaw(column: Column, row: number, type: DataType): void {
		const refuse = (more = ""): never => {
			throw new DbError("NOT_IMPLEMENTED", `Method getDataAt is not supported for ${type.name}${more}`);
		};
		if (column instanceof ColumnNullable) {
			if (column.isNullAt(row)) refuse(" in case if value is NULL");
			this.#writeRaw(column.nested, row, removeNullable(type));
		} else if (column instanceof ColumnVector || column instanceof ColumnWide) this.#writeNumbers(column, row, row + 1);
		else if (column instanceof ColumnArray && (column.data instanceof ColumnVector || column.data instanceof ColumnWide)) {
			this.#writeNumbers(column.data, column.offsets[row]!, column.offsets[row + 1]!);
		} else {
			const value = column.get(row);
			if (typeof value === "string") this.output.text(value);
			else refuse();
		}
	}

	#writeNumbers({ data, size: rows }: ColumnVector | ColumnWide, start: number, end: number): void {
		const size = rows === 0 ? 0 : data.byteLength / rows;
		this.output.append(new Uint8Array(data.buffer, data.byteOffset + start * size, (end - start) * size));
	}
}

export class RowBinaryOutput extends RowOutputFormat {
	override readonly contentType: string = "application/octet-stream";
	readonly #lines: HeaderLines;

	constructor(header: Header, settings: FormatSettings, lines: HeaderLines) {
		super(header, settings);
		this.#lines = lines;
		const nothing = new Uint8Array(0);
		this.layout = { mode: "binary", before: header.map(() => nothing), rowEnd: nothing, betweenRows: nothing };
	}

	protected override writePrefix(): void {
		if (this.#lines.names || this.#lines.types) this.output.varUInt(this.header.length);
		if (this.#lines.names) for (const { name } of this.header) this.output.string(name);
		if (!this.#lines.types) return;
		for (const type of this.types) {
			if (this.settings.binary.encodeTypes) encodeDataType(type, this.output);
			else this.output.string(type.name);
		}
	}

	protected writeField(serialization: CellSerialization, column: Column, row: number): void {
		serialization.writeBinary(column, row, this.output, this.settings);
	}
}

const horizontalLine = "\xe2\x94\x80";

/** `Vertical`: each value on a line of its own. */
export class VerticalOutput extends RowOutputFormat {
	readonly #names: readonly string[];
	#row = 0;

	constructor(header: Header, settings: FormatSettings) {
		super(header, settings);
		const widths = header.map(({ name }) => textWidth(stringToBytes(name)));
		const most = Math.max(0, ...widths);
		this.#names = header.map(({ name }, i) => `${name}: ${" ".repeat(most - widths[i]!)}`);
	}

	override reset(): void {
		super.reset();
		this.#row = 0;
	}

	get #isOver(): boolean {
		return this.#row > this.settings.pretty.maxRows;
	}

	protected writeField(serialization: CellSerialization, column: Column, row: number): void {
		if (this.#isOver) return;
		this.output.text(this.#names[this.field]!);
		serialization.writeText("plain", column, row, this.output, this.settings);
		this.output.u8(10);
	}

	protected override rowStart(): void {
		this.#row++;
		if (this.#isOver) return;
		const width = Math.trunc(Math.log10(this.#row + 1)) + 6;
		this.output.text(`Row ${this.#row}:\n${horizontalLine.repeat(width)}\n`);
	}

	protected override betweenRows(): void {
		if (!this.#isOver) this.output.u8(10);
	}

	protected override writeSuffix(): void {
		if (this.#isOver) this.output.text(`Showed first ${this.settings.pretty.maxRows}.\n`);
	}

	protected override beforeTotals(): void {
		this.output.text("\n\n");
	}

	protected override beforeExtremes(): void {
		this.output.text(this.totalsWritten ? "\n" : "\n\n");
	}

	#writeSpecial(title: string, columns: readonly Column[], row: number): void {
		this.#row = 0;
		this.output.text(`${title}:\n${horizontalLine.repeat(title.length + 1)}\n`);
		for (this.field = 0; this.field < columns.length; this.field++) {
			this.writeField(this.serializations[this.field]!, columns[this.field]!, row);
		}
	}

	protected override writeTotalsRow(columns: readonly Column[], row: number): void {
		this.#writeSpecial("Totals", columns, row);
	}

	protected override writeExtreme(name: "min" | "max", columns: readonly Column[], row: number): void {
		this.#writeSpecial(name === "min" ? "Min" : "Max", columns, row);
	}
}

export class MarkdownOutput extends RowOutputFormat {
	protected override writePrefix(): void {
		this.output.text("| ");
		this.header.forEach(({ name }, i) => {
			if (i > 0) this.output.text(" | ");
			writeEscaped(this.output, stringToBytes(name));
		});
		this.output.text(this.header.length > 0 ? " |\n|" : "\n|");
		for (const type of this.types) this.output.text(alignsRight(type) ? "-:|" : ":-|");
		this.output.u8(10);
	}

	protected writeField(serialization: CellSerialization, column: Column, row: number): void {
		serialization.writeText("escaped", column, row, this.output, this.settings);
	}

	protected override rowStart(): void {
		this.output.text("| ");
	}

	protected override fieldDelimiter(): void {
		this.output.text(" | ");
	}

	protected override rowEnd(): void {
		this.output.text(" |");
	}

	protected override betweenRows(): void {
		this.output.u8(10);
	}

	protected override writeSuffix(): void {
		if (this.hasRows) this.output.u8(10);
	}
}

export class XmlOutput extends RowOutputFormat {
	override readonly contentType: string = "application/xml; charset=UTF-8";
	readonly #tags: readonly string[];
	#rows = 0;

	constructor(header: Header, settings: FormatSettings) {
		super(header, settings);
		this.#tags = header.map(({ name }) => (/^([a-zA-Z_.-][a-zA-Z0-9_.-]*)?$/.test(name) ? name : "field"));
		this.checksUtf8 = mayBreakUtf8(header);
		this.undoesFailedRows = settings.xml.validOutputOnException;
	}

	override get showsExceptions(): boolean {
		return true;
	}

	override reset(): void {
		super.reset();
		this.#rows = 0;
	}

	#element(tag: string, text: string): void {
		this.output.text(`<${tag}>`);
		writeXmlText(this.output, stringToBytes(text));
		this.output.text(`</${tag}>\n`);
	}

	protected override writePrefix(): void {
		this.output.text("<?xml version='1.0' encoding='UTF-8' ?>\n<result>\n\t<meta>\n\t\t<columns>\n");
		for (const { name, type } of this.header) {
			this.output.text("\t\t\t<column>\n\t\t\t\t");
			this.#element("name", name);
			this.output.text("\t\t\t\t");
			this.#element("type", type.name);
			this.output.text("\t\t\t</column>\n");
		}
		this.output.text("\t\t</columns>\n\t</meta>\n\t<data>\n");
	}

	protected writeField(serialization: CellSerialization, column: Column, row: number): void {
		const tag = this.#tags[this.field]!;
		this.output.text(`\t\t\t<${tag}>`);
		serialization.writeText("xml", column, row, this.output, this.settings);
		this.output.text(`</${tag}>\n`);
	}

	protected override rowStart(): void {
		this.output.text("\t\t<row>\n");
	}

	protected override rowEnd(): void {
		this.output.text("\t\t</row>");
		this.#rows++;
	}

	protected override betweenRows(): void {
		this.output.u8(10);
	}

	protected override writeSuffix(): void {
		this.output.text("\n\t</data>\n");
	}

	protected override writeTotalsRow(columns: readonly Column[], row: number): void {
		this.output.text("\t<totals>\n");
		columns.forEach((column, i) => {
			const tag = this.#tags[i]!;
			this.output.text(`\t\t<${tag}>`);
			this.serializations[i]!.writeText("xml", column, row, this.output, this.settings);
			this.output.text(`</${tag}>\n`);
		});
		this.output.text("\t</totals>\n");
	}

	protected override beforeExtremes(): void {
		this.output.text("\t<extremes>\n");
	}

	protected override writeExtreme(name: "min" | "max", columns: readonly Column[], row: number): void {
		this.output.text(`\t\t<${name}>\n`);
		for (this.field = 0; this.field < columns.length; this.field++) {
			this.writeField(this.serializations[this.field]!, columns[this.field]!, row);
		}
		this.output.text(`\t\t</${name}>`);
	}

	protected override afterExtremes(): void {
		this.output.text("\n\t</extremes>\n");
	}

	protected override writeEnd(): void {
		this.output.text(`\t<rows>${this.#rows}</rows>\n`);
		if (this.rowsBeforeLimit !== undefined) {
			this.output.text(`\t<rows_before_limit_at_least>${this.rowsBeforeLimit}</rows_before_limit_at_least>\n`);
		}
		if (this.exception !== "") {
			this.output.u8(9);
			this.#element("exception", this.exception);
		} else if (this.settings.writeStatistics) {
			this.output.text(
				`\t<statistics>\n\t\t<elapsed>${this.elapsed}</elapsed>\n\t\t<rows_read>${this.progress.readRows}</rows_read>\n` +
					`\t\t<bytes_read>${this.progress.readBytes}</bytes_read>\n\t</statistics>\n`,
			);
		}
		this.output.text("</result>\n");
	}
}

/** `ODBCDriver2`: each value as text with its length in front. */
export class OdbcOutput extends RowOutputFormat {
	override readonly contentType: string = "application/octet-stream";
	readonly #text = new ByteWriter();

	override get writesRows(): boolean {
		return false;
	}

	#writeStrings(values: readonly string[]): void {
		this.output.i32(values.length);
		for (const value of values) {
			this.output.i32(value.length);
			this.output.text(value);
		}
	}

	protected override writePrefix(): void {
		this.output.i32(2);
		this.#writeStrings(["name", ...this.header.map(({ name }) => name)]);
		this.#writeStrings(["type", ...this.types.map((type) => withoutLowCardinality(type).name)]);
	}

	protected writeField(serialization: CellSerialization, column: Column, row: number): void {
		if (column.isNullAt(row)) {
			this.output.i32(-1);
			return;
		}
		this.#text.clear();
		serialization.writeText("plain", column, row, this.#text, this.settings);
		this.output.i32(this.#text.length);
		this.output.append(this.#text.view());
	}

	protected override writeExtremes(): void {}
}

/** Numbers and sizes of types in PostgreSQL; everything else goes as `varchar`. */
const postgresTypes: Readonly<Record<string, readonly [oid: number, size: number]>> = {
	int8: [18, 1],
	uint8: [21, 2],
	bool: [21, 2],
	int16: [21, 2],
	uint16: [23, 4],
	int32: [23, 4],
	uint32: [20, 8],
	int64: [20, 8],
	float32: [700, 4],
	float64: [701, 8],
	date: [1082, 4],
	uuid: [2950, 16],
};
const postgresText = [1043, -1] as const;
const postgresNumeric = [1700, -1] as const;

function postgresType(type: DataType): readonly [oid: number, size: number] {
	if (isDecimal(type) && type.precision <= 38) return postgresNumeric;
	return postgresTypes[type.id] ?? postgresText;
}

/** `PostgreSQLWire`: messages of the protocol of PostgreSQL. */
export class PostgresOutput extends OutputFormat {
	readonly #serializations: readonly Serialization[];

	constructor(header: Header, settings: FormatSettings) {
		super(header, settings);
		this.#serializations = header.map(({ type }) => getSerialization(type));
	}

	#i16(value: number): void {
		this.output.u8(value >> 8);
		this.output.u8(value);
	}

	#i32(value: number): void {
		this.#i16(value >> 16);
		this.#i16(value);
	}

	/** Writes a message with a letter and its size in front. */
	#message(letter: string, write: () => void): void {
		const { output } = this;
		output.text(letter);
		const start = output.length;
		this.#i32(0);
		write();
		this.#patch(start, output.length - start);
	}

	#patch(position: number, size: number): void {
		new DataView(this.output.bytes.buffer).setInt32(position, size);
	}

	protected override writePrefix(): void {
		if (this.header.length === 0) return;
		this.#message("T", () => {
			this.#i16(this.header.length);
			for (const { name, type } of this.header) {
				const [oid, size] = postgresType(type);
				this.output.text(`${name}\0`);
				this.#i32(0);
				this.#i16(0);
				this.#i32(oid);
				this.#i16(size);
				this.#i32(-1);
				this.#i16(0);
			}
		});
	}

	protected writeBlock(block: Block): void {
		const columns = fullColumns(block);
		for (let row = 0; row < block.rows; row++) {
			this.#message("D", () => {
				this.#i16(columns.length);
				columns.forEach((column, i) => {
					const start = this.output.length;
					this.#i32(-1);
					if (column.isNullAt(row)) return;
					this.#serializations[i]!.writeText("plain", column, row, this.output, this.settings);
					this.#patch(start, this.output.length - start - 4);
				});
			});
		}
	}
}

export class NativeOutput extends OutputFormat {
	override readonly contentType: string = "application/octet-stream";
	readonly #writer: NativeWriter;

	constructor(header: Header, settings: FormatSettings) {
		super(header, settings);
		this.#writer = new NativeWriter(this.output, settings.clientRevision, settings);
	}

	/** Names and types come with every block, so that one without rows tells them. */
	override start(): void {
		this.#writer.write(Block.empty(this.header));
	}

	protected writeBlock(block: Block): void {
		if (block.rows > 0) this.#writer.write(block);
	}
}
