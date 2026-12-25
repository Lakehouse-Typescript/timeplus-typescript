/**
 * Writes src/common/exp-table.ts from exp_data.c of Proton's C library:
 * `node --experimental-strip-types scripts/generate-exp-table.ts <proton>/base/glibc-compatibility/musl/exp_data.c`
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const source = readFileSync(process.argv[2]!, "latin1");
const words = /\.tab = \{([^}]*)\}/.exec(source)![1]!.match(/0x[0-9a-f]+/g)!;
const lines: string[] = [];
for (let i = 0; i < words.length; i += 6)
	lines.push(
		`\t${words
			.slice(i, i + 6)
			.map((word) => `${word}n,`)
			.join(" ")}`,
	);

const text = `/**
 * Written by scripts/generate-exp-table.ts. For k from 0 to 127: the bits of a tiny number T, and those of a number H less k << 45, so that
 * 2 ** (k / 128) is H * (1 + T).
 */
// biome-ignore format: table
export const expTable = BigUint64Array.of(
${lines.join("\n")}
);
`;
writeFileSync(join(import.meta.dirname, "../src/common/exp-table.ts"), text);
