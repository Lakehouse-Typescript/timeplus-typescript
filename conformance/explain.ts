/**
 * Compares `EXPLAIN PLAN` and `EXPLAIN PIPELINE` with those of a running Proton: `node conformance/explain.ts [file with queries, one per line] [--show]`.
 */
import { readFileSync } from "node:fs";
import { bytesToString, decodeUtf8, encodeUtf8 } from "../src/common/bstr.ts";
import { toDbError } from "../src/common/errors.ts";
import { registerStatement, StaticRows } from "../src/interpreter/execute.ts";
import { interpretQuery } from "../src/interpreter/query.ts";
import { completePlan } from "../src/interpreter/run-query.ts";
import { Chunk } from "../src/processors/chunk.ts";
import { explainPipeline, explainPlan, explainPlanJson } from "../src/processors/explain.ts";
import { types } from "../src/types/index.ts";
import { runLocally } from "./local.ts";
import { reference } from "./reference.ts";

const kinds = {
	plan: "EXPLAIN header = 1, sorting = 1, actions = 1",
	json: "EXPLAIN json = 1, header = 1, actions = 1",
	raw: "EXPLAIN optimize = 0",
	pipeline: "EXPLAIN PIPELINE header = 1",
} as const;
type Kind = keyof typeof kinds;

const defaults = [
	"SELECT number + 1 AS x FROM numbers(10) WHERE number > 3",
	"SELECT number FROM numbers(10) ORDER BY number DESC LIMIT 3",
	"SELECT number % 3 AS k, sum(number) FROM numbers(10) GROUP BY k ORDER BY k LIMIT 2",
	"SELECT number % 3 AS k, sum(number) AS s FROM numbers(10) GROUP BY k WITH TOTALS HAVING s > 3 ORDER BY k",
	"SELECT number % 3 AS k, sum(number) AS s FROM numbers(10) GROUP BY ROLLUP(k) ORDER BY k",
	"SELECT number % 3 AS k, sum(number) AS s FROM numbers(10) GROUP BY CUBE(k)",
	"SELECT number % 3 AS k, number % 2 AS l, sum(number) AS s FROM numbers(10) GROUP BY GROUPING SETS ((k), (l))",
	"SELECT DISTINCT number % 3 AS k FROM numbers(10) ORDER BY k LIMIT 2",
	"SELECT * FROM (SELECT number AS x, number % 3 AS y FROM numbers(10)) WHERE x > 1 AND y < 2",
	"SELECT * FROM (SELECT number AS x, count() AS c FROM numbers(10) GROUP BY number) WHERE x > 1 AND c < 2",
	"SELECT * FROM (SELECT DISTINCT number AS x, number % 3 AS y FROM numbers(10)) WHERE x > 1 AND y = 2",
	"SELECT * FROM (SELECT number AS x, number % 3 AS y FROM numbers(10) ORDER BY y) WHERE x > 1 AND y = 2",
	"SELECT * FROM (SELECT number AS x, [1, 2] AS a FROM numbers(10)) ARRAY JOIN a WHERE x > 1 AND a = 2",
	"SELECT * FROM (SELECT number AS x FROM numbers(10) UNION ALL SELECT number + 1 FROM numbers(5)) WHERE x > 1",
	"SELECT x + 1 FROM (SELECT number AS x FROM numbers(10) UNION ALL SELECT number + 1 FROM numbers(5)) ORDER BY x LIMIT 5",
	"SELECT number, to_string(number) AS s FROM numbers(10) ORDER BY number LIMIT 5",
	"SELECT a.number, b.number FROM numbers(10) AS a INNER JOIN numbers(5) AS b ON a.number = b.number WHERE a.number > 2",
	"SELECT a.number, b.number FROM numbers(10) AS a LEFT JOIN numbers(5) AS b ON a.number = b.number WHERE a.number > 2 AND b.number > 3",
	"SELECT a.number, b.number FROM numbers(10) AS a RIGHT JOIN numbers(5) AS b ON a.number = b.number WHERE a.number > 2",
	"SELECT a.number, b.number FROM numbers(10) AS a FULL JOIN numbers(5) AS b ON a.number = b.number WHERE a.number != 0 AND b.number != 0",
	"SELECT number IN (SELECT number + 1 FROM numbers(3)) FROM numbers(5) WHERE number IN (SELECT 1)",
	"SELECT number, row_number() OVER (PARTITION BY number % 3 ORDER BY number) AS r FROM numbers(10)",
	"SELECT number, sum(number) OVER (ORDER BY number ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) FROM numbers(10) ORDER BY number",
	"SELECT number FROM numbers(10) LIMIT 3 OFFSET 2",
	"SELECT number FROM numbers(10) LIMIT 1 BY number % 3 LIMIT 2",
	"SELECT number FROM numbers(10) ORDER BY number LIMIT 3 WITH TIES",
	"SELECT number FROM numbers(10) ORDER BY number WITH FILL FROM 0 TO 20",
	"SELECT number FROM numbers(10) INTERSECT SELECT number FROM numbers(5)",
	"SELECT count() FROM (SELECT number FROM numbers(10) ORDER BY number)",
	"SELECT number FROM (SELECT number FROM numbers(10) ORDER BY number DESC) ORDER BY number",
	"SELECT any(number) FROM (SELECT number FROM numbers(10) ORDER BY number)",
	"SELECT 1",
	"SELECT 1 WHERE 0",
	"SELECT array_join([1, 2]) AS x, number FROM numbers(3) WHERE x = 1",
	"SELECT number, x FROM numbers(3) LEFT ARRAY JOIN [number, number + 1] AS x WHERE number > 0",
	"SELECT sum(number) FROM numbers(10)",
	"SELECT min(number) FROM numbers(10) SETTINGS extremes = 1",
];

