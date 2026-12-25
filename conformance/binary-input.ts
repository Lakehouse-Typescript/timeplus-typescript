/**
 * Reads files of a binary format here and with a running Proton, and shows where the results differ:
 * `node conformance/binary-input.ts Parquet file…`. Files can crash Proton, so its address has to be given in PROTON_URL: take a server that
 * nobody else uses. `file.columns` next to a file has the structure to read it with. `--set=name=value` changes a setting, `--short` cuts what is shown.
 */
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { basename } from "node:path";
import { cleaned, readLocally } from "./read-locally.ts";
import { reference } from "./reference.ts";

if (!process.env.PROTON_URL) throw new Error("PROTON_URL must be the address of a server that may crash");
const args = process.argv.slice(2);
const options = args.filter((arg) => arg.startsWith("--"));
const [format, ...files] = args.filter((arg) => !arg.startsWith("--")) as [string, ...string[]];
const settings = Object.fromEntries(
	options.filter((option) => option.startsWith("--set=")).map((option) => option.slice(6).split(/=(.*)/s).slice(0, 2) as [string, string]),
);
const width = options.includes("--short") ? 300 : 3000;

const contents: Uint8Array[] = [];
const server = createServer((request, response) => {
	const content = contents[Number(request.url!.slice(1))] ?? new Uint8Array();
	response.setHeader("Content-Length", String(content.length));
	response.end(request.method === "HEAD" ? undefined : content);
});
const port = Number(process.env.PORT ?? 18_100 + (process.pid % 900));
await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));

const quote = (text: string): string => `'${text.replace(/[\\']/g, "\\$&")}'`;
const changes = Object.entries(settings).map(([name, value]) => `${name} = ${/^\d+$/.test(value) ? value : quote(value)}`);
const end = ` settings ${["input_format_parquet_preserve_order = 1", "flatten_nested = 0", ...changes].join(", ")}`;

/** Shows the lines from the first difference on. */
function difference(here: string, there: string): string {
	const ours = here.split("\n");
	const theirs = there.split("\n");
	const at = ours.findIndex((line, i) => line !== theirs[i]);
	const from = at < 0 ? ours.length : at;
	const show = (lines: string[]): string =>
		lines
			.slice(from, from + 3)
			.join("\n")
			.slice(0, width);
	return `line ${from + 1} of ${ours.length} and ${theirs.length}\n-- here\n${show(ours)}\n-- Proton\n${show(theirs)}`;
}

let same = 0;
let different = 0;
for (const file of files) {
	const data = new Uint8Array(readFileSync(file));
	const id = contents.push(data) - 1;
	const address = `http://127.0.0.1:${port}/${id}`;
	const report = (what: string, here: string, there: string): void => {
		if (here === there) same++;
		else {
			different++;
			console.log(`== ${basename(file)} | ${what} | ${difference(here, there)}\n`);
		}
	};
	const { text, code } = await reference(`describe url('${address}', '${format}')${end}`, "TSVRaw");
	const described = cleaned(code ? text : text.replace(/^([^\t\n]*\t[^\t\n]*)\t.*$/gm, "$1"));
	report("describe", cleaned(await readLocally({ format, settings }, data, address)), described);
	const structures = existsSync(`${file}.columns`) ? [...readFileSync(`${file}.columns`, "latin1").trim().split("\n")] : [];
	if (!code) {
		structures.push(
			described
				.split("\n")
				.map((line) => line.split("\t"))
				.map(([name, type]) => `\`${name}\` ${type}`)
				.join(", "),
		);
	}
	for (const structure of structures) {
		const answer = await reference(`select * from url('${address}', '${format}', ${quote(structure)})${end}`, "TSV");
		report(structure.slice(0, 200), cleaned(await readLocally({ format, structure, settings }, data, address)), cleaned(answer.text));
	}
}
server.close();
console.log(`${same} same, ${different} different`);
process.exit(different === 0 ? 0 : 1);
