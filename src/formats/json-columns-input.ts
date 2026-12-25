import type { Header, NameAndType } from "../common/block.ts";
import type { ByteReader } from "../common/bytes.ts";
import { DbError, markTextError } from "../common/errors.ts";
import type { FormatSettings } from "../serialization/index.ts";
import { finishJsonType, inferField, JsonInference, unifyFieldTypes } from "../serialization/infer-type.ts";
import { readJsonField } from "../serialization/read-field.ts";
import { notExpected, skipByteOrderMark, skipSpaces } from "../serialization/read-text.ts";
import type { DataType } from "../types/index.ts";
import { CellReader, type InputBlock, InputFormat, type InputParams } from "./input-format.ts";
import { readJsonCell } from "./json-input.ts";
import {
	expectArrayStart,
	expectComma,
	expectObjectStart,
	readAndCheckMetadata,
	readFieldName,
	readMetadata,
	skipRestOfObject,
	skipToField,
	tryArrayEnd,
	tryObjectEnd,
} from "./json-parts.ts";
import { type FoundType, noRows, RowSchemaReader, splitNames } from "./schema-reader.ts";

/** Documents that hold one array per column. */
export type ColumnsLayout = "named" | "compact" | "metadata";

function readChunkStart(input: ByteReader, layout: ColumnsLayout, settings: FormatSettings, header?: Header): void {
	if (layout === "compact") {
		expectArrayStart(input);
		return;
	}
	if (layout === "metadata") {
		skipByteOrderMark(input);
		expectObjectStart(input);
		if (header && settings.json.validateTypesFromMetadata) readAndCheckMetadata(input, header, settings);
		else readMetadata(input, settings);
		expectComma(input);
		if (!skipToField(input, "data", settings)) throw new DbError("INCORRECT_DATA", 'Expected field "data" with table content');
	}
	expectObjectStart(input);
}

function atChunkEnd(input: ByteReader, layout: ColumnsLayout, settings: FormatSettings): boolean {
	if (layout === "compact") return tryArrayEnd(input);
	if (!tryObjectEnd(input)) return false;
	if (layout === "metadata") {
		skipRestOfObject(input, settings);
		if (!input.atEnd) notExpected("eof", input);
	}
	return true;
}

/** Reads the start of a column, and its name if it has one. */
function readColumnStart(input: ByteReader, layout: ColumnsLayout, settings: FormatSettings): string | undefined {
	const name = layout === "compact" ? undefined : readFieldName(input, settings);
	expectArrayStart(input);
	return name;
}

/** Goes behind the end of the array that the input is in. */
function skipColumn(input: ByteReader): void {
	const { bytes, end } = input;
	let balance = 1;
	let inQuotes = false;
	let at = input.position;
	for (; at < end && balance > 0; at++) {
		const byte = bytes[at];
		if (byte === 92) at++;
		else if (byte === 34) inQuotes = !inQuotes;
		else if (!inQuotes && byte === 93) balance--;
		else if (!inQuotes && byte === 91) balance++;
	}
	input.position = Math.min(at, end);
}

function atEndOr(input: ByteReader, atEnd: () => boolean): boolean {
	if (atEnd()) return true;
	expectComma(input);
	return false;
}

export class JsonColumnsInput extends InputFormat {
	readonly #layout: ColumnsLayout;
	readonly #cells: readonly CellReader[];

	constructor(header: Header, settings: FormatSettings, params: InputParams, layout: ColumnsLayout) {
		super(header, settings, params);
		this.#layout = layout;
		this.#cells = header.map(({ name, type }) => new CellReader(name, type, settings));
	}