const lineHeader = [{ name: "explain", type: types.string }];

/** Runs what `EXPLAIN` runs, with all that comes before the planning of any statement. */
registerStatement("explain", async ({ type, query, settings = [] }, context) => {
	if (query?.kind !== "union") throw new Error("Not a query");
	const isOn = (name: string, normal = false): boolean => {
		const change = settings.find((setting) => setting.name === name);
		return change ? Number((change.value as { value: unknown }).value) !== 0 : normal;
	};
	const interpreter = await interpretQuery(query, context, { isExplain: true });
	let plan = await interpreter.plan();
	if (isOn("optimize", true)) plan = await completePlan(plan, context);
	const options = { header: isOn("header"), sorting: isOn("sorting"), actions: isOn("actions") };
	const pipeline = type === "pipeline";
	const lines = pipeline
		? explainPipeline(plan, context, options)
		: isOn("json")
			? [explainPlanJson(plan, options)]
			: explainPlan(plan, options);
	return { header: lineHeader, rows: new StaticRows(lineHeader, [new Chunk([types.string.columnOf(lines)], lines.length)]) };
});

async function explainHere(sql: string, kind: Kind): Promise<string> {
	return decodeUtf8(bytesToString(await runLocally(encodeUtf8(`${kinds[kind]} ${sql}`), "TSVRaw", { max_threads: "4" })));
}

/** Numbers that are given to subqueries differ from one server to the next. */
const plain = (text: string): string => text.replace(/_subquery\d+/g, "_subquery").replace(/__set_\w+/g, "__set");

/** Shows the lines from the first one to the last one that is not the same. */
function showDifference(ours: string, theirs: string): void {
	const [here, there] = [ours.trimEnd().split("\n"), theirs.trimEnd().split("\n")];
	let start = 0;
	while (start < here.length && here[start] === there[start]) start++;
	let end = 0;
	while (end < here.length - start && end < there.length - start && here.at(-1 - end) === there.at(-1 - end)) end++;
	const part = (lines: string[]): string => lines.slice(Math.max(0, start - 1), lines.length - end).join("\n");
	console.log(`${part(here)}\n=== server\n${part(there)}`);
}

const args = process.argv.slice(2);
const file = args.find((arg) => !arg.startsWith("--"));
const only = args.find((arg) => arg.startsWith("--kind="))?.slice(7);
const queries = file ? readFileSync(file, "utf8").split("\n").filter(Boolean) : defaults;
let same = 0;
let different = 0;
for (const sql of queries) {
	for (const kind of Object.keys(kinds) as Kind[]) {
		if (only && only !== kind) continue;
		const theirs = await reference(`${kinds[kind]} ${sql}`, "TSVRaw", { max_threads: "4" });
		let ours: string;
		try {
			ours = await explainHere(sql, kind);
		} catch (error) {
			ours = `${decodeUtf8(toDbError(error).display())}\n${args.includes("--show") ? (error as Error).stack : ""}`;
		}
		if (plain(ours) === plain(theirs.text)) {
			same++;
			continue;
		}
		different++;
		console.log(`--- ${kind}: ${sql}`);
		if (args.includes("--show")) showDifference(plain(ours), plain(theirs.text));
	}
}
console.log(`${same} are the same, ${different} differ`);
