/** Writes `src/storage/external/settings-list.ts` from Proton's sources: node scripts/generate-external-settings.ts <folder of Proton> */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const [folder = "."] = process.argv.slice(2);

/** The settings that a macro lists, with those of the macros in it. */
function read(header: string, ...macros: string[]): string[] {
	const text = readFileSync(`${folder}/src/Storages/${header}`, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
	const rows: string[] = [];
	for (const macro of macros) {
		const [, body = ""] = new RegExp(`#define ${macro}\\(M, ALIAS\\)((?:.*\\\\\\n)*.*)`).exec(text) ?? [];
		const pattern =
			/M\(\s*(\w+),\s*(\w+),\s*([\s\S]*?),\s*("(?:[^"\\]|\\.)*"\s*(?:"(?:[^"\\]|\\.)*"\s*)*),\s*0\)|(\w+_SETTINGS)\(M, ALIAS\)/g;
		for (const [, type, name, value = "", , inner] of body.replaceAll("\\\n", "\n").matchAll(pattern)) {
			if (inner === "FORMAT_FACTORY_SETTINGS") continue;
			if (inner) rows.push(...read(header, inner));
			else rows.push(`\t[${JSON.stringify(name)}, ${JSON.stringify(type)}, ${JSON.stringify(defaultOf(value))}],`);
		}
	}
	return rows;
}

function defaultOf(value: string): string {
	if (value.startsWith('"')) return JSON.parse(value);
	if (value === "true" || value === "false") return value === "true" ? "1" : "0";
	if (value.includes("max()")) return String(2n ** 64n - 1n);
	return String(value.split("*").reduce((product, factor) => product * Number(factor), 1));
}

const file = new URL("../src/storage/external/settings-list.ts", import.meta.url).pathname;
writeFileSync(
	file,
	`type SettingRow = readonly [name: string, type: string, value: string];

/** Settings of external streams besides those of formats, with their defaults. Made by scripts/generate-external-settings.ts. */
export const externalStreamSettings: readonly SettingRow[] = [
${read("ExternalStream/ExternalStreamSettings.h", "ALL_EXTERNAL_STREAM_SETTINGS").join("\n")}
];

/** The same for external tables. */
export const externalTableSettings: readonly SettingRow[] = [
${read("ExternalTable/ExternalTableSettings.h", "LIST_OF_EXTERNAL_TABLE_SETTINGS").join("\n")}
];
`,
);
execFileSync("npx", ["biome", "format", "--write", file]);
