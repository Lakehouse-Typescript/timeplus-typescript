import type { Column } from "../columns/index.ts";
import type { Block, Header } from "../common/block.ts";
import { bytesToString, encodeUtf8, stringToBytes } from "../common/bstr.ts";
import { ByteWriter } from "../common/bytes.ts";
import { type FormatSettings, getSerialization, type Serialization } from "../serialization/index.ts";
import { type DataType, isDateOrDateTime, isDecimal, isNumber, LowCardinalityType, NullableType } from "../types/index.ts";
import { fullColumns, joinBlocks, OutputFormat } from "./output-format.ts";
import { bytesWithinWidth, textWidth } from "./utf8.ts";

/** True for types whose values stand at the right side of their column. */
export function alignsRight(type: DataType): boolean {
	if (type instanceof NullableType || type instanceof LowCardinalityType) return alignsRight(type.nested);
	return isPlainNumber(type) || isDateOrDateTime(type) || type.id === "interval";
}

const isPlainNumber = (type: DataType): boolean => (isNumber(type) && type.id !== "bool") || isDecimal(type);

/** The lines of a table. Rows of four: left corner, crossing, right corner, line. */
interface Grid {
	readonly top: readonly string[];
	readonly names: readonly string[];
	readonly between: readonly string[];
	readonly bottom: readonly string[];
	readonly compactTop: readonly string[];
	readonly boldBar: string;
	readonly bar: string;
}

const parts = (text: string): string[] => [...text].map(encodeUtf8);
const unicodeGrid: Grid = {
	top: parts("┏┳┓━"),
	names: parts("┡╇┩━"),
	between: parts("├┼┤─"),
	bottom: parts("└┴┘─"),
	compactTop: parts("┌┬┐─"),
	boldBar: encodeUtf8("┃"),
	bar: encodeUtf8("│"),
};
const asciiGrid: Grid = {
	top: parts("+++-"),
	names: parts("+++-"),
	between: parts("+++-"),
	bottom: parts("+++-"),
	compactTop: parts("+++-"),
	boldBar: "|",
	bar: "|",
};

const bold = "\x1b[1m";
const plain = "\x1b[0m";

function ruler([left, cross, right, line]: readonly string[], widths: readonly number[]): string {
	return `${left}${widths.map((width) => line!.repeat(width + 2)).join(cross)}${right}\n`;
}

/** Underlines every third digit in front of the point, so that long numbers are easier to read. */
function highlightDigitGroups(text: string): string {
	if (text.length <= 4) return text;
	const point = text.indexOf(".");
	const end = point < 0 ? text.length : point;
	const whole = text.slice(0, end);
	const digits = whole.replace(/[- ]/g, "");
	if (!/^\d*$/.test(digits) || digits.length <= 4) return text;
	let left = digits.length;
	return whole.replace(/\d/g, (digit) => (--left > 0 && left % 3 === 0 ? `\x1b[4m${digit}${plain}` : digit)) + text.slice(end);
}

/** How a table is laid out. */
interface Layout {
	/** The text of all values, one after the other: row by row in the first column, then the second and so on. */
	readonly text: ByteWriter;
	/** Where the text of each value ends. */
	readonly ends: Float64Array;
	readonly widths: Uint32Array;
	readonly rows: number;
	readonly columnWidths: number[];
	readonly nameWidths: number[];
	readonly rowNumberWidth: number;
}

/** The `Pretty…` formats: tables for people. */
export abstract class PrettyOutput extends OutputFormat {
	readonly #serializations: readonly Serialization[];
	readonly #alignsRight: readonly boolean[];
	readonly #isNumber: readonly boolean[];
	protected readonly grid: Grid;
	protected rows = 0;

	constructor(header: Header, settings: FormatSettings) {
		super(header, settings);
		this.#serializations = header.map(({ type }) => getSerialization(type));
		this.#alignsRight = header.map(({ type }) => alignsRight(type));
		this.#isNumber = header.map(({ type }) => isPlainNumber(type));
		this.grid = settings.pretty.ascii ? asciiGrid : unicodeGrid;
	}

	protected abstract writeTable(layout: Layout): void;

