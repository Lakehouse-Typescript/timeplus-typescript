/** Writes `src/connectors/kafka/errors-list.ts` from the sources of librdkafka: node scripts/generate-kafka-errors.ts <folder> */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const [folder = "."] = process.argv.slice(2);
const read = (name: string): string => readFileSync(`${folder}/src/${name}`, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const numbers = new Map<string, number>();
for (const [, name, value] of read("rdkafka.h").matchAll(/RD_KAFKA_RESP_ERR_(\w+)\s*=\s*(-?\d+)/g)) numbers.set(name!, Number(value));
const rows = [...read("rdkafka.c").matchAll(/_ERR_DESC\(\s*RD_KAFKA_RESP_ERR_(\w+),\s*((?:"(?:[^"\\]|\\.)*"\s*)+)\)/g)].map(
	([, name, text]) => {
		const description = [...text!.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(([, part]) => part).join("");
		return `\t[${numbers.get(name!)}, ${JSON.stringify(name)}, ${JSON.stringify(description)}],`;
	},
);
const file = new URL("../src/connectors/kafka/errors-list.ts", import.meta.url).pathname;
writeFileSync(
	file,
	`/** Numbers, names and texts of errors; those of the client itself are negative. Made by scripts/generate-kafka-errors.ts. */
export const kafkaErrors: readonly (readonly [code: number, name: string, text: string])[] = [
${rows.join("\n")}
];
`,
);
execFileSync("npx", ["biome", "format", "--write", file]);
