import type { Column } from "../columns/index.ts";
import type { Block, Header } from "../common/block.ts";
import { stringToBytes } from "../common/bstr.ts";
import { ByteWriter } from "../common/bytes.ts";
import { joinBytes } from "../common/compression/index.ts";
import { DbError } from "../common/errors.ts";
import {
	type CellSerialization,
	changeFormatSettings,
	type FormatSettings,
	getSerialization,
	type Serialization,
} from "../serialization/index.ts";
import { writeJsonString } from "../serialization/write-text.ts";
import { isStringOrFixedString } from "../types/index.ts";
import { fullColumns, joinBlocks, mayBreakUtf8, OutputFormat, type Progress, type RowLayout, RowOutputFormat } from "./output-format.ts";
import type { HeaderLines } from "./text-output.ts";
import { writeValidUtf8 } from "./utf8.ts";

/** Text as a string of JSON, in quotes. */
function jsonString(text: string, settings: FormatSettings, validates = false): string {
	const output = new ByteWriter(text.length + 16);
	let bytes = stringToBytes(text);
	if (validates) {
		const valid = new ByteWriter(text.length + 16);
		writeValidUtf8(valid, bytes);
		bytes = valid.copy();
	}
	writeJsonString(output, bytes, 0, bytes.length, settings.json.escapeSlashes);
	return output.toString();
}

const tabs = (count: number): string => "\t".repeat(count);

/** `"meta"` with names and types of the columns; the names have their quotes already. */
function writeMetadata(output: ByteWriter, header: Header, names: readonly string[], settings: FormatSettings): void {
	const columns = header.map(({ type }, i) => `\t\t{\n\t\t\t"name": ${names[i]},\n\t\t\t"type": ${jsonString(type.name, settings)}\n\t\t}`);
	output.text(`\t"meta":\n\t[\n${columns.join(",\n")}\n\t]`);
}

/** Writes values, turned into strings if the format wants that. */
class ValueWriter {
	readonly #settings: FormatSettings;
	readonly #asStrings: boolean;
	readonly #text = new ByteWriter();

	constructor(settings: FormatSettings, asStrings: boolean) {
		this.#settings = settings;
		this.#asStrings = asStrings;
	}

