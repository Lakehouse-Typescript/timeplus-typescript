/**
 * Compares names of C++ symbols with a real Proton: `node conformance/demangle.ts <file> [every]`, where the file has a symbol on each line, as
 * `nm proton | grep -oE '\b_Z.*'` gives them, and `every` picks each n-th of them.
 */
import { readFileSync } from "node:fs";
import { bytesToString } from "../src/common/bstr.ts";
import { demangle } from "../src/common/demangle/index.ts";
import { reference } from "./reference.ts";

const [file, every = "1"] = process.argv.slice(2);
const symbols = readFileSync(file!, "latin1")
	.split("\n")
	.filter((symbol, i) => symbol !== "" && i % Number(every) === 0);
const most = "100000000";
const settings = { allow_introspection_functions: "1", max_query_size: most, max_ast_elements: most, max_expanded_ast_elements: most };
const batch = 5_000;
let different = 0;
for (let i = 0; i < symbols.length; i += batch) {
	const part = symbols.slice(i, i + batch);
	const list = part.map((symbol) => `'${symbol.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`);
	const { bytes, text, code } = await reference(`SELECT demangle(array_join([${list.join()}]))`, "TSVRaw", settings);
	if (code !== 0) throw new Error(text);
	const theirs = bytesToString(bytes).split("\n");
	for (const [k, symbol] of part.entries()) {
		const ours = demangle(symbol) ?? symbol;
		if (ours !== theirs[k] && different++ < 20) console.log(`${symbol}\n    here:   ${ours}\n    Proton: ${theirs[k]}`);
	}
}
console.log(`${symbols.length - different} of ${symbols.length} are the same`);
