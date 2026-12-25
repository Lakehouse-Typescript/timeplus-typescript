/**
 * Writes `src/storage/system/function-docs.ts` and `src/storage/system/lists.ts` from the system tables of a running Proton:
 * node scripts/generate-system-lists.ts
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

function rowsOf<Row>(query: string): Row[] {
	const output = execFileSync("proton", ["client", "-q", `${query} FORMAT JSONCompactEachRow`], { encoding: "utf8", maxBuffer: 1 << 26 });
	const lines = output.split("\n").filter((line) => line !== "");
	return lines.map((line) => JSON.parse(line) as Row);
}

function write(file: string, text: string): void {
	writeFileSync(new URL(`../src/storage/system/${file}`, import.meta.url), text);
}

const list = (rows: readonly unknown[]): string => rows.map((row) => `\t${JSON.stringify(row)},`).join("\n");
const note = "Made by scripts/generate-system-lists.ts.";

const docs = rowsOf<string[]>(
	"SELECT name, description, syntax, arguments, returned_value, examples, categories FROM system.functions WHERE description != '' ORDER BY name",
);
const docsOf = ([, description, syntax, args, returned, examples, categories]: string[]) =>
	Object.fromEntries(Object.entries({ description, syntax, args, returned, examples, categories }).filter(([, text]) => text !== ""));
write(
	"function-docs.ts",
	`/** What \`system.functions\` says about a function. */
export interface FunctionDocs {
	readonly description: string;
	readonly syntax?: string;
	readonly args?: string;
	readonly returned?: string;
	readonly examples?: string;
	readonly categories?: string;
}

/** Descriptions of functions by name. ${note} */
export const functionDocs: Readonly<Record<string, FunctionDocs>> = {
${docs.map((row) => `\t${row[0]}: ${JSON.stringify(docsOf(row))},`).join("\n")}
};
`,
);

const settings = rowsOf<string[]>("SELECT name, type, default, description, if(changed = 1, value, null) FROM system.server_settings").map(
	(row) => (row[4] === null ? row.slice(0, 4) : row),
);
const families = rowsOf<[string, number, string]>("SELECT name, case_insensitive, alias_to FROM system.data_type_families");
const licenses = rowsOf<string[]>("SELECT library_name, license_type, license_path FROM system.licenses");
const options = rowsOf<string[]>("SELECT name FROM system.build_options").flat();
write(
	"lists.ts",
	`/** Lists that do not change while a server runs. ${note} */

/** Settings of a server. Those that the default configuration sets have a value of their own at the end. */
export const serverSettings: readonly (readonly [name: string, type: string, byDefault: string, description: string, value?: string])[] = [
${list(settings)}
];

export const typeFamilies: readonly (readonly [name: string, anyCase: number, aliasOf: string])[] = [
${list(families)}
];

/** Libraries that Proton is made of. */
export const licenses: readonly (readonly [library: string, type: string, path: string])[] = [
${list(licenses)}
];

export const buildOptions: readonly string[] = [
${list(options)}
];
`,
);
