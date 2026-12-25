import { ByteReader } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import { findFormat } from "../../formats/registry.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { ColumnsDescription } from "../columns.ts";
import type { ExternalSettings } from "./settings.ts";

/** Finds the columns of a stream of messages in the schema of its format, which may be a file or on a server. */
export async function inferMessageColumns(settings: ExternalSettings, context: QueryContext): Promise<ColumnsDescription> {
	const format = settings.string("data_format");
	if (format === "") {
		throw new DbError(
			"INCORRECT_QUERY",
			"Incorrect CREATE query: required list of column descriptions or data format setting to infer schema",
		);
	}
	const formatSettings = settings.messageSettings(context);
	const { createSchemaReader, hasFixedColumns } = findFormat(format);
	if (!createSchemaReader || !hasFixedColumns) throw new DbError("BAD_ARGUMENTS", `Format does not have schema reader: ${format}`);
	const columns = await createSchemaReader(formatSettings).read(new ByteReader(new Uint8Array(0)), 0);
	if (columns.length === 0) {
		const place = `stream_type=${settings.string("type")} data_format=${format}`;
		throw new DbError("BAD_ARGUMENTS", `Can not infer column descriptions from format settings: ${place}`);
	}
	return ColumnsDescription.of(columns);
}