	#layout(columns: readonly Column[], rows: number, shown: number): Layout {
		const { maxColumnPadWidth, maxValueWidth, maxRows } = this.settings.pretty;
		const measured = Math.min(rows, maxRows);
		const text = new ByteWriter(shown * columns.length * 8);
		const ends = new Float64Array(shown * columns.length);
		const widths = new Uint32Array(shown * columns.length);
		const columnWidths: number[] = [];
		const nameWidths: number[] = [];
		const scratch = new ByteWriter();
		let prefix = 2;
		columns.forEach((column, i) => {
			const serialization = this.#serializations[i]!;
			const nameWidth = Math.min(maxColumnPadWidth, textWidth(stringToBytes(this.header[i]!.name)));
			let most = nameWidth;
			for (let row = 0; row < measured; row++) {
				const target = row < shown ? text : scratch;
				if (target === scratch) scratch.clear();
				const start = target.length;
				serialization.writeText("plain", column, row, target, this.settings);
				const end = maxValueWidth > 0 ? Math.min(target.length, start + maxValueWidth * 4) : target.length;
				const width = textWidth(target.bytes, start, end, prefix);
				if (row < shown) {
					ends[i * shown + row] = text.length;
					widths[i * shown + row] = width;
				}
				most = Math.max(most, Math.min(maxColumnPadWidth, maxValueWidth, width));
			}
			columnWidths.push(most);
			nameWidths.push(nameWidth);
			prefix += most + 3;
		});
		const rowNumberWidth = Math.floor(Math.log10(measured)) + 3;
		return { text, ends, widths, rows: shown, columnWidths, nameWidths, rowNumberWidth };
	}

	protected writeBlock(block: Block): void {
		const { maxRows } = this.settings.pretty;
		if (this.rows < maxRows) {
			this.writeTable(this.#layout(fullColumns(block), block.rows, Math.min(block.rows, maxRows - this.rows)));
		}
		this.rows += block.rows;
	}

	protected writeBlank(layout: Layout): void {
		if (this.settings.pretty.rowNumbers) this.output.text(" ".repeat(layout.rowNumberWidth));
	}

	protected writeRowNumber(layout: Layout, row: number): void {
		if (this.settings.pretty.rowNumbers) this.output.text(`${row + 1}. `.padStart(layout.rowNumberWidth));
	}

	/** Writes the name of a column, filled up with `fill` to the width of the column. */
	protected writeName(layout: Layout, column: number, fill: string, fillIsBold: boolean): void {
		const { color } = this.settings.pretty;
		const { name } = this.header[column]!;
		const padding = fill.repeat(Math.max(0, layout.columnWidths[column]! - layout.nameWidths[column]!));
		const styled = (text: string): string => (color ? `${bold}${text}${plain}` : text);
		const isRight = this.#alignsRight[column]!;
		if (fillIsBold) this.output.text(styled(isRight ? padding + name : name + padding));
		else this.output.text(isRight ? padding + styled(name) : styled(name) + padding);
	}

	/** Writes a value with spaces around it, cut off if it is too wide. */
	protected writeValue(layout: Layout, column: number, row: number): void {
		const { color, maxValueWidth, highlightDigitGroups: highlights, ascii } = this.settings.pretty;
		const { output } = this;
		const index = column * layout.rows + row;
		const start = index === 0 ? 0 : layout.ends[index - 1]!;
		const end = layout.ends[index]!;
		const { bytes } = layout.text;
		const isCut = layout.widths[index]! > maxValueWidth;
		const padding = layout.columnWidths[column]! - Math.min(layout.widths[index]!, maxValueWidth);
		const pad = (): void => {
			for (let i = 0; i < padding; i++) output.u8(32);
		};
		const isRight = this.#alignsRight[column]!;
		if (isRight) pad();
		output.u8(32);
		const from = output.length;
		output.append(bytes.subarray(start, isCut ? start + bytesWithinWidth(bytes, start, end, maxValueWidth) : end));
		if (isCut) {
			const ellipsis = ascii ? "~" : encodeUtf8("⋯");
			output.text(color ? `\x1b[31;1m${ellipsis}${plain}` : ellipsis);
		} else output.u8(32);
		if (color && highlights && this.#isNumber[column]) {
			const highlighted = highlightDigitGroups(` ${bytesToString(output.bytes, from, output.length)}`);
			output.length = from - 1;
			output.text(highlighted);
		}
		if (!isRight) pad();
	}

	protected override writeTotals(block: Block): void {
		this.rows = 0;
		this.output.text("\nTotals:\n");
		this.writeBlock(block);
	}

	protected override writeExtremes(block: Block): void {
		this.rows = 0;
		this.output.text("\nExtremes:\n");
		this.writeBlock(block);
	}

	protected override writeSuffix(): void {
		if (this.rows >= this.settings.pretty.maxRows) this.output.text(`  Showed first ${this.settings.pretty.maxRows}.\n`);
	}
}

