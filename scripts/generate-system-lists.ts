/**
 * Writes `function-docs.ts`, `lists.ts` and `definitions.ts` in `src/storage/system` from the system tables of a running Proton:
 * node scripts/generate-system-lists.ts
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

function rowsOf<Row>(query: string): Row[] {
	const args = ["client", "--user", "proton", "--password", "proton@t+", "-q", `${query} FORMAT JSONCompactEachRow`];
	const output = execFileSync("proton", args, { encoding: "utf8", maxBuffer: 1 << 26 });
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

/** Tables of `system` that are more than a view of the server, and those of the standard schema. */
const definitions = rowsOf<[string, string]>(
	`SELECT name, create_table_query FROM system.tables
	WHERE (database = 'system' AND engine IN ('MergeTree', 'Stream', 'ExternalStream', 'View')) OR database = 'INFORMATION_SCHEMA'
	ORDER BY database = 'INFORMATION_SCHEMA', name`,
);
const template = (text: string): string =>
	text.replace(/log_dir = '[^']*'/, "log_dir = '{log_dir}'").replace(/\\|`|\$\{/g, (special) => `\\${special}`);
write(
	"definitions.ts",
	`/** Statements that make the tables of \`system\` that are not made on the fly, and the views of \`INFORMATION_SCHEMA\`. ${note} */
export const definitions: Readonly<Record<string, string>> = {
${definitions.map(([name, text]) => `\t${name}: \`${template(text)}\`,`).join("\n")}
};
`,
);
