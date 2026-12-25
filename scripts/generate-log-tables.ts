/**
 * Writes src/common/log-tables.ts from log_data.c, log2_data.c and pow_data.c of Proton's C library:
 * `node --experimental-strip-types scripts/generate-log-tables.ts <proton>/base/glibc-compatibility/musl`
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const folder = process.argv[2]!;

/** Reads a number like -0x1.8p-3. */
function toNumber(text: string): number {
	const [, sign, whole, digits, power] = /^(-?)0x([01])(?:\.([0-9a-f]+))?p([+-]?\d+)$/.exec(text)!;
	const value = Number(BigInt(`0x${whole}${digits ?? ""}`)) * 2 ** (Number(power) - 4 * (digits ?? "").length);
	return sign ? -value : value;
}

/** The numbers in a table of the file. */
function numbersOf(file: string, table: string): number[] {
	const source = readFileSync(join(folder, file), "latin1").replace(/\/\*[\s\S]*?\*\/|\/\/.*|^#.*$/gm, "");
	const start = source.indexOf(`.${table} = {`);
	const end = /\n\},/.exec(source.slice(start))!.index;
	return source
		.slice(start, start + end)
		.replace(/A\(([^)]*)\)/g, "$1")
		.match(/-?0x[01](?:\.[0-9a-f]+)?p[+-]?\d+/g)!
		.map(toNumber);
}

function table(name: string, about: string, numbers: readonly number[]): string {
	const lines: string[] = [];
	let line = "\t";
	for (const number of numbers) {
		const text = `${String(number)}, `;
		if (line.length + text.length > 138) {
			lines.push(line.trimEnd());
			line = "\t";
		}
		line += text;
	}
	lines.push(line.trimEnd());
	return `/** ${about} */\n// biome-ignore format: table\nexport const ${name} = Float64Array.of(\n${lines.join("\n")}\n);\n`;
}

writeFileSync(
	join(import.meta.dirname, "../src/common/log-tables.ts"),
	[
		"/** Written by scripts/generate-log-tables.ts. For each part of the numbers from 0.7 to 1.4, a number c close to its center. */\n",
		table("logTable", "1 / c and log(c)", numbersOf("log_data.c", "tab")),
		table("logCenters", "c in two parts", numbersOf("log_data.c", "tab2")),
		table("log2Table", "1 / c and log2(c)", numbersOf("log2_data.c", "tab")),
		table("log2Centers", "c in two parts", numbersOf("log2_data.c", "tab2")),
		table("powTable", "1 / c and log(c) in two parts", numbersOf("pow_data.c", "tab")),
	].join("\n"),
);
