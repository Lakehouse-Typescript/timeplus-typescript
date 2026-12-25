/**
 * Writes `src/storage/mergetree/settings-list.ts` from the sources of Proton:
 * node scripts/generate-stream-settings.ts …/src/Storages/MergeTree/MergeTreeSettings.h
 */
import { readFileSync, writeFileSync } from "node:fs";

const header = readFileSync(process.argv[2]!, "utf8");

const constants: Record<string, string> = {
	DBMS_DEFAULT_LOCK_ACQUIRE_TIMEOUT_SEC: "120",
	DEFAULT_COUNT_OF_HTTP_CONNECTIONS_PER_ENDPOINT: "15",
};

/** Works out defaults such as `1024 * 1024`, `0.9375f` and `true`. */
function defaultValue(text: string): string {
	const trimmed = text.trim();
	if (trimmed.startsWith('"')) return JSON.parse(trimmed) as string;
	if (trimmed === "true") return "1";
	if (trimmed === "false") return "0";
	return String(
		(constants[trimmed] ?? trimmed)
			.replace(/\/\*.*?\*\//g, "")
			.replace(/(ULL|UL|LL|[a-zA-Z_:]+\()|\)|f\b/g, "")
			.split("*")
			.reduce((product, factor) => product * Number(factor), 1),
	);
}

function settingsOf(macro: string): [string, string, string, string][] {
	const start = header.indexOf(`#define ${macro}(M, ALIAS)`);
	const body = header.slice(start, header.indexOf("\n\n", header.indexOf("M(", start + 40)));
	const list: [string, string, string, string][] = [];
	for (const match of body.matchAll(/^\s*M\((\w+), (\w+), ((?:"[^"]*"|[^,"])+), ((?:"(?:[^"\\]|\\.)*"\s*)+), \w+\)/gm)) {
		const description = [...match[4]!.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((part) => JSON.parse(`"${part[1]}"`) as string).join("");
		list.push([match[2]!, match[1]!, defaultValue(match[3]!), description]);
	}
	return list;
}

const groups = {
	mergeTreeSettings: ["LIST_OF_MERGE_TREE_SETTINGS", "Settings of tables that keep parts."],
	streamSettings: ["STREAM_SETTINGS", "Settings of streams."],
	configurableStreamSettings: ["CONFIGURABLE_STREAM_SETTINGS", "Settings of streams that can also be set for all streams of a server."],
} as const;

let text = `/** Name, type, default value and description of the settings of storage. Made by scripts/generate-stream-settings.ts. */
export type SettingRow = readonly [name: string, type: string, value: string, description: string];
`;
for (const [name, [macro, comment]] of Object.entries(groups)) {
	const rows = settingsOf(macro).map((row) => `\t${JSON.stringify(row)},`);
	text += `\n/** ${comment} */\nexport const ${name}: readonly SettingRow[] = [\n${rows.join("\n")}\n];\n`;
}
writeFileSync(new URL("../src/storage/mergetree/settings-list.ts", import.meta.url), text);
