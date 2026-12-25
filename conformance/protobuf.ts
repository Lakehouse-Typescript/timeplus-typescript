/**
 * Compares schemas and values of Protobuf with a running Proton: `node conformance/protobuf.ts [--only=regex] [--part=i/n]`.
 * PROTON_URL is the address of a server that may crash, and PROTON_SCHEMAS the folder in which it looks for schemas.
 * `--mutations=n --seed=s` takes schemas with one mistake or change instead of the cases.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { decodeUtf8 } from "../src/common/bstr.ts";
import { cases, type ProtobufCase } from "./protobuf-cases.ts";
import { schemas } from "./protobuf-schemas.ts";
import { cleaned, readLocally } from "./read-locally.ts";
import { reference } from "./reference.ts";
import { blocksFrom, masked, writeLocally } from "./write-locally.ts";

const { PROTON_URL, PROTON_SCHEMAS } = process.env;
if (!PROTON_URL || !PROTON_SCHEMAS) throw new Error("PROTON_URL and PROTON_SCHEMAS must name a server that may crash, and its schemas");
const args = process.argv.slice(2);
const option = (name: string): string | undefined => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const only = new RegExp(option("only") ?? "");
const [part, parts] = (option("part") ?? "0/1").split("/").map(Number) as [number, number];

const folder = `conformance_${process.pid}`;
mkdirSync(`${PROTON_SCHEMAS}/${folder}`, { recursive: true });
const contents: Uint8Array[] = [];
const server = createServer((request, response) => {
	const content = contents[Number(request.url!.slice(1))] ?? new Uint8Array();
	response.setHeader("Content-Length", String(content.length));
	response.end(request.method === "HEAD" ? undefined : content);
});
const port = Number(process.env.PORT ?? 18_100 + (process.pid % 900));
await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));

const counts = { same: 0, errors: 0, different: 0 };
const cut = (text: string): string => (text.length > 600 ? `${text.slice(0, 600)}…` : text);
/** Texts of rows as they can be shown. */
const visible = (text: string): string =>
	cut(text.replace(/[^\n -~]/g, (letter) => `\\x${letter.charCodeAt(0).toString(16).padStart(2, "0")}`));

function report(name: string, what: string, here: string, there: string): void {
	if (here === there) {
		counts.same++;
		if (there.startsWith("Code: ")) counts.errors++;
		return;
	}
	counts.different++;
	console.log(`== ${name} | ${what}\n-- ours\n${visible(here)}\n-- theirs\n${visible(there)}\n`);
}

const quote = (text: string): string => `'${text.replace(/[\\']/g, "\\$&")}'`;
/** What differs in errors from run to run, and what tells where the data are from. */
const plain = (text: string): string =>
	masked(cleaned(text))
		.replace(/: \(in file\/uri [^)]*\)|\(at row \d+\)|\s+/g, " ")
		.trim();
let schemaCount = 0;

/** Writes a file with a schema, and lets Proton forget the ones before. */
async function useSchema(text: string): Promise<string> {
	const { text: answer, code } = await reference(
		"create or replace format schema conformance_reset as 'syntax = \"proto3\";' type Protobuf",
		"TSV",
	);
	if (code) throw new Error(answer);
	const name = `${folder}/s${schemaCount++}`;
	writeFileSync(`${PROTON_SCHEMAS}/${name}.proto`, text, "latin1");
	return name;
}

async function describe(name: string, path: string, format: string, message: string): Promise<void> {
	const settings = { format_schema: `${path}:${message}` };
	const address = `http://127.0.0.1:${port}/x`;
	const ours = plain(await readLocally({ format, settings }, new Uint8Array(0), address));
	// Proton does not survive this.
	if (ours.includes("contains itself")) return;
	const { text, code } = await reference(
		`describe url('${address}', '${format}') settings format_schema = ${quote(settings.format_schema)}`,
		"TSVRaw",
	);
	const theirs = code ? text : text.replace(/^([^\t\n]*\t[^\t\n]*)\t.*$/gm, "$1");
	report(name, "structure", ours, plain(theirs));
}

