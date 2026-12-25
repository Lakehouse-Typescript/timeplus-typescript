import { Block, type Header } from "../common/block.ts";
import { decodeUtf8, encodeUtf8 } from "../common/bstr.ts";
import { NoFileError } from "../common/errors.ts";
import type { ErrorLog, SkippedRow } from "../formats/input-format.ts";
import type { OutputFormat } from "../formats/output-format.ts";
import { createOutput, isOutputFormat } from "../formats/registry.ts";
import { formatSettingsFrom } from "../serialization/index.ts";
import type { OpenFile } from "../storage/files.ts";
import { checkPlace, normalPath, relativePath } from "../storage/user-files.ts";
import { parseType } from "../types/index.ts";
import type { QueryContext } from "./context.ts";

const header: Header = Object.entries({
	time: "datetime",
	database: "nullable(string)",
	table: "nullable(string)",
	offset: "uint32",
	reason: "string",
	raw_data: "string",
}).map(([name, type]) => ({ name, type: parseType(type) }));

/** Rows that an input could not read, in a file of the user, for `input_format_record_errors_file_path`. */
export class FileOfErrors implements ErrorLog {
	readonly #output: OutputFormat;
	readonly #file: OpenFile;
	readonly #database: string | null;
	readonly #table: string | null;
	#isOpen = true;

	constructor(path: string, context: QueryContext) {
		const { userFiles } = context.engine;
		const { files, folder } = userFiles;
		let place = normalPath(`${folder}/${decodeUtf8(path)}`);
		checkPlace(userFiles, place, false);
		while (files.exists(relativePath(userFiles, place))) place += "_new";
		const own = relativePath(userFiles, place);
		const above = own.slice(0, Math.max(0, own.lastIndexOf("/")));
		if (place.slice(0, place.lastIndexOf("/")) !== folder && !files.isFolder(above)) {
			throw new NoFileError(encodeUtf8(place));
		}
		const wanted = context.settings.string("errors_output_format");
		this.#output = createOutput(isOutputFormat(wanted) ? wanted : "CSV", header, formatSettingsFrom(context.settings));
		this.#file = files.open(own, "write");
		this.#database = context.insertTable?.id.database ?? null;
		this.#table = context.insertTable?.id.name ?? null;
		context.onEnd(() => this.finish());
	}

	add({ row, reason, data }: SkippedRow): void {
		const values = [Math.floor(Date.now() / 1000), this.#database, this.#table, row, reason, data];
		this.#output.write(
			new Block(
				header.map((column, i) => ({ ...column, column: column.type.constant(values[i]!, 1).full() })),
				1,
			),
		);
		this.#save();
	}

	#save(): void {
		this.#file.append(this.#output.take());
	}

	finish(): void {
		if (!this.#isOpen) return;
		this.#isOpen = false;
		this.#output.finish();
		this.#save();
		this.#file.close();
	}
}