	/** `indent` is given for formats that put parts of values on lines of their own. */
	write(output: ByteWriter, serialization: CellSerialization, column: Column, row: number, indent = -1): void {
		if (this.#asStrings) {
			const text = this.#text;
			text.clear();
			serialization.writeText("plain", column, row, text, this.#settings);
			writeJsonString(output, text.bytes, 0, text.length, this.#settings.json.escapeSlashes);
		} else if (indent >= 0) serialization.writeJsonPretty(column, row, output, this.#settings, indent);
		else serialization.writeText("json", column, row, output, this.#settings);
	}
}

/** What `JSON…` formats write at the end. */
interface Summary {
	readonly rows: number;
	readonly rowsBeforeLimit: number | undefined;
	readonly elapsed: number;
	readonly progress: Progress;
	readonly hasStatistics: boolean;
}

function writeSummary(output: ByteWriter, { rows, rowsBeforeLimit, elapsed, progress, hasStatistics }: Summary): void {
	output.text(`,\n\n\t"rows": ${rows}`);
	if (rowsBeforeLimit !== undefined) output.text(`,\n\n\t"rows_before_limit_at_least": ${rowsBeforeLimit}`);
	if (!hasStatistics) return;
	output.text(
		`,\n\n\t"statistics":\n\t{\n\t\t"elapsed": ${elapsed},\n\t\t"rows_read": ${progress.readRows},\n` +
			`\t\t"bytes_read": ${progress.readBytes}\n\t}`,
	);
}

/** `JSON` and `JSONStrings`. */
export class JsonOutput extends RowOutputFormat {
	override readonly contentType: string = "application/json; charset=UTF-8";
	/** Names as strings of JSON. */
	protected readonly names: readonly string[];
	protected readonly values: ValueWriter;

	constructor(header: Header, settings: FormatSettings, asStrings: boolean) {
		super(header, changeFormatSettings(settings, { json: { prettyIndent: "\t" } }));
		this.names = header.map(({ name }) => jsonString(name, settings, true));
		this.values = new ValueWriter(this.settings, asStrings);
		this.checksUtf8 = mayBreakUtf8(header);
		this.undoesFailedRows = settings.json.validOutputOnException;
		if (!asStrings) this.layout = this.rowLayout();
	}

	protected rowLayout(): RowLayout {
		return {
			mode: "json",
			...(this.settings.json.prettyPrint && { indent: 3 }),
			before: this.names.map((name, i) => stringToBytes(`${i === 0 ? "\t\t{\n" : ",\n"}\t\t\t${name}: `)),
			rowEnd: stringToBytes("\n\t\t}"),
			betweenRows: stringToBytes(",\n"),
		};
	}

	override get showsExceptions(): boolean {
		return true;
	}

	protected override writePrefix(): void {
		this.output.text("{\n");
		writeMetadata(this.output, this.header, this.names, this.settings);
		this.output.text(',\n\n\t"data":\n\t[\n');
	}

	protected writeField(serialization: CellSerialization, column: Column, row: number, indent = 3): void {
		this.output.text(`${tabs(indent)}${this.names[this.field]}: `);
		this.values.write(this.output, serialization, column, row, this.settings.json.prettyPrint ? indent : -1);
	}

	protected override fieldDelimiter(): void {
		this.output.text(",\n");
	}

	protected override rowStart(): void {
		this.output.text("\t\t{\n");
	}

	protected override rowEnd(): void {
		this.output.text("\n\t\t}");
	}

	protected override betweenRows(): void {
		this.output.text(",\n");
	}

	protected override writeSuffix(): void {
		this.output.text("\n\t]");
	}

	#writeObject(title: string, columns: readonly Column[], row: number, indent: number): void {
		this.output.text(`${tabs(indent)}"${title}":\n${tabs(indent)}{\n`);
		columns.forEach((column, i) => {
			if (i > 0) this.output.text(",\n");
			this.output.text(`${tabs(indent + 1)}${this.names[i]}: `);
			this.values.write(this.output, this.serializations[i]!, column, row);
		});
		this.output.text(`\n${tabs(indent)}}`);
	}

	protected override writeTotalsRow(columns: readonly Column[], row: number): void {
		this.output.text(",\n\n");
		this.#writeObject("totals", columns, row, 1);
	}

	protected override beforeExtremes(): void {
		this.output.text(',\n\n\t"extremes":\n\t{\n');
	}

	protected override writeExtreme(name: "min" | "max", columns: readonly Column[], row: number): void {
		this.#writeObject(name, columns, row, 2);
	}

	protected override afterExtremes(): void {
		this.output.text("\n\t}");
	}

	protected override writeEnd(): void {
		writeSummary(this.output, {
			rows: this.rowCount,
			rowsBeforeLimit: this.rowsBeforeLimit,
			elapsed: this.elapsed,
			progress: this.progress,
			hasStatistics: this.settings.writeStatistics && this.exception === "",
		});
		if (this.exception !== "") this.output.text(`,\n\n\t"exception": ${jsonString(this.exception, this.settings)}`);
		this.output.text("\n}\n");
	}
}

/** `JSONCompact` and `JSONCompactStrings`: rows are arrays. */
export class JsonCompactOutput extends JsonOutput {
	protected override rowLayout(): RowLayout {
		return {
			mode: "json",
			before: this.names.map((_, i) => stringToBytes(i === 0 ? "\t\t[" : ", ")),
			rowEnd: stringToBytes("]"),
			betweenRows: stringToBytes(",\n"),
		};
	}

	protected override writeField(serialization: CellSerialization, column: Column, row: number): void {
		this.values.write(this.output, serialization, column, row);
	}

	protected override fieldDelimiter(): void {
		this.output.text(", ");
	}

	protected override rowStart(): void {
		this.output.text("\t\t[");
	}

	protected override rowEnd(): void {
		this.output.u8(93);
	}

	#writeArray(title: string, columns: readonly Column[], row: number, indent: number): void {
		this.output.text(`${tabs(indent)}"${title}": [`);
		columns.forEach((column, i) => {
			if (i > 0) this.output.text(", ");
			this.values.write(this.output, this.serializations[i]!, column, row);
		});
		this.output.u8(93);
	}

	protected override writeTotalsRow(columns: readonly Column[], row: number): void {
		this.output.text(",\n\n");
		this.#writeArray("totals", columns, row, 1);
	}

	protected override writeExtreme(name: "min" | "max", columns: readonly Column[], row: number): void {
		this.#writeArray(name, columns, row, 2);
	}
}

/** `JSONEachRow` and its relatives: a line of JSON for each row. */
export class JsonEachRowOutput extends RowOutputFormat {
	override readonly contentType: string;
	readonly #isPretty: boolean;
	readonly #asArray: boolean;
	/** What stands in front of each value: its name and a colon. */
	readonly #titles: readonly Uint8Array[];
	protected readonly values: ValueWriter;

	constructor(header: Header, settings: FormatSettings, asStrings: boolean, isPretty = false) {
		super(header, settings);
		this.#isPretty = isPretty;
		this.#asArray = settings.json.arrayOfRows;
		this.contentType = this.#asArray ? "application/json; charset=UTF-8" : "application/x-ndjson; charset=UTF-8";
		this.#titles = header.map(({ name }) => {
			const title = jsonString(name, settings, settings.json.validateUtf8);
			return stringToBytes(isPretty ? `${settings.json.prettyIndent}${title}: ` : `${title}:`);
		});
		this.values = new ValueWriter(settings, asStrings);
		this.checksUtf8 = settings.json.validateUtf8 && mayBreakUtf8(header);
		this.undoesFailedRows = settings.json.validOutputOnException;
		// The relatives have other rows.
		if (!asStrings && new.target === JsonEachRowOutput) this.layout = this.#rowLayout();
	}

