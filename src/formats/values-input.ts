import type { ColumnBuilder } from "../columns/index.ts";
import { concatColumns } from "../columns/index.ts";
import type { Header } from "../common/block.ts";
import { bytesToString, stringToBytes } from "../common/bstr.ts";
import { ByteReader } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import type { Expression } from "../parser/ast.ts";
import { expressionRule } from "../parser/expressions.ts";
import { Token } from "../parser/lexer.ts";
import { Parser } from "../parser/parser.ts";
import type { FormatSettings } from "../serialization/index.ts";
import { inferField } from "../serialization/infer-type.ts";
import { expectByte, matchAnyCase, nextBytes, notExpected, skipByteOrderMark, skipSpaces, tryByte } from "../serialization/read-text.ts";
import { readFieldByRule } from "./escaping-rules.ts";
import { addRow, CellReader, type InputBlock, InputFormat, type InputParams, isParseError } from "./input-format.ts";
import { type FoundType, OrderedSchemaReader } from "./schema-reader.ts";

const quote = 39;
const open = 40;
const close = 41;
const comma = 44;
const semicolon = 59;
const backslash = 92;
/** How much of the text is shown in messages. */
const shownBytes = 160;

/** Finds the end of the row that has `depth` open brackets at `start`. Gives -1 if it is not there. */
function endOfRow(bytes: Uint8Array, start: number, end: number, depth: number): number {
	let balance = depth;
	for (let at = start; at < end; at++) {
		const byte = bytes[at]!;
		if (byte === quote) {
			at++;
			while (at < end && bytes[at] !== quote) at += bytes[at] === backslash ? 2 : 1;
		} else if (byte === open) balance++;
		else if (byte === close) {
			balance--;
			if (balance === 0) return at + 1;
		} else if (byte === backslash) at++;
	}
	return -1;
}

/** Finds the end of the last whole row. */
export function findValuesEnd(bytes: Uint8Array, end: number): number {
	let found = 0;
	for (;;) {
		const next = endOfRow(bytes, found, end, 0);
		if (next < 0) return found;
		found = next;
	}
}

/** Finds the end of rows that stand in the text of a script. They go on as long as there are brackets, with or without commas between them. */
export function endOfInlineValues(bytes: Uint8Array): number {
	let found = 0;
	for (;;) {
		let at = found;
		while (at < bytes.length && (bytes[at]! <= 32 || (bytes[at] === comma && found > 0))) at++;
		if (bytes[at] !== open) return found;
		const next = endOfRow(bytes, at, bytes.length, 0);
		if (next < 0) return found;
		found = next;
	}
}

/** Expressions of one column that wait until their block is read. */
interface Waiting {
	readonly cells: Expression[];
	readonly rows: number[];
	/** Where they stand, for messages. */
	readonly places: { readonly bytes: Uint8Array; readonly start: number; readonly end: number }[];
}

/** Rows like those behind `VALUES`: in brackets, with values as they are written in queries, or expressions. */
export class ValuesInput extends InputFormat {
	readonly #cells: readonly CellReader[];
	readonly #waiting: Waiting[];
	/** False for columns whose last value was an expression. In them `DEFAULT` is a name like others. */
	readonly #plain: boolean[];
	#rows = 0;
	#totalRows = 0;
	#started = false;
	#ended = false;
	/** The last piece ended behind a row, so that its comma may be in the next one. */
	#commaMayFollow = false;

	constructor(header: Header, given: FormatSettings, params: InputParams) {
		const settings = { ...given, preciseFloatParsing: given.preciseFloatsInValues };
		super(header, settings, params);
		this.#cells = header.map(({ name, type }) => new CellReader(name, type, settings));
		this.#waiting = header.map(() => ({ cells: [], rows: [], places: [] }));
		this.#plain = header.map(() => true);
	}

