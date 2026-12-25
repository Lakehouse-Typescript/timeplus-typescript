/** Writes `src/common/event-names.ts` from the sources of Proton: node scripts/generate-event-names.ts …/src/Common */
import { readFileSync, writeFileSync } from "node:fs";

const folder = process.argv[2]!;

/** Name and description of each `M(Name, "text" "text")`. */
function namesIn(file: string): string {
	const source = readFileSync(`${folder}/${file}`, "utf8");
	const list = source.slice(source.indexOf("#define APPLY_FOR_"), source.indexOf("\n\n", source.indexOf("M(")));
	const lines: string[] = [];
	for (const [, name, text] of list.matchAll(/^\s*M\((\w+),(\s*R"\([\s\S]*?\)"|(?:[\s\\]*"(?:[^"\\]|\\.)*")+)\)/gm)) {
		const raw = /^\s*R"\(([\s\S]*)\)"$/.exec(text!)?.[1];
		const pieces = (): string[] => [...text!.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((part) => JSON.parse(`"${part[1]}"`));
		const description = raw?.replaceAll(" \\\n", "\n") ?? pieces().join("");
		lines.push(`\t${name}: ${JSON.stringify(description)},`);
	}
	return lines.join("\n");
}

const text = `/** What is counted, with descriptions. Made by scripts/generate-event-names.ts. */

/** Things that happen; the numbers only grow. */
export const profileEvents = {
${namesIn("ProfileEvents.cpp")}
} as const;

/** Things that are there now; the numbers go up and down. */
export const currentMetrics = {
${namesIn("CurrentMetrics.cpp")}
} as const;
`;
writeFileSync(new URL("../src/common/event-names.ts", import.meta.url), text);
