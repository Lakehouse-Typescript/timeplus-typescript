/**
 * Compares the names of columns with those of a real server: for every expression without names of columns in the queries
 * of the tests, the smoke tests and the documentation, and for generated ones.
 *
 *     PROTON_URL=http://localhost:8123 node conformance/parser-names.ts [--show=20] [--generated=5000] [tests] [smoke] [docs]
 */

import { children, columnName, type Expression, formatNode, parseExpression, parseStatement } from "../src/parser/index.ts";
import { corpus } from "./parser-corpus.ts";
import { reference } from "./reference.ts";

const options = process.argv.slice(2).filter((argument) => argument.startsWith("--"));
const parts = process.argv.slice(2).filter((argument) => !argument.startsWith("--"));
const option = (name: string, otherwise: number): number =>
	Number(options.find((text) => text.startsWith(`--${name}=`))?.split("=")[1] ?? otherwise);
const shown = option("show", 20);

/** Other names of functions. The server puts the main names in their place before anything else. */
const mainNames = new Map<string, string>();
const { bytes: functionList } = await reference("SELECT name, alias_to, case_insensitive FROM system.functions", "JSONCompactEachRow");
for (const line of new TextDecoder().decode(functionList).trimEnd().split("\n")) {
	const [name, aliasTo, anyCase] = JSON.parse(line) as [string, string, number | boolean];
	// This one keeps its name.
	if (name !== "flatten") mainNames.set(anyCase ? name.toLowerCase() : name, aliasTo || name);
}

/** Does what the server does with functions in front of naming. `undefined` if an expression is replaced by another one. */
function rewrite(node: Expression): Expression | undefined {
	let isReplaced = false;
	const visit = (item: Expression): void => {
		if (item.kind === "function") {
			item.name = mainNames.get(item.name) ?? mainNames.get(item.name.toLowerCase()) ?? item.name;
			const isConstant = item.args[0]?.kind === "literal";
			if (isConstant && ["if", "multi_if", "sum", "count"].includes(item.name)) isReplaced = true;
		}
		for (const child of children(item)) visit(child as Expression);
	};
	visit(node);
	return isReplaced ? undefined : node;
}

/** What each name should be, by the text of the expression. */
const expressions = new Map<string, string>();
const known = new Set<string>();

function add(text: string): void {
	try {
		const node = rewrite(parseExpression(text, { clickhouseCompatible: true }));
		if (!node) return;
		const name = columnName(node);
		if (known.has(name)) return;
		known.add(name);
		expressions.set(text, name);
	} catch {
		// Not an expression that has a name.
	}
}

/** Whether an expression needs no table: it can only use the names of its lambdas. */
function isClosed(node: object, names: readonly string[] = []): boolean {
	const { kind, name, args, parts } = node as { kind?: string; name?: string; args?: Expression[]; parts?: string[] };
	if (kind === "identifier") return parts!.length === 1 && names.includes(parts![0]!);
	if (kind !== undefined && !["function", "literal"].includes(kind)) return false;
	if (name === "lambda") {
		const own = (args![0] as { args?: { parts?: string[] }[] }).args?.map((arg) => arg.parts?.[0] ?? "") ?? [];
		return isClosed(args![1]!, [...names, ...own]);
	}
	return [...children(node as never)].every((child) => isClosed(child, names));
}

function collect(node: object): void {
	if ((node as Expression).kind === "function" && isClosed(node)) {
		try {
			add(formatNode({ ...node, alias: undefined } as Expression));
		} catch {
			// Cannot be printed.
		}
	}
	for (const child of children(node as never)) collect(child);
}

for (const { text } of corpus(parts.length > 0 ? parts : undefined)) {
	try {
		collect(parseStatement(text));
	} catch {
		// Broken on purpose.
	}
}
const taken = expressions.size;