	async #fail(error: unknown): Promise<never> {
		// An expression that is wrong comes before the text that is wrong.
		if (error instanceof DbError) await this.#evaluate(0, []);
		throw error;
	}

	read(): InputBlock | undefined | Promise<InputBlock> {
		const { input } = this;
		if (!this.#started) skipByteOrderMark(input);
		this.#started = true;
		const isWaiting = (): boolean => this.#waiting.some(({ cells }) => cells.length > 0);
		try {
			while (this.#rows < this.maxRows && !this.#ended && this.#readRow());
		} catch (error) {
			addRow(error, this.#totalRows);
			for (const { builder } of this.#cells) builder.finish();
			if (isWaiting()) return this.#fail(error);
			throw error;
		}
		const rows = this.#rows;
		if (rows === 0 || (rows < this.maxRows && !this.isLastPiece && !this.#ended)) return undefined;
		this.#rows = 0;
		const columns = this.#cells.map(({ builder }) => builder.finish());
		if (!isWaiting()) return this.finishBlock(columns, rows);
		return this.#evaluate(rows, columns).then(() => this.finishBlock(columns, rows));
	}

	override reset(): void {
		super.reset();
		for (const { builder } of this.#cells) builder.finish();
		for (const { cells, rows, places } of this.#waiting) cells.length = rows.length = places.length = 0;
		this.#rows = 0;
		this.#totalRows = 0;
		this.#started = false;
		this.#ended = false;
		this.#commaMayFollow = false;
	}

	#readRow(): boolean {
		const { input } = this;
		skipSpaces(input);
		if (this.#commaMayFollow && tryByte(input, comma)) skipSpaces(input);
		if (input.atEnd) return false;
		this.#commaMayFollow = false;
		if (input.peek() === semicolon) {
			this.#ended = true;
			return false;
		}
		expectByte(input, open);
		const cells = this.#cells;
		for (let i = 0; i < cells.length; i++) {
			skipSpaces(input);
			const wasThere = this.#plain[i] ? this.#readValue(cells[i]!, i) : this.#readExpression(cells[i]!, i);
			if (!wasThere) this.missing.add(i, this.#rows);
		}
		skipSpaces(input);
		this.#commaMayFollow = input.atEnd;
		tryByte(input, comma);
		this.#rows++;
		this.#totalRows++;
		return true;
	}

	#takeDelimiter(column: number): boolean {
		skipSpaces(this.input);
		return tryByte(this.input, column + 1 === this.#cells.length ? close : comma);
	}

	#readValue(cell: CellReader, column: number): boolean {
		const { input } = this;
		const { position } = input;
		const { size } = cell.builder;
		try {
			let wasThere = true;
			const next = input.peek();
			if (next === 68 || next === 100) {
				if (!matchAnyCase(input, "default")) notExpected("DEFAULT", input);
				cell.builder.appendDefault();
				wasThere = false;
			} else wasThere = cell.read("quoted", input, this.settings);
			if (!this.#takeDelimiter(column)) notExpected(column + 1 === this.#cells.length ? ")" : ",", input);
			return wasThere;
		} catch (error) {
			if (!isParseError(error) || error.codeName === "ARGUMENT_OUT_OF_BOUND") throw error;
			takeBack(cell.builder, size);
			input.position = position;
			return this.#readExpression(cell, column);
		}
	}

	#readExpression(cell: CellReader, column: number): boolean {
		const { input, settings } = this;
		const { position: start, bytes, end } = input;
		const isLast = column + 1 === this.#cells.length;
		const expected = isLast ? Token.ClosingRoundBracket : Token.Comma;
		const found = endOfRow(bytes, start, end, 1);
		let expression: Expression | undefined;
		let length = 0;
		// The end is guessed from the brackets. If that is wrong, the parser gets all of the text.
		for (const stop of found < 0 || found === end ? [end] : [found, end]) {
			const parser = new Parser(bytesToString(bytes, start, stop));
			const parsed = expressionRule(parser);
			if (parsed === undefined || parser.type !== expected) continue;
			expression = parsed;
			length = parser.begin;
			break;
		}
		if (!expression) {
			throw new DbError("SYNTAX_ERROR", `Cannot parse expression of type ${cell.type.name} here: ${nextBytes(input, shownBytes)}`);
		}
		if (!this.#plain[column] && expression.kind === "literal") {
			const { size } = cell.builder;
			try {
				cell.serialization.readText("quoted", input, cell.builder, settings);
				if (this.#takeDelimiter(column)) {
					this.#plain[column] = true;
					return true;
				}
			} catch (error) {
				if (!isParseError(error) || error.codeName === "ARGUMENT_OUT_OF_BOUND") throw error;
			}
			takeBack(cell.builder, size);
		}
		const { interpretExpressions, deduceTemplates } = settings.values;
		if (!this.params.evaluate || (!interpretExpressions && !deduceTemplates)) {
			throw new DbError("SUPPORT_IS_DISABLED", "Interpreting expressions is disabled");
		}
		this.#plain[column] = false;
		const { cells, rows, places } = this.#waiting[column]!;
		cells.push(expression);
		rows.push(this.#rows);
		places.push({ bytes, start, end });
		cell.builder.appendDefault();
		input.position = start + length + 1;
		return true;
	}

	/** Computes the expressions and puts the results into their places. */
	async #evaluate(rows: number, columns: { [column: number]: ReturnType<ColumnBuilder["finish"]> }): Promise<void> {
		for (const [i, waiting] of this.#waiting.entries()) {
			const { cells, rows: places } = waiting;
			if (cells.length === 0) continue;
			const { type } = this.header[i]!;
			const first = this.#totalRows - (rows || this.#rows);
			const inAll = places.map((row) => first + row);
			const { column, nulls } = await this.params.evaluate!(cells, type, this.settings, inAll);
			if (nulls) this.#checkNulls(nulls, waiting, i);
			if (rows > 0) {
				if (cells.length === rows) columns[i] = column.full();
				else {
					const order = Int32Array.from({ length: rows }, (_, row) => row);
					for (const [k, row] of places.entries()) order[row] = rows + k;
					columns[i] = concatColumns([columns[i]!.full(), column.full()]).gather(order);
				}
			}
			cells.length = 0;
			places.length = 0;
			waiting.places.length = 0;
		}
	}

	#checkNulls(nulls: Uint8Array, { rows, places }: Waiting, column: number): void {
		for (let i = 0; i < rows.length; i++) {
			if (nulls[i] === 0) continue;
			if (this.settings.nullAsDefault) {
				this.missing.add(column, rows[i]!);
				continue;
			}
			const { bytes, start, end } = places[i]!;
			const text = nextBytes(new ByteReader(bytes, start, end), shownBytes);
			throw new DbError("TYPE_MISMATCH", `Cannot insert NULL value into a column of type '${this.header[column]!.type.name}' at: ${text}`);
		}
	}
}

function takeBack(builder: ColumnBuilder, size: number): void {
	if (builder.size > size) builder.pop(builder.size - size);
}

/** Finds the types of the columns; expressions have none. */
export class ValuesSchemaReader extends OrderedSchemaReader {
	#isFirst = true;
	#isEnd = false;

	protected override rowTypes(): FoundType[] {
		const { input } = this;
		if (this.#isFirst) skipByteOrderMark(input);
		this.#isFirst = false;
		skipSpaces(input);
		if (input.atEnd || this.#isEnd) return [];
		expectByte(input, open);
		skipSpaces(input);
		const found: FoundType[] = [];
		while (!input.atEnd && input.peek() !== close) {
			if (found.length > 0) {
				expectByte(input, comma);
				skipSpaces(input);
			}
			found.push(inferField(stringToBytes(readFieldByRule(input, "Quoted", this.settings)), this.settings, "Quoted"));
			skipSpaces(input);
		}
		expectByte(input, close);
		skipSpaces(input);
		tryByte(input, comma);
		this.#isEnd = tryByte(input, semicolon);
		return found;
	}
}
