/** Writes `src/common/settings-list.ts` from `system.settings` of a running Proton: node scripts/generate-settings.ts */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const output = execFileSync(
	"proton",
	["client", "-q", "SELECT name, type, value, description, alias_for FROM system.settings FORMAT JSONCompactEachRow"],
	{ encoding: "utf8", maxBuffer: 1 << 26 },
);
const rows = output
	.trim()
	.split("\n")
	.map((line) => JSON.parse(line) as [string, string, string, string, string]);
const settings = rows.filter(([, , , , aliasFor]) => aliasFor === "").map((row) => `\t${JSON.stringify(row.slice(0, 4))},`);
const aliases = rows
	.filter(([, , , , aliasFor]) => aliasFor !== "")
	.map(([name, , , , aliasFor]) => `\t${name}: ${JSON.stringify(aliasFor)},`);
writeFileSync(
	new URL("../src/common/settings-list.ts", import.meta.url),
	`/** Name, type, default value and description of every setting. Made by scripts/generate-settings.ts. */
export const settingsList: readonly (readonly [name: string, type: string, value: string, description: string])[] = [
${settings.join("\n")}
];

/** Second names of settings. */
export const settingAliases: Readonly<Record<string, string>> = {
${aliases.join("\n")}
};
`,
);
