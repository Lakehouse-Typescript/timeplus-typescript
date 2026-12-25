import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { cleaned, readLocally, shortened } from "../../conformance/read-locally.ts";
import { blocksFrom, masked, writeLocally } from "../../conformance/write-locally.ts";
import { stringToBytes } from "../../src/common/bstr.ts";
import { parseType } from "../../src/types/index.ts";

interface Line {
	readonly name: string;
	/** What was written, in the format Native; lines with it have nothing else. */
	readonly native?: string;
	readonly format: string;
	readonly settings?: Readonly<Record<string, string>>;
	readonly file?: string;
	readonly columns?: string;
	readonly rows?: string;
	readonly error?: string;
}

// Made by `node conformance/binary-files.ts --save=test/formats/files.jsonl` with a real Proton.
const all = readFileSync(new URL("files.jsonl", import.meta.url), "utf8")
	.trimEnd()
	.split("\n")
	.map((line) => JSON.parse(line) as Line);
const written = new Map(all.filter(({ native }) => native !== undefined).map((line) => [line.name, line]));
const lines = all.filter(({ native }) => native === undefined);

const structureOf = (columns: string): string => columns.replace(/^([^\t\n]*)\t/gm, "`$1` ").replaceAll("\n", ", ");
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
/** The marks between the blocks of a file of Avro are made by chance. */
const withoutMarks = (format: string, text: string): string => (format === "Avro" ? text.replaceAll(text.slice(-32), "mark") : text);

const settings = { input_format_arrow_skip_columns_with_unsupported_types_in_schema_inference: "1" };

/** The columns and the rows of a file. Proton does not look for the columns in files of Avro, so that they have to be given. */
async function read(format: string, bytes: Uint8Array, size: number, given = ""): Promise<[columns: string, rows: string]> {
	const columns = format === "Avro" ? given : cleaned(await readLocally({ format, settings }, bytes, "?", size));
	if (columns.startsWith("Code: ")) return [columns, columns];
	return [columns, shortened(cleaned(await readLocally({ format, structure: structureOf(columns) }, bytes, "?", size)))];
}

for (const [format, files] of Map.groupBy(lines, (line) => line.format)) {
	test(`files of ${format} are read as in Proton`, async () => {
		for (const { name, settings, file, columns, rows } of files) {
			if (file === undefined || rows === undefined) continue;
			const bytes = Uint8Array.from(Buffer.from(file, "base64"));
			for (const size of [0, 300]) {
				const place = `${name} ${JSON.stringify(settings)}, pieces of ${size}`;
				const [ourColumns, ourRows] = await read(format, bytes, size, columns);
				if (columns !== undefined) assert.equal(ourColumns, columns, place);
				assert.equal(ourRows, rows, place);
			}
		}
	});

	test(`files of ${format} are written as in Proton`, async () => {
		for (const { name, settings, file, columns, rows, error } of files) {
			if (!settings) continue;
			const place = `${name} ${JSON.stringify(settings)}`;
			const { native, columns: types } = written.get(name)!;
			const blocks = blocksFrom(Buffer.from(native!, "base64")).filter((block) => block.rows > 0);
			const header = types!.split("\n").map((line) => line.split("\t") as [string, string]);
			const answer = writeLocally(
				format,
				{ blocks, header: header.map(([column, type]) => ({ name: column, type: parseType(type) })) },
				settings,
				"",
			);
			if (error !== undefined) {
				assert.equal(masked(answer), error.replace(/\.$/, ""), place);
				continue;
			}
			const bytes = stringToBytes(answer);
			// Other files are packed, which gives other bytes for the same rows.
			if (/^(none|null)$/.test(Object.values(settings)[0]!)) {
				assert.equal(withoutMarks(format, hex(bytes)), withoutMarks(format, Buffer.from(file!, "base64").toString("hex")), place);
			} else assert.deepEqual(await read(format, bytes, 0, columns), [columns, rows], place);
		}
	});
}
