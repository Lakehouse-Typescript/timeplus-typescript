/**
 * Writes src/functions/text/grok-patterns.ts from the patterns that come with Proton:
 * `node --experimental-strip-types scripts/generate-grok-patterns.ts <proton>/programs/server/grok-patterns`.
 */
import { readFileSync, writeFileSync } from "node:fs";

const lines = readFileSync(process.argv[2]!, "latin1")
	.split("\n")
	.map((line) => line.trim())
	.filter((line) => line !== "" && !line.startsWith("#") && !line.startsWith("//"));

const text = `/** The patterns that \`grok\` knows. Made by scripts/generate-grok-patterns.ts. */

/** On each line a name, a space and a regular expression, which may have other patterns in it as \`%{NAME}\`. */
export const defaultGrokPatterns = ${JSON.stringify(lines, null, "\t")}.join("\\n");
`;

writeFileSync(new URL("../src/functions/text/grok-patterns.ts", import.meta.url), text);
