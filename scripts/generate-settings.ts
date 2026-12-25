/** Writes `src/common/settings-list.ts` from `system.settings` of a running Proton: node scripts/generate-settings.ts */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const output = execFileSync(
	"proton",
	["client", "-q", "SELECT name, type, value, description FROM system.settings ORDER BY name FORMAT JSONCompactEachRow"],
	{ encoding: "utf8", maxBuffer: 1 << 26 },
);
const rows = output
	.trim()
	.split("\n")
	.map((line) => JSON.parse(line) as [string, string, string, string]);
const lines = rows.map((row) => `\t${JSON.stringify(row)},`);
writeFileSync(
	new URL("../src/common/settings-list.ts", import.meta.url),
	`/** Name, type, default value and description of every setting. Made by scripts/generate-settings.ts. */\nexport const settingsList: readonly (readonly [name: string, type: string, value: string, description: string])[] = [\n${lines.join("\n")}\n];\n`,
);
