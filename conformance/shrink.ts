/** Makes queries shorter for which the answers here and on a real Proton differ, while they still do in the same way. */
import { decodeUtf8, encodeUtf8 } from "../src/common/bstr.ts";
import { formatNode, parseStatement } from "../src/parser/index.ts";
import { compareQuery, type RandomQuery } from "./random-queries.ts";

type Tree = { [key: string]: unknown };

const isTree = (value: unknown): value is Tree => typeof value === "object" && value !== null && !Array.isArray(value);

/** Clauses and parts of a query that can go. */
const optional = new Set(
	"where prewhere having groupBy orderBy limit offset limitBy distinct distinctOn with windows window alias join withTotals withRollup withCube groupingSets limitWithTies settings parameters".split(
		" ",
	),
);
/** Lists that can lose a part. */
const lists = new Set(["select", "from", "queries", "args", "groupBy", "orderBy", "groupingSets", "with", "windows", "partitionBy"]);

/** Every way to take one thing out of a tree. The tree is changed when the function runs that comes with it, and back by its result. */
function* changes(node: unknown, replace?: (value: unknown) => () => void): Generator<() => () => void> {
	if (Array.isArray(node)) {
		for (let i = 0; i < node.length; i++) {
			yield* changes(node[i], (value) => {
				const old = node[i];
				node[i] = value;
				return () => {
					node[i] = old;
				};
			});
		}
		return;
	}
	if (!isTree(node)) return;
	if (replace && node.kind === "function") {
		yield () => replace({ kind: "literal", value: { type: "uint64", value: 1n }, alias: node.alias });
		for (const argument of node.args as Tree[]) yield () => replace(node.alias ? { ...argument, alias: node.alias } : argument);
	}
	// A subquery in place of the query around it.
	if (replace && node.kind === "union") {
		for (const query of node.queries as Tree[]) {
			for (const element of (query.from as Tree[] | undefined) ?? []) {
				const inner = ((element.table as Tree | undefined)?.subquery as Tree | undefined)?.query;
				if (inner) yield () => replace(inner);
			}
		}
	}
	for (const [key, value] of Object.entries(node)) {
		if (value === undefined) continue;
		if (optional.has(key)) {
			yield () => {
				delete node[key];
				return () => {
					node[key] = value;
				};
			};
		}
		if (lists.has(key) && Array.isArray(value) && value.length > 1) {
			for (let i = 0; i < value.length; i++) {
				yield () => {
					node[key] = value.toSpliced(i, 1);
					return () => {
						node[key] = value;
					};
				};
			}
		}
		yield* changes(value, (other) => {
			const old = node[key];
			node[key] = other;
			return () => {
				node[key] = old;
			};
		});
	}
}

/** What kind of difference it is; empty if there is none. */
async function difference(query: RandomQuery): Promise<string> {
	const { ours, theirs, code, isSame } = await compareQuery(query);
	if (isSame) return "";
	if (code !== theirs.code) return `${code} ${theirs.code} ${code === 1001 ? ours.slice(0, 80) : ""}`;
	const sorted = (text: string): string => text.split("\n").sort().join("\n");
	if (code !== 0) return `text of ${code}`;
	return sorted(ours) === sorted(theirs.text) ? "order" : "rows";
}

/** The texts that a query can be cut down to with one change, the shortest first. */
function shorterTexts(sql: string): string[] {
	const tree = parseStatement(encodeUtf8(sql));
	const texts = new Set<string>();
	for (const change of changes(tree)) {
		const undo = change();
		try {
			const text = decodeUtf8(formatNode(tree));
			// A stream without `table(…)` has no end.
			if (text.length < sql.length && !/(?<!table\()\b\w+_stream\b/.test(text)) texts.add(text);
		} catch {
			// Not a query any more.
		}
		undo();
	}
	return [...texts].sort((a, b) => a.length - b.length);
}

export async function shrink({ sql, settings, tries }: RandomQuery): Promise<RandomQuery> {
	const wanted = await difference({ sql, settings, tries });
	for (const name of Object.keys(settings)) {
		// With more threads the order of rows is not the same each time.
		if (name === "max_threads") continue;
		const { [name]: _, ...others } = settings;
		if ((await difference({ sql, settings: others, tries })) === wanted) settings = others;
	}
	const tried = new Set<string>();
	const next = async (): Promise<string | undefined> => {
		for (const text of shorterTexts(sql)) {
			if (tried.has(text)) continue;
			tried.add(text);
			if ((await difference({ sql: text, settings, tries })) === wanted) return text;
		}
		return undefined;
	};
	for (let text = await next(); text !== undefined; text = await next()) sql = text;
	return { sql, settings };
}