	read(): InputBlock | undefined {
		try {
			// Documents without rows make no block.
			for (;;) {
				skipSpaces(this.input);
				if (this.input.atEnd) return undefined;
				const block = this.#read();
				if (block) return block;
			}
		} catch (error) {
			for (const { builder } of this.#cells) builder.finish();
			throw markTextError(error);
		}
	}

	#read(): InputBlock | undefined {
		const { input, settings, header } = this;
		const cells = this.#cells;
		readChunkStart(input, this.#layout, settings, header);
		const seen = new Set<number>();
		let rows = -1;
		let position = 0;
		if (atChunkEnd(input, this.#layout, settings)) return undefined;
		do {
			const name = readColumnStart(input, this.#layout, settings);
			let column = position;
			if (name !== undefined) {
				column = header.findIndex((one) => one.name === name);
				if (column < 0) {
					if (!settings.skipUnknownFields) throw new DbError("INCORRECT_DATA", `Unknown column found in input data: ${name}`);
					skipColumn(input);
					continue;
				}
			}
			if (column >= cells.length) {
				throw new DbError("INCORRECT_DATA", `Input data has too many columns, expected ${cells.length} columns`);
			}
			seen.add(column);
			const cell = cells[column]!;
			if (!tryArrayEnd(input)) {
				do readJsonCell(input, cell, settings, false);
				while (!atEndOr(input, () => tryArrayEnd(input)));
			}
			const { size } = cell.builder;
			if (rows !== -1 && rows !== size) {
				throw new DbError("INCORRECT_DATA", `Number of rows differs in different columns: ${rows} != ${size}`);
			}
			rows = size;
			position++;
		} while (!atEndOr(input, () => atChunkEnd(input, this.#layout, settings)));
		if (rows <= 0) return undefined;
		const columns = cells.map(({ builder }, i) => {
			if (seen.has(i)) return builder.finish();
			if (settings.defaultsForOmittedFields) this.missing.addRows(i, rows);
			return header[i]!.type.fillers(rows);
		});
		return this.finishBlock(columns, rows);
	}
}

/** Finds the types of the columns in such documents. */
export class JsonColumnsSchemaReader extends RowSchemaReader {
	readonly #layout: ColumnsLayout;
	readonly #info: JsonInference;

	constructor(settings: FormatSettings, layout: ColumnsLayout) {
		super(settings);
		this.#layout = layout;
		this.#info = new JsonInference();
	}

	protected override unify(pair: DataType[]): void {
		unifyFieldTypes(pair, this.settings, "JSON", this.#info);
	}

	protected override finish(type: DataType): DataType {
		return finishJsonType(type, this.settings, this.#info);
	}

	protected override readRows(maxRows: number): Header {
		const { input, settings, hints } = this;
		const layout = this.#layout;
		const names = splitNames(settings.columnNamesForSchemaInference);
		const found = new Map<string, FoundType>();
		let total = 0;
		while (total < maxRows && !input.atEnd) {
			readChunkStart(input, layout, settings);
			if (atChunkEnd(input, layout, settings)) continue;
			let position = 0;
			let rows = 0;
			do {
				const name = readColumnStart(input, layout, settings) ?? names[position] ?? `c${position + 1}`;
				const hint = hints.get(name);
				if (hint) found.set(name, hint);
				else {
					const [type, count] = this.#readColumn(name, maxRows - total);
					rows = count;
					found.set(name, this.combine(found.get(name), type, name, total + 1));
				}
				position++;
			} while (!atEndOr(input, () => atChunkEnd(input, layout, settings)));
			total += rows;
		}
		if (found.size === 0) throw noRows();
		return Array.from(
			found,
			([name, type]): NameAndType => ({ name, type: hints.get(name) ?? this.finalType(type, name, 0, settings.maxRowsForSchemaInference) }),
		);
	}

	#readColumn(name: string, maxRows: number): [type: FoundType, rows: number] {
		const { input, settings } = this;
		if (tryArrayEnd(input)) return [undefined, 0];
		let type: FoundType;
		let rows = 0;
		do {
			if (rows === maxRows) {
				skipColumn(input);
				break;
			}
			const { bytes, start, end } = readJsonField(input, settings.json)!;
			type = this.combine(type, inferField(bytes.slice(start, end), settings, "JSON", this.#info), name, rows);
			rows++;
		} while (!atEndOr(input, () => tryArrayEnd(input)));
		return [type, rows];
	}
}
