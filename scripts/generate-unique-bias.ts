/**
 * Writes src/aggregates/unique-bias.ts from UniqCombinedBiasData.cpp of Proton:
 * `node --experimental-strip-types scripts/generate-unique-bias.ts <src of Proton>`
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const source = readFileSync(join(process.argv[2]!, "AggregateFunctions/UniqCombinedBiasData.cpp"), "latin1");

function table(name: string): string {
	const body = new RegExp(`InterpolatedData ${name}\\s*\\{\\{([^}]*)\\}\\}`).exec(source)![1]!;
	const numbers = body.split(",").map((part) => String(Number(part)));
	const lines: string[] = [];
	let line = "";
	for (const number of numbers) {
		if (line.length + number.length > 130) {
			lines.push(line);
			line = "";
		}
		line += `${number}${line.length + number.length > 128 ? "," : ", "}`;
	}
	lines.push(line);
	return lines.map((text) => `\t${text.trimEnd()}`).join("\n");
}

const text = `/** Written by scripts/generate-unique-bias.ts. Measured errors of HyperLogLog with 2^17 cells, for \`unique_combined\`. */

/** Below this many values another estimate is better, which counts empty cells. */
export const uniqueBiasThreshold = ${/return (\d+);/.exec(source)![1]};

// biome-ignore format: table
export const rawEstimates = Float64Array.of(
${table("raw_estimates")}
);

/** How much too high the estimates of the same place are. */
// biome-ignore format: table
export const estimateBiases = Float64Array.of(
${table("biases")}
);
`;
writeFileSync(join(import.meta.dirname, "../src/aggregates/unique-bias.ts"), text);
