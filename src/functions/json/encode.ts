/** Rows and values as JSON, and as text in any format. */
import { type Column, ColumnArray, ColumnConst, ColumnObject, ColumnString, ColumnTuple, StringBuilder } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import type { ByteString } from "../../common/bstr.ts";
import { ByteWriter } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import { JsonEachRowOutput } from "../../formats/json-output.ts";
import { RowOutputFormat } from "../../formats/output-format.ts";
import { createOutput } from "../../formats/registry.ts";
import { fixUtf8 } from "../../formats/utf8.ts";
import { changeFormatSettings, type FormatSettings, getSerialization, serializationOf } from "../../serialization/index.ts";
import { jsonInserter } from "../../serialization/json-extract.ts";
import { type DataType, JsonType, types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import type { Argument, ArgumentInfo, FunctionContext, FunctionDefinition } from "../function.ts";
import { formatSettingsOf } from "./base.ts";

const headerOf = (args: readonly Argument[]): Header => args.map(({ name, type }) => ({ name, type }));

/** Writes rows as objects, without anything between them. */
class RowEncoder extends JsonEachRowOutput {
	constructor(header: Header, settings: FormatSettings) {
		super(header, changeFormatSettings(settings, { json: { arrayOfRows: true } }), false);
	}

	encode(columns: readonly Column[], row: number): ByteWriter {
		this.output.clear();
		this.writeRow(columns, row);
		if (this.checksUtf8) fixUtf8(this.output, 0);
		return this.output;
	}
}

function duplicatePath(names: readonly string[]): string | undefined {
	return names.find((name, i) => names.indexOf(name) < i);
}

/** The format that a constant names. */
function rowFormat(name: string, args: readonly ArgumentInfo[], context: FunctionContext): RowOutputFormat {
	const [{ type, constant } = {}, ...columns] = args;
	if (!type || columns.length === 0) {
		throw new DbError(
			"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
			`Function ${name} requires at least two arguments: the format name and its output expression(s)`,
		);
	}
	if (type.id !== "string" || !constant) throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `First argument to ${name} must be a format name`);
	const format = constant.get(0) as ByteString;
	const output = createOutput(format, columns, formatSettingsOf(context));
	if (output instanceof RowOutputFormat && output.writesRows) return output;
	throw new DbError("BAD_ARGUMENTS", `Cannot turn rows into a ${format} format strings. ${name} function supports only row output formats`);
}

function formatRow(name: string, keepsLineEnd: boolean): FunctionDefinition {
	return {
		name,
		ownNulls: true,
		constantArguments: [0],
		returnType(args, context) {
			rowFormat(name, args, context);
			return types.string;
		},
		execute(args, _resultType, rows, context) {
			const infos = args.map((arg) => ({ ...arg, constant: arg.column.isConst ? arg.column : undefined }));
			const format = rowFormat(name, infos, context);
			const columns = args.slice(1).map(({ column }) => column.full());
			const output = new StringBuilder(rows);
			for (let row = 0; row < rows; row++) {
				format.writeOnly(columns, row);
				const { bytes, length } = format.output;
				// The last byte goes away even if it is no line end.
				output.appendBytes(bytes, 0, keepsLineEnd ? length : Math.max(length - 1, 0));
			}
			return output.finish();
		},
	};
}

register(
	{
		name: "to_json_string",
		arity: 1,
		category: "JSON",
		dynamicResult: types.string,
		returnType: () => types.string,
		execute([arg], _resultType, rows, context) {
			const settings = formatSettingsOf(context);
			const serialization = getSerialization(arg!.type);
			const column = arg!.column.full();
			const text = new ByteWriter();
			const output = new StringBuilder(rows);
			for (let row = 0; row < rows; row++) {
				text.clear();
				serialization.writeText("json", column, row, text, settings);
				output.appendBytes(text.bytes, 0, text.length);
			}
			return output.finish();
		},
	},
	{
		name: "json_encode",
		category: "JSON",
		ownNulls: true,
		returnType: () => types.string,
		execute(args, _resultType, rows, context) {
			if (args.length === 0) return new ColumnConst(ColumnString.of([""]), rows);
			const encoder = new RowEncoder(headerOf(args), formatSettingsOf(context));
			const columns = args.map(({ column }) => column.full());
			const output = new StringBuilder(rows);
			for (let row = 0; row < rows; row++) {
				const { bytes, length } = encoder.encode(columns, row);
				output.appendBytes(bytes, 0, length);
			}
			return output.finish();
		},
	},
	{
		name: "json_cast",
		category: "JSON",
		ownNulls: true,
		returnType(args): DataType {
			const duplicate = duplicatePath(args.map(({ name }) => name));
			if (duplicate !== undefined) {
				throw new DbError("INCORRECT_DATA", `Cannot construct json type: Duplicate path found: ${duplicate}`);
			}
			return new JsonType({ typedPaths: args.map(({ name, type }) => [name, type] as const) });
		},
		execute(args, resultType, rows) {
			for (const { type } of args) jsonInserter(type, "JSON serialization", serializationOf);
			const none = new ColumnTuple([ColumnString.of([]), ColumnString.of([])]);
			const typed = args.map(({ name, column }): [string, Column] => [name, column.full()]);
			return new ColumnObject(typed, [], new ColumnArray(new Uint32Array(rows + 1), none), resultType as JsonType);
		},
	},
	formatRow("format_row", true),
	formatRow("format_row_no_newline", false),
);
