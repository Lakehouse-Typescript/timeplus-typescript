import { DbError } from "../../common/errors.ts";
import { findFormat, requireFormatOfFile } from "../../formats/registry.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { FunctionCall } from "../../parser/ast.ts";
import { cloneNode, formatNode } from "../../parser/index.ts";
import { formatSettingsFrom } from "../../serialization/index.ts";
import { ColumnsDescription } from "../columns.ts";
import { type DataFormat, textArgument, userFileTable } from "../engines/file.ts";
import { columnsFromText } from "../make-columns.ts";
import { metadataOf } from "../rows-table.ts";
import { registerTableFunctions, type TableFunctionPlace } from "./registry.ts";
import { functionId } from "./simple.ts";

/** What functions such as `file` and `url` are called with: a name, and how to read what is there. */
export interface FileArguments {
	readonly name: string;
	readonly format: DataFormat;
	/** Nothing if the data has to tell its columns. */
	readonly columns: ColumnsDescription;
}

/** Reads `(name, format, structure, compression)`, of which all but the first may be left out or `auto`. */
export async function readFileArguments(
	call: FunctionCall,
	context: QueryContext,
	place: TableFunctionPlace,
	pathOf: (name: string) => string = (name) => name,
): Promise<FileArguments> {
	const args = call.args.map(cloneNode);
	const wrongNumber = (message: string): DbError => new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `Function '${call.name}' ${message}`);
	if (args.length === 0) throw wrongNumber("requires at least 1 argument");
	const name = await textArgument(args, 0, "source", context);
	let format = args.length > 1 ? await textArgument(args, 1, "format", context) : "auto";
	if (format === "auto") format = requireFormatOfFile(pathOf(name));
	const { createSchemaReader, canReadSomeColumns } = findFormat(format);
	const checkInfers = (): void => {
		if (createSchemaReader) return;
		throw wrongNumber(
			"allows automatic structure determination only for formats that support schema inference and for Distributed format in function 'file'",
		);
	};
	let structure = "auto";
	if (args.length <= 2) checkInfers();
	else {
		if (args.length > 4) {
			throw wrongNumber(
				"requires 1, 2, 3 or 4 arguments: filename, format (default auto), structure (default auto) and compression method (default auto)",
			);
		}
		structure = await textArgument(args, 2, "structure", context);
		if (structure === "auto") checkInfers();
		if (structure === "") {
			throw new DbError(
				"BAD_ARGUMENTS",
				`Stream structure is empty for function '${formatNode(call)}'. If you want to use automatic schema inference, use 'auto'`,
			);
		}
	}
	const compression = args.length > 3 ? await textArgument(args, 3, "compression_method", context) : "auto";
	const readsSome = (): boolean => canReadSomeColumns?.(formatSettingsFrom(context.settings)) ?? false;
	const columns = structure === "auto" ? await place.columns?.(readsSome()) : await columnsFromText(structure, context);
	return { name, format: { name: format, compression }, columns: columns ?? new ColumnsDescription([]) };
}

registerTableFunctions({
	name: "file",
	async execute(call, context, place) {
		const { name, format, columns } = await readFileArguments(call, context, place);
		const rule = context.settings.string("rename_files_after_processing");
		return userFileTable(functionId(call), metadataOf(columns), name, format, context, rule);
	},
});
