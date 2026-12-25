/** Random queries that run here and on a real Proton, to compare the answers. */
import { writeFileSync } from "node:fs";
import { bytesToString, decodeUtf8, encodeUtf8 } from "../src/common/bstr.ts";
import { toDbError } from "../src/common/errors.ts";
import { runLocally } from "./local.ts";
import { reference } from "./reference.ts";
import { shrink } from "./shrink.ts";

/** The same numbers each time for the same seed. */
export class Random {
	#state: number;

	constructor(seed: number) {
		this.#state = seed;
	}

	/** From 0 up to `most`, without it. */
	below(most: number): number {
		this.#state = (Math.imul(this.#state, 1103515245) + 12345) >>> 0;
		return (this.#state >>> 8) % most;
	}

	/** True in one of `times` cases. */
	once(times: number): boolean {
		return this.below(times) === 0;
	}

	pick<T>(list: readonly T[]): T {
		return list[this.below(list.length)]!;
	}
}

export interface RandomQuery {
	readonly sql: string;
	readonly settings: Readonly<Record<string, string>>;
	/** How often it may give another answer before it counts, for queries where chance has a part in it. */
	readonly tries?: number;
}

/** Runs a statement here and there. Both have to accept it. */
export async function runEverywhere(sql: string): Promise<void> {
	const { code, text } = await reference(sql);
	if (code !== 0) throw new Error(`${sql}\n${text}`);
	try {
		await runLocally(encodeUtf8(sql), "TSV");
	} catch (error) {
		throw new Error(`${sql}\n${decodeUtf8(toDbError(error).display())}`);
	}
}

/** Waits until all rows of a stream can be read, here and there. */
export async function waitForRows(stream: string, rows: number): Promise<void> {
	const sql = `SELECT count() FROM table(${stream})`;
	for (let i = 0; i < 100; i++) {
		const [here, there] = [bytesToString(await runLocally(sql, "TSV")), (await reference(sql, "TSV")).text];
		if (Number(here) === rows && Number(there) === rows) return;
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
	throw new Error(`The rows of ${stream} do not come`);
}

/** The text of an error without the place where it happened, the numbers of subqueries, the contents of blocks and lists of columns. */
const message = (text: string): string =>
	text
		.replace(/\.?: (while executing 'FUNCTION |While executing )[\s\S]*(?=\. \([A-Z_0-9]+\)\s*$)/, "")
		.replace(/(Not found column [\s\S]*?):? {1,2}in block[\s\S]*(?=\. \([A-Z_0-9]+\)\s*$)/, "$1")
		.replace(/(Unknown column: [\s\S]*?), there are only columns[\s\S]*(?=\. \([A-Z_0-9]+\)\s*$)/, "$1")
		.replace(/(Unknown identifier: [\s\S]*?); there are columns: [\s\S]*(?=\. \([A-Z_0-9]+\)\s*$)/, "$1")
		.replace(/,? required columns: '[\s\S]*(?=\. \([A-Z_0-9]+\)\s*$)/, "")
		.replace(/(not in GROUP BY)\. Have columns: [\s\S]*(?=\. \([A-Z_0-9]+\)\s*$)/, "$1")
		.replace(/_subquery\d+/g, "_subquery")
		.replace(/_cast\([^()]*, ('[^']*')\) AS _subquery/g, "_cast(…, $1) AS _subquery")
		.trimEnd();

/** Proton loses values of such a key, or ends with the first row that it writes. */
const IN_DICTIONARY = "a key like `x IN (…)` where x has a dictionary";

/**
 * Errors that only Proton has, which are mistakes of its own, with what must be in the query. Where a query is wrong too, they can come
 * before its own error.
 */
const mistakes: readonly (readonly [error: RegExp, name: string, query?: RegExp])[] = [
	[/Unknown identifier: __grouping_set/, "grouping() of a column of a table"],
	[/Bool type can only serialize columns of type uint8/, IN_DICTIONARY],
	[/Unknown function \w+__or_(null|default)_if/, "`x_if` with aggregate_functions_null_for_empty"],
	[/is not a contiguous block of memory: While executing IntersectOrExcept/, "EXCEPT and INTERSECT of sparse columns"],
	[/Block structure mismatch in Pipe stream: different number of columns/, "GROUPING SETS with a key twice"],
	[
		/Parameters start = 0, length = 1 are out of bound in ColumnVector/,
		"ANTI JOIN with a constant key, or DISTINCT of constants over no rows",
	],
	[/Invalid number of rows in Chunk/, "ANTI JOIN with a constant or a dictionary"],
	[/\(result column not found\): /, "a constant of WITH FILL that is in a window too"],
	[/Unknown column: .*there are only columns/, "GROUP BY a constant that is an argument too"],
	[/Input columns should not be constant: While executing MergeSorting/, "ORDER BY what is constant in some blocks only"],
	[/Not found column .*: {2}in block .*OVER/, "ORDER BY a constant that is in the frame of a window too"],
	[
		/Argument of GROUPING function .* is not a part of GROUP BY/,
		"grouping() in a query of WITH, looked at for a table with parts",
		/^WITH [\s\S]*FROM (random_(sorted|tree)|table\(random_stream\))/,
	],
	[/Argument of GROUPING function in\(NULL, /, "grouping() of `null in …`"],
	[/Serialization is not implemented for data type Function/, "a lambda among the columns that a sort writes to the disk"],
	[/because it is constant but values of constants are different/, "EXCEPT and INTERSECT of constants", / (EXCEPT|INTERSECT) /],
	[/must be a constant/, "a constant that a key of a join and the order of a window have", /JOIN[\s\S]*OVER|OVER[\s\S]*JOIN/],
	[/columns with identical name must have identical structure/, "a filter on a union whose parts have other types", / UNION /],
	[
		/Not-ready Set is passed as the second argument/,
		"a constant `IN (SELECT …)` over totals, asked before the set is there",
		/ WITH TOTALS/,
	],
	[/type: std::out_of_range/, "a condition of ON that begins with NOT", / ON [\s\S]*\bNOT /],
	[/Error in columns mapping in JOIN: /, "a join whose sides have columns of the same names"],
	[/Cannot convert null value to non-nullable type/, "the value of a subquery is null while types are looked for", /JOIN[\s\S]*\(SELECT /],
];

/** A query of `WITH` that nobody reads. For a table with parts Proton computes the constants in it all the same, and fails if one is wrong. */
const hasIdleQuery = (sql: string): boolean =>
	Array.from(sql.matchAll(/\b(q\d+) AS \(/g), ([, name]) => name).some((name) => sql.match(new RegExp(`\\b${name}\\b`, "g"))!.length === 1);

const inAnyOrder = (text: string): string => text.split("\n").sort().join("\n");

/** The smallest and the largest values, which come last, depend on the order of the rows if there are nulls. */
function withoutExtremes(text: string, settings: RandomQuery["settings"]): string {
	const end = settings.extremes === "1" ? text.lastIndexOf("\n\n") : -1;
	return end < 0 ? text : text.slice(0, end);
}

/** The keys of a `GROUP BY` that begins there. */
function keysFrom(sql: string, start: number): string[] {
	const keys: string[] = [];
	let depth = 0;
	let from = start;
	for (let at = start; ; at++) {
		const isEnd =
			at === sql.length || (depth === 0 && /^(\)| (WITH|HAVING|WINDOW|ORDER|LIMIT|UNION|EXCEPT|INTERSECT)\b)/.test(sql.slice(at, at + 12)));
		if (isEnd || (depth === 0 && sql[at] === ",")) {
			keys.push(sql.slice(from, at).trim());
			from = at + 1;
		}
		if (isEnd) return keys;
		if (sql[at] === "(") depth++;
		else if (sql[at] === ")") depth--;
	}
}

/** Whether Proton gives the same rows as were found here if it is asked in another way. */
async function givesToo({ sql, settings }: RandomQuery, more: Record<string, string>, ours: string): Promise<boolean> {
	const { code, text } = await reference(sql, "TSV", { max_execution_time: "20", ...settings, ...more });
	return code === 0 && inAnyOrder(text) === inAnyOrder(ours);
}

/** Proton reads constants as if they had a value for each row. That goes well for blocks of one row. */
const combinesConstants = async (query: RandomQuery, ours: string): Promise<boolean> =>
	/ (INTERSECT|EXCEPT) /.test(query.sql) && (await givesToo(query, { max_block_size: "1" }, ours));

/**
 * If a block has one key besides null, Proton takes the rows with null for rows with that key as well. With blocks of one row, or with a
 * second key, it cannot happen, and the answer has to be the one from here.
 */
async function mixesNulls({ sql, settings }: RandomQuery, ours: string): Promise<boolean> {
	if (!/ GROUP BY /.test(sql)) return false;
	if (await givesToo({ sql, settings }, { max_block_size: "1" }, ours)) return true;
	const withTwoKeys = sql.replaceAll(/ GROUP BY (?!CUBE|ROLLUP|GROUPING)/g, (text, at: number) => {
		const columns = new Set(keysFrom(sql, at + text.length).filter((key) => /^[\w.]+$/.test(key)));
		return `${text}${[...columns].map((key) => `is_null(${key}), `).join("")}`;
	});
	if (withTwoKeys === sql) return false;
	const more = { optimize_group_by_function_keys: "0" };
	if (await givesToo({ sql: withTwoKeys, settings }, more, ours)) return true;
	// The groups come in another order then, which windows without an order show.
	return / OVER \(/.test(sql) && (await compareOnce({ sql: withTwoKeys, settings: { ...settings, ...more } })).isSame;
}

/** Whether the rows of a `LIMIT` over a union are some of those that there are without it: which input comes first is a matter of time. */
async function cutsUnion({ sql, settings }: RandomQuery, ours: string, theirs: string): Promise<boolean> {
	const whole = sql.replace(/ LIMIT \d+( OFFSET \d+)?$/, "");
	if (whole === sql || !whole.includes(" UNION ") || ours.split("\n").length !== theirs.split("\n").length) return false;
	const { code, text } = await reference(whole, "TSV", { max_execution_time: "20", ...settings });
	const all = new Set(text.split("\n"));
	return code === 0 && [...ours.split("\n"), ...theirs.split("\n")].every((line) => all.has(line));
}

/** Settings that write states to a disk or split the table of keys, after which the groups come in another order. */
const changesOrder = (settings: Readonly<Record<string, string>>): boolean =>
	["group_by_two_level_threshold", "group_by_two_level_threshold_bytes", "max_bytes_before_external_group_by"].some(
		(name) => settings[name],
	);

/** Runs a query here and there, again if the answers differ and it has more tries. */
export async function compareQuery(query: RandomQuery) {
	for (let left = query.tries ?? 1; ; left--) {
		const result = await compareOnce(query);
		if (result.isSame || left <= 1) return result;
	}
}

async function compareOnce({ sql, settings: own }: RandomQuery) {
	const settings = { max_execution_time: "20", ...own };
	if (process.env.LAST) writeFileSync(process.env.LAST, `${sql}\n${JSON.stringify(settings)}\n`);
	const theirs = await reference(sql, "TSV", settings);
	// Errors that come late stand behind the rows.
	const late = theirs.code === 0 && /Code: (\d+)\. DB::Exception: [\s\S]*$/.exec(theirs.text);
	if (late) {
		theirs.code = Number(late[1]);
		theirs.text = late[0];
	}
	let ours: string;
	let code = 0;
	try {
		ours = decodeUtf8(bytesToString(await runLocally(encodeUtf8(sql), "TSV", settings)));
	} catch (error) {
		const failure = toDbError(error);
		code = failure.code;
		ours = `${decodeUtf8(failure.display())}\n`;
		if (process.env.STACK) console.log((error as Error).stack);
	}
	const expected = theirs.text.replace(" (version 3.0.33)", "");
	const isSame = code === theirs.code && (code === 0 ? ours === expected : message(ours) === message(expected));
	return { ours, theirs: { ...theirs, text: expected }, code, isSame };
}

/** Waits for a server that somebody starts again after a crash. */
async function serverIsBack(): Promise<void> {
	for (let i = 0; ; i++) {
		await new Promise((resolve) => setTimeout(resolve, 1000));
		try {
			if ((await reference("SELECT 1")).code === 0) return;
		} catch (error) {
			if (i > 120) throw error;
		}
	}
}

/** Compares queries, as many as the first argument of the program says; the second one is the seed. See {@link compareAll}. */
export async function compareRandom(make: (random: Random) => RandomQuery, prepare?: () => Promise<void>): Promise<void> {
	const count = Number(process.argv[2] ?? 200);
	const random = new Random(Number(process.argv[3] ?? 1));
	await compareAll(
		(function* () {
			for (let i = 0; i < count; i++) yield make(random);
		})(),
		prepare,
	);
}

/**
 * Compares queries. Prints the first ones that differ, and with `ERRORS=1` the errors that are the same. `SHRINK=1` makes what differs as short as it can be, `MOST` says how many of them to print, and `LAST` names a file for the query that runs now. If a
 * query ends the server, the others go on when it is there again; `prepare` runs before them.
 */
export async function compareAll(queries: Iterable<RandomQuery>, prepare?: () => Promise<void>): Promise<void> {
	let same = 0;
	let different = 0;
	let errors = 0;
	let crashes = 0;
	const known = new Map<string, number>();
	/** Queries with the same rows, where the inputs of a union, the grouping sets or the groups came in another order. */
	let turns = 0;
	let failsHere = 0;
	let failsThere = 0;
	for (let { sql, settings, tries } of queries) {
		let result: Awaited<ReturnType<typeof compareQuery>>;
		try {
			result = await compareQuery({ sql, settings, tries });
		} catch {
			crashes++;
			console.log(`-- ${sql}\n   ${JSON.stringify(settings)}; the server is gone`);
			await serverIsBack();
			await prepare?.();
			continue;
		}
		let { ours, theirs, code, isSame } = result;
		if (isSame) {
			same++;
			if (code !== 0) errors++;
			if (code !== 0 && process.env.ERRORS) console.log(`= ${message(ours).slice(0, 200)}`);
			continue;
		}
		const mayTurn = / UNION | EXCEPT | INTERSECT | GROUPING SETS /.test(sql) || changesOrder(settings);
		if (code === 0 && theirs.code === 0 && mayTurn) {
			const [here, there] = [ours, theirs.text].map((text) => inAnyOrder(withoutExtremes(text, settings)));
			if (here === there) {
				turns++;
				continue;
			}
		}
		let name = mistakes.find(([error, , query]) => error.test(theirs.text) && (!query || query.test(sql)))?.[1];
		if (code === 0 && theirs.code !== 0 && hasIdleQuery(sql)) name ??= "a constant in a query of WITH that nobody reads";
		if (code === 0 && theirs.code === 0) {
			try {
				if (/\brar (NOT )?IN \([\s\S]* GROUP BY /.test(sql)) name = IN_DICTIONARY;
				else if (await combinesConstants({ sql, settings }, ours)) name = "INTERSECT or EXCEPT of constants";
				else if (await mixesNulls({ sql, settings }, ours)) name = "GROUP BY of nulls and one other key";
				else if (await cutsUnion({ sql, settings }, ours, theirs.text)) name = "a LIMIT over inputs of a union that come in another order";
			} catch {
				console.log("   A question about this query ends the server");
				await serverIsBack();
				await prepare?.();
			}
		}
		if (name) {
			known.set(name, (known.get(name) ?? 0) + 1);
			continue;
		}
		different++;
		if (code !== 0 && theirs.code === 0) failsHere++;
		if (code === 0 && theirs.code !== 0) failsThere++;
		if (different > Number(process.env.MOST ?? 12)) continue;
		if (process.env.SHRINK) {
			try {
				({ sql, settings } = await shrink({ sql, settings, tries }));
				({ ours, theirs } = await compareQuery({ sql, settings, tries }));
			} catch {
				console.log("   A shorter query ends the server");
				await serverIsBack();
				await prepare?.();
			}
		}
		const [here, there] = [ours.split("\n"), theirs.text.split("\n")];
		const line = Math.max(
			here.findIndex((text, row) => text !== there[row]),
			0,
		);
		console.log(`-- ${sql}\n   ${JSON.stringify(settings)}; row ${line + 1}`);
		console.log(`   here:   ${here[line]?.slice(0, 300)}\n   Proton: ${there[line]?.slice(0, 300)}`);
	}
	console.log(`${same} are the same (${errors} of them errors), ${different} differ, ${crashes} end the server`);
	console.log(`${turns} have the same rows, but the inputs of a union, the grouping sets or the groups came in another order`);
	for (const [name, times] of known) console.log(`${times} are a mistake of Proton: ${name}`);
	console.log(`of those that differ ${failsHere} fail only here, ${failsThere} only in Proton`);
}
