/**
 * Reads the same data here and with a running Proton, and shows where the results differ: `node conformance/formats-input.ts [format…]`.
 * Wrong data can crash Proton, so its address has to be given in PROTON_URL: take a server that nobody else uses. PROTON_SCHEMAS is its directory
 * for format schemas. With `--save=file` as first argument, the answers of Proton are written for the unit tests.
 */
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { stringToBytes } from "../src/common/bstr.ts";
import { type InputCase, inputCases, templates } from "./input-cases.ts";
import { cleaned, readLocally } from "./read-locally.ts";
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

const [action, ...rest] = process.argv.slice(2);
const answers = action?.startsWith("--save=") ? action.slice(7) : undefined;
const wanted = answers ? rest : process.argv.slice(2);
/** One line for each case: format, structure, settings, data and the answer of Proton, of errors only the first line. */
const lines: string[] = [];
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
			const here = cleaned(await readLocally(one, data, address(id)));
			const there = cleaned(await withinSeconds(20, theirs(one, id)));
			const isError = here.startsWith("Code: ");
			const problems: string[] = [];
			if (here !== there) problems.push(`-- here\n${here}\n-- Proton\n${there}`);
			for (const size of [1, 7]) {
				const inPieces = cleaned(await readLocally(one, data, address(id), size));
				if (inPieces !== here && !(isError && inPieces.startsWith("Code: ")))
					problems.push(`-- in pieces of ${size}\n${inPieces}\n-- at once\n${here}`);
			}
			const answer = there.startsWith("Code: ") ? there.replaceAll(address(id), "?").split("\n")[0]! : there;
			lines[id] = JSON.stringify([one.format, one.structure ?? null, one.settings ?? null, text, answer]);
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
if (answers) writeFileSync(answers, `${lines.filter(Boolean).join("\n")}\n`);
server.close();