	#rowLayout(): RowLayout {
		const lineEnd = this.#isPretty ? "\n" : "";
		return {
			mode: "json",
			...(this.#isPretty && { indent: 1 }),
			before: this.#titles.map((title, i) => joinBytes([stringToBytes(`${i === 0 ? "{" : ","}${lineEnd}`), title])),
			rowEnd: stringToBytes(`${lineEnd}}${this.#asArray ? "" : "\n"}`),
			betweenRows: stringToBytes(this.#asArray ? ",\n" : ""),
		};
	}

	override get showsExceptions(): boolean {
		return true;
	}

	protected override writePrefix(): void {
		if (this.#asArray) this.output.text("[\n");
	}

	protected writeField(serialization: CellSerialization, column: Column, row: number): void {
		this.output.append(this.#titles[this.field]!);
		this.values.write(this.output, serialization, column, row, this.#isPretty ? 1 : -1);
	}

	protected override fieldDelimiter(): void {
		this.output.u8(44);
		if (this.#isPretty) this.output.u8(10);
	}

	protected override rowStart(): void {
		this.output.u8(123);
		if (this.#isPretty) this.output.u8(10);
	}

	protected override rowEnd(): void {
		if (this.#isPretty) this.output.u8(10);
		this.output.u8(125);
		if (!this.#asArray) this.output.u8(10);
	}

	protected override betweenRows(): void {
		if (this.#asArray) this.output.text(",\n");
	}

	protected override writeTotals(): void {}
	protected override writeExtremes(): void {}

	protected override writeSuffix(): void {
		if (this.exception !== "") {
			if (this.hasRows) this.betweenRows();
			this.rowStart();
			this.output.text(`${tabs(this.#isPretty ? 1 : 0)}"exception": ${jsonString(this.exception, this.settings)}`);
			this.rowEnd();
		}
		if (this.#asArray) this.output.text("\n]\n");
	}
}

/** `JSONEachRowWithProgress`: lines that tell how far the query is stand between those for rows. */
export class JsonEachRowWithProgressOutput extends JsonEachRowOutput {
	#lines: string[] = [];

	override addProgress(more: Partial<Progress>): void {
		super.addProgress(more);
		const { readRows, readBytes, writtenRows, writtenBytes, totalRowsToRead } = this.progress;
		this.#lines.push(
			`{"progress":{"read_rows":"${readRows}","read_bytes":"${readBytes}","written_rows":"${writtenRows}",` +
				`"written_bytes":"${writtenBytes}","total_rows_to_read":"${totalRowsToRead}"}}\n`,
		);
	}

	#writeProgress(): void {
		this.#lines.forEach((line, i) => {
			if (i > 0) this.betweenRows();
			this.output.text(line);
		});
		this.#lines = [];
	}

	protected override rowStart(): void {
		if (this.#lines.length > 0) {
			this.#writeProgress();
			this.betweenRows();
		}
		this.output.text('{"row":{');
	}

	protected override rowEnd(): void {
		this.output.text("}}");
	}

	override flush(): void {
		if (this.#lines.length === 0) return;
		if (this.hasRows) this.betweenRows();
		this.#writeProgress();
	}

	protected override writeSuffix(): void {
		if (this.#lines.length > 0) {
			this.betweenRows();
			this.#writeProgress();
		}
		super.writeSuffix();
	}
}

/** The column that has the name of each object, if a setting says that there is one. */
export function objectNameColumn(header: Header, settings: FormatSettings): number {
	const wanted = settings.json.columnForObjectName;
	if (wanted === "") return -1;
	const index = header.findIndex(({ name }) => name === wanted);
	if (index < 0) {
		throw new DbError(
			"BAD_ARGUMENTS",
			`Column name '${wanted}' from setting format_json_object_each_row_column_for_object_name doesn't exists in header`,
		);
	}
	if (header[index]!.type.id !== "string") {
		throw new DbError("BAD_ARGUMENTS", `Column '${wanted}' from setting json_object_each_row_column_for_object_name must have String type`);
	}
	return index;
}

/** `JSONObjectEachRow`: one object with a member for each row. */
export class JsonObjectEachRowOutput extends JsonEachRowOutput {
	readonly #nameColumn: number;
	#name = "";
	#rows = 0;

	constructor(header: Header, settings: FormatSettings) {
		super(header, settings, false);
		this.#nameColumn = objectNameColumn(header, settings);
	}

	protected override writeField(serialization: CellSerialization, column: Column, row: number): void {
		if (this.field !== this.#nameColumn) super.writeField(serialization, column, row);
	}

	protected override writeRow(columns: readonly Column[], row: number): void {
		this.#rows++;
		this.#name = this.#nameColumn >= 0 ? (columns[this.#nameColumn]!.get(row) as string) : `row_${this.#rows}`;
		super.writeRow(columns, row);
	}

	protected override fieldDelimiter(): void {
		if (this.field !== this.#nameColumn && !(this.#nameColumn === 0 && this.field === 1)) super.fieldDelimiter();
	}

	protected override writePrefix(): void {
		this.output.text("{\n");
	}

	protected override rowStart(): void {
		this.output.text(`\t"${this.#name}": {`);
	}

	protected override rowEnd(): void {
		this.output.u8(125);
	}

	protected override betweenRows(): void {
		this.output.text(",\n");
	}

	protected override writeSuffix(): void {
		if (this.exception !== "") {
			if (this.hasRows) this.betweenRows();
			this.output.text(`\t"exception": ${jsonString(this.exception, this.settings)}`);
		}
		this.output.text("\n}\n");
	}
}

/** `JSONCompactEachRow` and `JSONCompactStringsEachRow`: an array for each row. */
export class JsonCompactEachRowOutput extends RowOutputFormat {
	readonly #lines: HeaderLines;
	readonly #values: ValueWriter;

	constructor(header: Header, settings: FormatSettings, lines: HeaderLines, asStrings: boolean) {
		super(header, settings);
		this.#lines = lines;
		this.#values = new ValueWriter(settings, asStrings);
		this.checksUtf8 = settings.json.validateUtf8 && mayBreakUtf8(header);
		this.undoesFailedRows = settings.json.validOutputOnException;
		if (asStrings) return;
		this.layout = {
			mode: "json",
			before: header.map((_, i) => stringToBytes(i === 0 ? "[" : ", ")),
			rowEnd: stringToBytes("]\n"),
			betweenRows: stringToBytes(""),
		};
	}

	override get showsExceptions(): boolean {
		return true;
	}

	#writeLine(values: readonly string[]): void {
		const { settings } = this;
		this.output.text(`[${values.map((value) => jsonString(value, settings, settings.json.validateUtf8)).join(", ")}]\n`);
	}

	protected override writePrefix(): void {
		if (this.#lines.names) this.#writeLine(this.header.map(({ name }) => name));
		if (this.#lines.types) this.#writeLine(this.types.map(({ name }) => name));
	}

	protected writeField(serialization: CellSerialization, column: Column, row: number): void {
		this.#values.write(this.output, serialization, column, row);
	}

	protected override fieldDelimiter(): void {
		this.output.text(", ");
	}

	protected override rowStart(): void {
		this.output.u8(91);
	}

	protected override rowEnd(): void {
		this.output.text("]\n");
	}

	protected override writeTotals(block: Block): void {
		if (!this.#lines.names) return;
		this.output.u8(10);
		this.writeRow(fullColumns(block), 0);
	}

	protected override writeExtremes(): void {}

	protected override writeSuffix(): void {
		if (this.exception !== "") this.output.text(`[${jsonString(this.exception, this.settings)}]\n`);
	}
}

/** Formats that write all values of the first column, then those of the second and so on. */
abstract class JsonByColumnOutput extends OutputFormat {
	readonly #blocks: Block[] = [];
	readonly #serializations: readonly Serialization[];

	constructor(header: Header, settings: FormatSettings, validates: boolean) {
		super(header, settings);
		this.#serializations = header.map(({ type }) => getSerialization(type));
		this.checksUtf8 = validates && mayBreakUtf8(header);
	}

	/** Writes what stands in front of the values of a column. */
	protected abstract columnStart(index: number): void;

	protected writeBlock(block: Block): void {
		this.#blocks.push(block);
	}

	protected writeColumns(columns: readonly Column[], rows: number): void {
		columns.forEach((column, i) => {
			if (i > 0) this.output.text(",\n");
			this.columnStart(i);
			for (let row = 0; row < rows; row++) {
				if (row > 0) this.output.text(", ");
				this.#serializations[i]!.writeText("json", column, row, this.output, this.settings);
			}
			this.output.u8(93);
		});
	}

	/** Writes the columns of all blocks and gives the number of rows. */
	protected writeBlocks(): number {
		const block = joinBlocks(this.#blocks.splice(0));
		if (block) this.writeColumns(fullColumns(block), block.rows);
		return block?.rows ?? 0;
	}

	/** Writes the values of one row as members of an object. */
	protected writeObject(title: string, names: readonly string[], columns: readonly Column[], row: number, indent: number): void {
		this.output.text(`${tabs(indent)}"${title}":\n${tabs(indent)}{\n`);
		columns.forEach((column, i) => {
			if (i > 0) this.output.text(",\n");
			this.output.text(`${tabs(indent + 1)}${names[i]}: `);
			this.#serializations[i]!.writeText("json", column, row, this.output, this.settings);
		});
		this.output.text(`\n${tabs(indent)}}`);
	}
}

/** `JSONColumns`: an object with an array for each column. */
export class JsonColumnsOutput extends JsonByColumnOutput {
	readonly #names: readonly string[];

	constructor(header: Header, settings: FormatSettings) {
		super(header, settings, settings.json.validateUtf8);
		this.#names = header.map(({ name }) => jsonString(name, settings, settings.json.validateUtf8));
	}

	protected columnStart(index: number): void {
		this.output.text(`\t${this.#names[index]}: [`);
	}

	protected override writeSuffix(): void {
		this.output.text("{\n");
		this.writeBlocks();
		this.output.text("\n}\n");
	}
}

/** `JSONCompactColumns`: an array of arrays. */
export class JsonCompactColumnsOutput extends JsonByColumnOutput {
	constructor(header: Header, settings: FormatSettings) {
		super(header, settings, settings.json.validateUtf8);
	}

	protected columnStart(): void {
		this.output.text("\t[");
	}

	protected override writeSuffix(): void {
		this.output.text("[\n");
		this.writeBlocks();
		this.output.text("\n]\n");
	}
}

/** `JSONColumnsWithMetadata`: like `JSON`, with an array for each column as data. */
export class JsonColumnsWithMetadataOutput extends JsonByColumnOutput {
	readonly #names: readonly string[];
	#rows = 0;

	constructor(header: Header, settings: FormatSettings) {
		super(header, settings, true);
		this.#names = header.map(({ name }) => jsonString(name, settings, true));
	}

	protected columnStart(index: number): void {
		this.output.text(`\t\t${this.#names[index]}: [`);
	}

	protected override writePrefix(): void {
		this.output.text("{\n");
		writeMetadata(this.output, this.header, this.#names, this.settings);
	}

	protected override writeSuffix(): void {
		this.output.text(',\n\n\t"data":\n\t{\n');
		this.#rows = this.writeBlocks();
		this.output.text("\n\t}");
	}

	protected override writeTotals(block: Block): void {
		this.output.text(",\n\n");
		this.writeObject("totals", this.#names, fullColumns(block), 0, 1);
	}

	protected override writeExtremes(block: Block): void {
		const columns = fullColumns(block);
		this.output.text(',\n\n\t"extremes":\n\t{\n');
		this.writeObject("min", this.#names, columns, 0, 2);
		this.output.text(",\n");
		this.writeObject("max", this.#names, columns, 1, 2);
		this.output.text("\n\t}");
	}

	protected override writeEnd(): void {
		writeSummary(this.output, {
			rows: this.#rows,
			rowsBeforeLimit: this.rowsBeforeLimit,
			elapsed: this.elapsed,
			progress: this.progress,
			hasStatistics: this.settings.writeStatistics,
		});
		this.output.text("\n}\n");
	}
}

/** A random UUID as text. */
function randomUuid(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	bytes[6] = (bytes[6]! & 0x0f) | 0x40;
	bytes[8] = (bytes[8]! & 0x3f) | 0x80;
	const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
	return hex.replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
}

/** A column that holds the index or the id of each document. */
function searchColumn(header: Header, name: string, what: string): number {
	const index = header.findIndex((column) => column.name === name);
	if (index < 0) throw new DbError("INVALID_SETTING_VALUE", `${what} column ${name} was not provided`);
	const { type } = header[index]!;
	if (!isStringOrFixedString(type)) {
		throw new DbError("INVALID_SETTING_VALUE", `${what} column should have a string type, but ${name} has type of ${type.name}`);
	}
	return index;
}

/** `OpenSearch` and `ElasticSearch`: requests of the bulk interface that create documents. */
export class SearchOutput extends JsonEachRowOutput {
	readonly #index: number = -1;
	readonly #id: number = -1;
	readonly #left = new Set<number>();
	/** Proton does not reset this between rows, so that a comma is missing if the last column is left out. */
	#skipped = false;

	constructor(header: Header, settings: FormatSettings) {
		super(header, changeFormatSettings(settings, { json: { arrayOfRows: false } }), false);
		if (header.length === 0) return;
		const { indexColumn, idColumn, includeIndexColumn, includeIdColumn } = settings.search;
		if (indexColumn !== "") this.#index = searchColumn(header, indexColumn, "Index");
		if (idColumn !== "") this.#id = searchColumn(header, idColumn, "ID");
		if (this.#index >= 0 && !includeIndexColumn) this.#left.add(this.#index);
		if (this.#id >= 0 && !includeIdColumn) this.#left.add(this.#id);
	}

	protected override writeRow(columns: readonly Column[], row: number): void {
		const index = this.#index < 0 ? "" : `"_index":"${columns[this.#index]!.get(row)}",`;
		const id = this.#id < 0 ? `tp-${randomUuid()}` : columns[this.#id]!.get(row);
		this.output.text(`{"create":{${index}"_id":"${id}"}}\n`);
		super.writeRow(columns, row);
	}

	protected override writeField(serialization: CellSerialization, column: Column, row: number): void {
		if (this.#left.has(this.field)) this.#skipped = true;
		else super.writeField(serialization, column, row);
	}

	protected override fieldDelimiter(): void {
		if (this.#skipped) this.#skipped = false;
		else super.fieldDelimiter();
	}
}