async function check({
	schema,
	message = "M",
	format = "ProtobufSingle",
	settings = {},
	writes = [],
	reads = [],
}: ProtobufCase): Promise<void> {
	const path = await useSchema(/^\s*(syntax|edition)\b/.test(schema) ? schema : `syntax = "proto3";\n${schema}`);
	const all = { ...settings, format_schema: `${path}:${message}` };
	await describe(schema.slice(0, 80), path, format, message);
	const end = Object.entries({ flatten_nested: "0", max_threads: "1", ...all })
		.map(([key, value]) => `${key} = ${quote(value)}`)
		.join(", ");
	const read = async (structure: string, bytes: Uint8Array): Promise<void> => {
		const address = `http://127.0.0.1:${port}/${contents.push(bytes) - 1}`;
		const { text } = await reference(`select * from url('${address}', '${format}', ${quote(structure)}) settings ${end}`, "TSV");
		const ours = await readLocally({ format, structure, settings: all }, bytes, address);
		report(structure, `read ${Buffer.from(bytes).toString("hex").slice(0, 200)}`, plain(ours), plain(text));
	};
	for (const select of writes) {
		const sql = `select ${select}`;
		const theirs = await reference(sql, format, all);
		const native = await reference(`${sql} settings flatten_nested = 0`, "Native");
		if (native.code || native.bytes.length === 0) {
			console.log(`== ${sql} | no values: ${native.text}`);
			continue;
		}
		const blocks = blocksFrom(native.bytes);
		const header = blocks[0]!.header;
		const ours = writeLocally(format, { blocks: blocks.filter(({ rows }) => rows > 0), header }, all, "");
		const isError = theirs.code !== 0 || ours.startsWith("Code: ");
		const show = (text: string): string => (isError ? plain(text) : text);
		report(sql, "write", show(ours), show(theirs.code ? theirs.text : latin1(theirs.bytes)));
		if (isError) continue;
		const structure = header.map(({ name, type }) => `\`${name}\` ${type.name}`).join(", ");
		await read(decodeUtf8(structure), theirs.bytes);
	}
	for (const [structure, hex] of reads) await read(structure, new Uint8Array(Buffer.from(hex.replaceAll(" ", ""), "hex")));
}

const latin1 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("latin1");

/** Numbers that look random and are the same for the same seed. */
function randomNumbers(seed: number): (limit: number) => number {
	let state = seed >>> 0;
	return (limit) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return Math.floor((state / 2 ** 32) * limit);
	};
}

const tokens = (text: string): string[] => text.match(/"(?:[^"\\\n]|\\.)*"|\/\/[^\n]*|\w+|\s+|[^\w\s]/g) ?? [];

/** Takes away, doubles or changes a word of a schema. */
function mutated(random: (limit: number) => number): string {
	const words = tokens(schemas[random(schemas.length)]!);
	const others = tokens(schemas[random(schemas.length)]!);
	const at = random(words.length);
	const other = others[random(others.length)]!;
	const changes = [[], [words[at]!, words[at]!], [other], [words[at]!, other], [words[(at + 2) % words.length]!]];
	words.splice(at, 1, ...changes[random(changes.length)]!);
	return words.join("");
}

try {
	const mutations = Number(option("mutations") ?? 0);
	if (mutations > 0) {
		const random = randomNumbers(Number(option("seed") ?? 1));
		for (let i = 0; i < mutations; i++) {
			const text = mutated(random);
			const before = counts.different;
			await describe("mutation", await useSchema(text), "ProtobufSingle", "M");
			if (counts.different > before) console.log(`${text}\n`);
		}
	} else {
		const chosen: ProtobufCase[] = [...cases, ...schemas.map((schema) => ({ schema }))].filter(({ schema }) => only.test(schema));
		for (const [i, one] of chosen.entries()) if (i % parts === part) await check(one);
	}
} finally {
	server.close();
	rmSync(`${PROTON_SCHEMAS}/${folder}`, { recursive: true });
}
console.log(`${counts.same} same (${counts.errors} errors), ${counts.different} different`);
process.exit(counts.different === 0 ? 0 : 1);
