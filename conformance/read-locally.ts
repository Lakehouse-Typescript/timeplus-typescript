/** Reads the data of a case with our own code. */
import type { Header } from "../src/common/block.ts";
import { bytesToString, decodeUtf8, encodeUtf8 } from "../src/common/bstr.ts";
import { DbError, toDbError } from "../src/common/errors.ts";
import { Settings } from "../src/common/settings.ts";
import { LocalEngine } from "../src/engine.ts";
import { canInferSchema, createOutput, formatSettingsFrom, type InputParams, inferSchema, readBlocks } from "../src/formats/index.ts";
import { QueryContext, Session } from "../src/interpreter/context.ts";
import { inputParams } from "../src/interpreter/statements/insert.ts";
import { parseColumns } from "../src/parser/index.ts";
import { changeFormatSettings } from "../src/serialization/index.ts";
import { makeType } from "../src/types/index.ts";
import { type InputCase, templates } from "./input-cases.ts";

function headerOf(structure: string): Header {
	return parseColumns(encodeUtf8(structure)).map(({ name, type }) => ({ name, type: makeType(type!) }));
}

function* chunks(bytes: Uint8Array, size: number): Generator<Uint8Array> {
	for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
}

const session = new Session(new LocalEngine(), "proton");

/** The rows, or the found columns if the case has no structure, or the error. With a size the data come in pieces. */
export async function readLocally(
	{ format, structure, settings = {} }: Omit<InputCase, "data">,
	data: Uint8Array,
	source: string,
	size = 0,
): Promise<string> {
	try {
		const own = new Settings();
		for (const [name, value] of Object.entries(settings)) own.set(name, encodeUtf8(String(value)));
		const formatSettings = changeFormatSettings(formatSettingsFrom(own), { schema: { readFile: (name) => templates[name]! } });
		if (structure === undefined) {
			if (!canInferSchema(format)) {
				throw new DbError(
					"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
					"Function 'url' allows automatic structure determination only for formats that support schema inference and for Distributed format in function 'file'",
				);
			}
			const { columns } = await inferSchema(format, size > 0 ? chunks(data, size) : data, formatSettings);
			return columns.map(({ name, type }) => `${name}\t${type.name}\n`).join("");
		}
		const header = headerOf(structure);
		const output = createOutput("TSV", header, formatSettingsFrom(new Settings()));
		const params: InputParams = { ...inputParams(new QueryContext(session, { settings: own })), source };
		const pieces = size > 0 ? chunks(data, size) : data;
		for await (const { block } of readBlocks(format, header, pieces, formatSettings, { ...params, pieceSize: size })) output.write(block);
		output.finish();
		return decodeUtf8(bytesToString(output.take()));
	} catch (error) {
		const failure = toDbError(error);
		if (failure.codeName === "STD_EXCEPTION") return `${(error as Error).stack}`;
		return decodeUtf8(failure.display());
	}
}

/** Takes out what depends on the way that data went through the server. */
export const cleaned = (text: string): string =>
	text
		.replace(/^(?!Code: )[\s\S]*?(?=Code: \d+\. DB::)/, "")
		.replace(/ \(version 3[^)]*\)/g, "")
		.replace(/\s+$/, "")
		.replace(/: while executing 'FUNCTION .*'(?=: While|\. \(| \()/, "")
		.replace(/: While executing [A-Za-z]+(?=: While|: \(in file|\. \(|: \(at row)/g, "")
		.replace(/\.*( \([A-Z0-9_]+\))$/, "$1");
