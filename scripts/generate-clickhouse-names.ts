/** Writes the table of ClickHouse's names of functions, `src/parser/clickhouse-names.ts`, from the source of Proton. */
import { readFileSync, writeFileSync } from "node:fs";

const root = process.env.PROTON_SOURCE ?? "/home/user/timeplus-io/proton-3.0.33";
const source = readFileSync(`${root}/src/Parsers/ExpressionElementParsers_ClickHouse.cpp`, "utf8");
const second = source.indexOf("case_insensitive_function_map");

function pairsOf(text: string): Map<string, string> {
	const pairs = new Map<string, string>();
	// Of names that are there twice the first counts.
	for (const [, from, to] of text.matchAll(/\{"([^"]*)",\s*"([^"]*)"\}/g)) if (!pairs.has(from!)) pairs.set(from!, to!);
	return pairs;
}

const exact = pairsOf(source.slice(0, second));
const anyCase = pairsOf(source.slice(second));
const regular: string[] = [];
/** Names that ClickHouse has with underscores too. */
const kept: string[] = [];
for (const [from, to] of anyCase) {
	if (to.replaceAll("_", "") === from) regular.push(to);
	else kept.push(to);
}
const names = regular.sort().join(" ");
const lines = names.match(/.{1,130}(?: |$)/g)!.map((line) => `\t\t${JSON.stringify(line)}`);

writeFileSync(
	new URL("../src/parser/clickhouse-names.ts", import.meta.url),
	`/** Names of functions in ClickHouse. Made by \`scripts/generate-clickhouse-names.ts\`. */

/** Names that Proton knows with underscores and ClickHouse without; there the case does not matter. */
const regular = (): string[] =>
	(
${lines.join(" +\n")}
	).split(" ");

/** Names that have underscores there too. */
const kept = ${JSON.stringify(kept)};

/** Names with a case of their own. */
const exact: Readonly<Record<string, string>> = ${JSON.stringify(Object.fromEntries(exact), null, "\t")};

let byName: Map<string, string> | undefined;

/** Gives Proton's name of a function for that of ClickHouse, such as \`to_date\` for \`toDate\`; other names stay as they are. */
export function fromClickhouseName(name: string): string {
	if (Object.hasOwn(exact, name)) return exact[name]!;
	byName ??= new Map([...regular().map((name) => [name.replaceAll("_", ""), name] as const), ...kept.map((name) => [name, name] as const)]);
	return byName.get(name.toLowerCase()) ?? name;
}
`,
);