/** `Pretty`: with lines between the rows. */
export class PrettyGridOutput extends PrettyOutput {
	protected writeTable(layout: Layout): void {
		const { grid, output } = this;
		const between = ruler(grid.between, layout.columnWidths);
		this.writeBlank(layout);
		output.text(ruler(grid.top, layout.columnWidths));
		this.writeBlank(layout);
		this.header.forEach((_, i) => {
			output.text(i === 0 ? `${grid.boldBar} ` : ` ${grid.boldBar} `);
			this.writeName(layout, i, " ", true);
		});
		output.text(` ${grid.boldBar}\n`);
		this.writeBlank(layout);
		output.text(ruler(grid.names, layout.columnWidths));
		for (let row = 0; row < layout.rows; row++) {
			if (row > 0) {
				this.writeBlank(layout);
				output.text(between);
			}
			this.writeRowNumber(layout, row);
			for (let i = 0; i < this.header.length; i++) {
				output.text(grid.bar);
				this.writeValue(layout, i, row);
			}
			output.text(`${grid.bar}\n`);
		}
		this.writeBlank(layout);
		output.text(ruler(grid.bottom, layout.columnWidths));
	}
}

/** `PrettyCompact`: the names stand in the upper border and there are no lines between rows. */
export class PrettyCompactOutput extends PrettyOutput {
	readonly #oneTable: boolean;
	readonly #blocks: Block[] = [];

	constructor(header: Header, settings: FormatSettings, oneTable = false) {
		super(header, settings);
		this.#oneTable = oneTable;
	}

	override write(block: Block): void {
		if (this.#oneTable) this.#blocks.push(block);
		else super.write(block);
	}

	protected writeTable(layout: Layout): void {
		const { grid, output } = this;
		const [left, cross, right, line] = grid.compactTop;
		this.writeBlank(layout);
		this.header.forEach((_, i) => {
			output.text(i === 0 ? `${left}${line}` : `${line}${cross}${line}`);
			this.writeName(layout, i, line!, false);
		});
		output.text(`${line}${right}\n`);
		for (let row = 0; row < layout.rows; row++) {
			this.writeRowNumber(layout, row);
			for (let i = 0; i < this.header.length; i++) {
				output.text(grid.bar);
				this.writeValue(layout, i, row);
			}
			output.text(`${grid.bar}\n`);
		}
		this.writeBlank(layout);
		output.text(ruler(grid.bottom, layout.columnWidths));
	}

	protected override writeSuffix(): void {
		const block = joinBlocks(this.#blocks.splice(0));
		if (block) this.writeBlock(block);
		super.writeSuffix();
	}
}

/** `PrettySpace`: spaces instead of lines. */
export class PrettySpaceOutput extends PrettyOutput {
	protected writeTable(layout: Layout): void {
		const { output } = this;
		this.writeBlank(layout);
		this.header.forEach((_, i) => {
			output.text(i === 0 ? " " : "   ");
			this.writeName(layout, i, " ", false);
		});
		output.text("\n\n");
		for (let row = 0; row < layout.rows; row++) {
			this.writeRowNumber(layout, row);
			for (let i = 0; i < this.header.length; i++) {
				if (i > 0) output.u8(32);
				this.writeValue(layout, i, row);
			}
			output.u8(10);
		}
	}

	protected override writeSuffix(): void {
		if (this.rows >= this.settings.pretty.maxRows) this.output.text(`\nShowed first ${this.settings.pretty.maxRows}.\n`);
	}
}
