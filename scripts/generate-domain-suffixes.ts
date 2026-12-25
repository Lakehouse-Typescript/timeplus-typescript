/**
 * Writes src/functions/misc/domain-suffixes.ts from the list of public suffixes in Proton's sources, whose path is the argument
 * (src/Functions/URL/tldLookup.gperf).
 */
import { readFileSync, writeFileSync } from "node:fs";

const target = new URL("../src/functions/misc/domain-suffixes.ts", import.meta.url);
const names = readFileSync(process.argv[2]!, "utf8").split("%%")[1]!.trim().split("\n");

const firstParts = new Map<string, string[]>();
for (const name of names) {
	const [first, last] = name.split(".") as [string, string];
	const known = firstParts.get(last) ?? [];
	firstParts.set(last, known);
	known.push(first);
}

const lines: string[] = [];
for (const [last, parts] of [...firstParts].sort(([a], [b]) => (a < b ? -1 : 1))) {
	let line = `${last}:`;
	for (const part of parts.sort()) {
		if (line.length + part.length > 139) {
			lines.push(line);
			line = "";
		}
		line += ` ${part}`;
	}
	lines.push(line);
}

writeFileSync(
	target,
	`/**
 * ${names.length} domains of two parts under which anybody can have a name, such as co.uk, from the list of public suffixes. The parts before the
 * dot stand behind the one after it. Made by scripts/generate-domain-suffixes.ts.
 */
export const domainSuffixes: string = \`
${lines.join("\n")}
\`;
`,
);
