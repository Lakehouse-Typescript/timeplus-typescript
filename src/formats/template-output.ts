import type { Column } from "../columns/index.ts";
import type { Block, Header } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import { type EscapingRule, type FormatSettings, getSerialization, type Serialization } from "../serialization/index.ts";
import { type DataType, types } from "../types/index.ts";
import { modeOfRule } from "./escaping-rules.ts";
import { fullColumns, OutputFormat } from "./output-format.ts";
import { TemplateString } from "./template-string.ts";

/** What a template for a whole result can hold. */
const parts = ["data", "totals", "min", "max", "rows", "rows_before_limit", "time", "rows_read", "bytes_read"] as const;
/** The first four are made of rows, the others are numbers. */
const rowParts = 4;

function resultTemplate(settings: FormatSettings): TemplateString {
	const { resultset, resultsetFormat } = settings.template;
	const findPart = (name: string): number => {
		const index = (parts as readonly string[]).indexOf(name);
		if (index < 0) throw new DbError("SYNTAX_ERROR", `Unknown output part ${name}`);
		return index;
	};
	if (resultset === "") return new TemplateString(resultsetFormat === "" ? "$" + "{data}" : resultsetFormat, findPart);
	const template = TemplateString.fromFile(resultset, settings, findPart);
	if (resultsetFormat !== "") {
		throw new DbError(
			"INVALID_TEMPLATE_FORMAT",
			"Expected either format_template_resultset or format_template_resultset_format, but not both",
		);
	}
	return template;
}

function rowTemplate(header: Header, settings: FormatSettings): TemplateString {
	const { row, rowFormat } = settings.template;
	const findColumn = (name: string): number => {
		const index = header.findIndex((column) => column.name === name);
		if (index < 0) {
			throw new DbError(
				"NOT_FOUND_COLUMN_IN_BLOCK",
				`Not found column ${name} in block. There are only columns: ${header.map((column) => column.name).join(", ")}`,
			);
		}
		return index;
	};
	if (row === "") return new TemplateString(rowFormat, findColumn);
	const template = TemplateString.fromFile(row, settings, findColumn);
	if (rowFormat !== "") {
		throw new DbError("INVALID_TEMPLATE_FORMAT", "Expected either format_template_row or format_template_row_format, but not both");
	}
	return template;
}

/** `Template`: the user says how rows and the whole result look. */
export class TemplateOutput extends OutputFormat {
	readonly #result: TemplateString;
	readonly #row: TemplateString;
	readonly #serializations: readonly Serialization[];
	#rows = 0;
	#totals: readonly Column[] | undefined;
	#extremes: readonly Column[] | undefined;

	constructor(header: Header, settings: FormatSettings) {
		super(header, settings);
		this.#serializations = header.map(({ type }) => getSerialization(type));
		this.#result = resultTemplate(settings);
		this.#row = rowTemplate(header, settings);
		this.#checkResult();
		this.#checkRow();
	}

	#checkResult(): void {
		const template: TemplateString = this.#result;
		let data = -1;
		template.columns.forEach((part, i) => {
			if (part === undefined) template.fail("Output part name cannot be empty.", i);
			if (part >= parts.length) template.fail("Invalid output part", i);
			if (part === 0) data = i;
			const hasRule = template.rules[i] !== "None";
			if (part < rowParts && hasRule) template.fail("Serialization type for data, totals, min and max must be empty or None", i);
			if (part >= rowParts && !hasRule) {
				template.fail("Serialization type for output part rows, rows_before_limit, time, rows_read or bytes_read is not specified", i);
			}
		});
		if (data !== 0) template.fail("$" + "{data} must be the first output part", 0);
	}

	#checkRow(): void {
		const template: TemplateString = this.#row;
		if (template.fields === 0) template.fail("No columns specified", 0);
		template.columns.forEach((column, i) => {
			if (column === undefined) template.fail("Cannot skip format field for output, it's a bug.", i);
			if (column >= this.header.length) {
				template.fail(`Column index ${column} must be less then number of columns (${this.header.length})`, i);
			}
			if (template.rules[i] === "None") template.fail("Serialization type for file column is not specified", i);
		});
	}

	#writeRow(columns: readonly Column[], row: number): void {
		const { delimiters, rules, columns: indexes } = this.#row;
		indexes.forEach((index, i) => {
			this.output.text(delimiters[i]!);
			this.#serializations[index!]!.writeText(modeOfRule(rules[i]!), columns[index!]!, row, this.output, this.settings);
		});
		this.output.text(delimiters[indexes.length]!);
	}

	override reset(): void {
		super.reset();
		this.#rows = 0;
		this.#totals = undefined;
		this.#extremes = undefined;
	}

	protected override writePrefix(): void {
		this.output.text(this.#result.delimiters[0]!);
	}

	protected writeBlock(block: Block): void {
		const columns = fullColumns(block);
		for (let row = 0; row < block.rows; row++) {
			if (this.#rows > 0) this.output.text(this.settings.template.rowsBetween);
			this.#writeRow(columns, row);
			this.#rows++;
		}
	}

	protected override writeTotals(block: Block): void {
		this.#totals = fullColumns(block);
	}

	protected override writeExtremes(block: Block): void {
		this.#extremes = fullColumns(block);
	}

	#writeNumber(type: DataType, value: number, rule: EscapingRule): void {
		const builder = type.createColumn().builder(1);
		builder.append(type.id === "float64" ? value : BigInt(value));
		getSerialization(type).writeText(modeOfRule(rule), builder.finish(), 0, this.output, this.settings);
	}

	#writePart(field: number): void {
		const template = this.#result;
		const rule = template.rules[field]!;
		const need = <T>(value: T | undefined, what: string): T => value ?? template.fail(`Cannot print ${what} for this request`, field);
		switch (parts[template.columns[field]!]) {
			case "totals":
				this.#writeRow(need(this.#totals, "totals"), 0);
				break;
			case "min":
				this.#writeRow(need(this.#extremes, "extremes"), 0);
				break;
			case "max":
				this.#writeRow(need(this.#extremes, "extremes"), 1);
				break;
			case "rows":
				this.#writeNumber(types.uint64, this.#rows, rule);
				break;
			case "rows_before_limit":
				this.#writeNumber(types.uint64, need(this.rowsBeforeLimit, "rows_before_limit"), rule);
				break;
			case "time":
				this.#writeNumber(types.float64, this.elapsed, rule);
				break;
			case "rows_read":
				this.#writeNumber(types.uint64, this.progress.readRows, rule);
				break;
			case "bytes_read":
				this.#writeNumber(types.uint64, this.progress.readBytes, rule);
				break;
		}
	}

	protected override writeEnd(): void {
		for (let i = 0; i < this.#result.fields; i++) {
			this.#writePart(i);
			this.output.text(this.#result.delimiters[i + 1]!);
		}
	}
}