let seed = 1;
function random(limit: number): number {
	seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
	return (seed >> 8) % limit;
}
const pick = <T>(list: readonly T[]): T => list[random(list.length)]!;
const constants = [
	"1",
	"-1",
	"0",
	"1.5",
	"-0.0",
	"1e30",
	"255",
	"18446744073709551615",
	"-9223372036854775808",
	"170141183460469231731687",
	"0xff",
	"true",
	"false",
	"null",
	"'a'",
	"'it\\'s\\n'",
	"'\\\\'",
	"''",
	"1_000",
	".5",
	"5s",
	"-3h",
	"inf",
	"nan",
];
const operators = [
	"+",
	"-",
	"*",
	"/",
	"%",
	"=",
	"!=",
	"<",
	">=",
	"<>",
	"==",
	"||",
	"and",
	"or",
	"like",
	"not ilike",
	"in",
	"not in",
	"div",
	"mod",
	"is not distinct from",
];
const types = [
	"uint8",
	"string",
	"nullable(int64)",
	"array(float32)",
	"decimal(10, 2)",
	"low_cardinality(string)",
	"datetime64(3)",
	"tuple(a int, b string)",
	"map(string, int)",
	"fixed_string(3)",
	"enum8('a' = 1)",
	"DateTime",
	"Nullable(String)",
];
const functions = [
	"abs",
	"to_string",
	"if",
	"plus",
	"array_map",
	"toString",
	"toYYYYMM",
	"coalesce",
	"tuple",
	"array",
	"map",
	"concat",
	"substring",
	"position",
	"trim",
	"date_add",
	"COUNT",
	"Sum",
	"quantile(0.5)",
	"top_k(3)",
	"now",
	"extract",
];

function generate(depth: number): string {
	if (depth === 0) return pick(constants);
	const next = (): string => generate(random(depth));
	const several = (): string => Array.from({ length: random(4) }, next).join(", ");
	switch (random(17)) {
		case 0:
		case 1:
		case 2:
			return `${next()} ${pick(operators)} ${next()}`;
		case 3:
			return `(${next()})`;
		case 4:
			return `[${several()}]`;
		case 5:
			return `(${next()}, ${next()})`;
		case 6:
			return `${pick(["not", "-"])} ${next()}`;
		case 7:
			return `${next()}::${pick(types)}`;
		case 8:
			return `cast(${next()} as ${pick(types)})`;
		case 9:
			return `case when ${next()} then ${next()} ${random(2) ? `else ${next()} ` : ""}end`;
		case 10:
			return `case ${next()} when ${next()} then ${next()} else ${next()} end`;
		case 11:
			return `(${next()}) between ${next()} and ${next()}`;
		case 12:
			return `(${next()})${pick(["[1]", ".1", " is null", " is not null", "[-1]"])}`;
		case 13:
			return `${next()} ? ${next()} : ${next()}`;
		case 14:
			return `array_map(${pick(["x -> x", "(x, y) -> x + y", "x -> (x, 1)"])}, [${several()}])`;
		case 15:
			return pick([
				`extract(${pick(["year", "minute"])} from ${next()})`,
				`interval ${next()} ${pick(["day", "second"])}`,
				`trim(both 'a' from ${next()})`,
				`substring(${next()} from 1 for 2)`,
				`position('a' in ${next()})`,
				`date_add(${next()}, interval 1 hour)`,
				`date '2020-01-01'`,
				`timestamp '2020-01-01 00:00:00'`,
				`{'a': ${next()}}`,
			]);
		default:
			return `${pick(functions)}(${several()})`;
	}
}
for (let i = option("generated", 5000); i > 0; i--) add(generate(4));

const escapes: Readonly<Record<string, string>> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", 0: "\0" };
const all = [...expressions];
const refused = new Map<string, number>();
let same = 0;
let different = 0;

/** Asks for the names of several expressions, and one by one if that is an error. */
async function compare(list: typeof all): Promise<void> {
	const { bytes, code, text } = await reference(
		Buffer.from(`DESCRIBE (SELECT ${list.map(([expression]) => expression).join(", ")})`, "latin1") as never,
		"TabSeparated",
	);
	if (code !== 0 && list.length > 1) {
		const middle = list.length >> 1;
		await compare(list.slice(0, middle));
		await compare(list.slice(middle));
	} else if (code !== 0) refused.set(String(code), (refused.get(String(code)) ?? 0) + 1);
	else {
		const lines = Buffer.from(bytes).toString("latin1").trimEnd().split("\n");
		const names = lines.map((line) => line.split("\t")[0]!.replace(/\\(.)/g, (_, code: string) => escapes[code] ?? code));
		for (const [i, [expression, name]] of list.entries()) {
			if (names[i] === name) same++;
			else if (++different <= shown) console.log(`--- ${expression}\nexpected ${names[i]}\nactual   ${name}`);
		}
		if (names.length !== list.length) console.log(text.slice(0, 300));
	}
}

let at = 0;
async function work(): Promise<void> {
	while (at < all.length) {
		const list = all.slice(at, at + 8);
		at += 8;
		await compare(list);
	}
}
await Promise.all([work(), work(), work()]);
console.log(`refused: ${[...refused].map(([code, count]) => `${count} with ${code}`).join(", ")}`);
console.log(`${all.length} expressions (${taken} of queries), ${same} same, ${different} different`);
