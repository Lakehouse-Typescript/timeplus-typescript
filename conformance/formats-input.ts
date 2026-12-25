/**
 * Reads the same data here and with a running Proton, and shows where the results differ: `node conformance/formats-input.ts [format…]`.
 * Wrong data can crash Proton, so its address has to be given in PROTON_URL: take a server that nobody else uses. PROTON_SCHEMAS is its directory
 * for format schemas.
 */
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { Header } from "../src/common/block.ts";
import { bytesToString, decodeUtf8, encodeUtf8, stringToBytes } from "../src/common/bstr.ts";
import { DbError, toDbError } from "../src/common/errors.ts";
import { Settings } from "../src/common/settings.ts";
import { LocalEngine } from "../src/engine.ts";
import { canInferSchema, createOutput, formatSettingsFrom, type InputParams, inferSchema, readBlocks } from "../src/formats/index.ts";
import { QueryContext, Session } from "../src/interpreter/context.ts";
import { inputParams } from "../src/interpreter/statements/insert.ts";
import { parseColumns } from "../src/parser/index.ts";
import { changeFormatSettings } from "../src/serialization/index.ts";
import { makeType } from "../src/types/index.ts";
import { type InputCase, inputCases, templates } from "./input-cases.ts";
import { reference } from "./reference.ts";

if (!process.env.PROTON_URL) throw new Error("PROTON_URL must be the address of a server that may crash");
const schemas = process.env.PROTON_SCHEMAS;
for (const [name, text] of Object.entries(templates)) if (schemas) writeFileSync(`${schemas}/${name}`, stringToBytes(text));
const port = Number(process.env.PORT ?? 18_100 + (process.pid % 900));
const contents: Uint8Array[] = [];
const server = createServer((request, response) => {
	const content = contents[Number(request.url!.slice(1))] ?? new Uint8Array();
	response.setHeader("Content-Length", String(content.length));
	response.end(request.method === "HEAD" ? undefined : content);
});
await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));

const address = (id: number): string => `http://127.0.0.1:${port}/${id}`;
const quote = (text: string): string => `'${text.replace(/[\\']/g, "\\$&")}'`;

function headerOf(structure: string): Header {
	return parseColumns(encodeUtf8(structure)).map(({ name, type }) => ({ name, type: makeType(type!) }));
}

function* chunks(bytes: Uint8Array, size: number): Generator<Uint8Array> {
	for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
}

const session = new Session(new LocalEngine(), "proton");

async function ours({ format, structure, settings = {} }: InputCase, data: Uint8Array, id: number, size = 0): Promise<string> {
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
		const params: InputParams = { ...inputParams(new QueryContext(session, { settings: own })), source: address(id) };
		const source = size > 0 ? chunks(data, size) : data;
		for await (const { block } of readBlocks(format, header, source, formatSettings, { ...params, pieceSize: size })) output.write(block);
		output.finish();
		return decodeUtf8(bytesToString(output.take()));
	} catch (error) {
		const failure = toDbError(error);
		if (failure.codeName === "STD_EXCEPTION") return `${(error as Error).stack}`;
		return decodeUtf8(failure.display());
	}
}

/** Takes out what depends on the way that data went through the server. */
const cleaned = (text: string): string =>
	text
		.replace(/^(?!Code: )[\s\S]*?(?=Code: \d+\. DB::)/, "")
		.replace(/ \(version 3[^)]*\)/g, "")
		.replace(/\s+$/, "")
		.replace(/: while executing 'FUNCTION .*'(?=: While|\. \(| \()/, "")
		.replace(/: While executing [A-Za-z]+(?=: While|: \(in file|\. \(|: \(at row)/g, "")
		.replace(/\.*( \([A-Z0-9_]+\))$/, "$1");

/** Some data send Proton into endless loops. */
function withinSeconds(seconds: number, answer: Promise<string>): Promise<string> {
	const late = new Promise<string>((resolve) => setTimeout(resolve, seconds * 1000, "No answer").unref());
	return Promise.race([answer.catch((error) => `No answer: ${error}`), late]);
}

async function theirs({ format, structure, settings = {} }: InputCase, id: number): Promise<string> {
	const changes = Object.entries(settings).map(([name, value]) => `${name} = ${typeof value === "string" ? quote(value) : value}`);
	const end = changes.length > 0 ? ` settings ${changes.join(", ")}` : "";
	if (structure === undefined) {
		const { text, code } = await reference(`describe url('${address(id)}', '${format}')${end}`, "TSV");
		return code ? text : text.replace(/^([^\t\n]*\t[^\t\n]*)\t.*$/gm, "$1");
	}
	return (await reference(`select * from url('${address(id)}', '${format}', ${quote(structure)})${end}`, "TSV")).text;
}

const wanted = process.argv.slice(2);
let same = 0;
let different = 0;
const work: (() => Promise<void>)[] = [];
for (const one of inputCases) {
	if (wanted.length > 0 && !wanted.some((name) => one.format.startsWith(name))) continue;
	for (const text of one.data) {
		const id = contents.length;
		const data = stringToBytes(text);
		contents.push(data);
		if (one.format.startsWith("Template") && !schemas) continue;
		work.push(async () => {
			const here = cleaned(await ours(one, data, id));
			const there = cleaned(await withinSeconds(20, theirs(one, id)));
			const isError = here.startsWith("Code: ");
			const problems: string[] = [];
			if (here !== there) problems.push(`-- here\n${here}\n-- Proton\n${there}`);
			for (const size of [1, 7]) {
				const inPieces = cleaned(await ours(one, data, id, size));
				if (inPieces !== here && !(isError && inPieces.startsWith("Code: ")))
					problems.push(`-- in pieces of ${size}\n${inPieces}\n-- at once\n${here}`);
			}
			if (problems.length === 0) same++;
			else {
				different++;
				const settings = one.settings ? JSON.stringify(one.settings) : "";
				console.log(`== ${one.format} | ${one.structure ?? "?"} | ${JSON.stringify(text)} ${settings}\n${problems.join("\n")}\n`);
			}
		});
	}
}
while (work.length > 0) await Promise.all(work.splice(0, 16).map((run) => run()));
console.log(`${same} the same, ${different} different`);
server.close();
