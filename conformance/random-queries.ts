/** Random queries that run here and on a real Proton, to compare the answers. */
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
}

/** The text of an error without the place where it happened, the numbers of subqueries and the contents of blocks. */
const message = (text: string): string =>
	text
		.replace(/\.?: (while executing 'FUNCTION |While executing )[\s\S]*(?=\. \([A-Z_0-9]+\)\s*$)/, "")
		.replace(/(Not found column [\s\S]*?):? {1,2}in block[\s\S]*(?=\. \([A-Z_0-9]+\)\s*$)/, "$1")
		.replace(/(Unknown column: [\s\S]*?), there are only columns[\s\S]*(?=\. \([A-Z_0-9]+\)\s*$)/, "$1")
		.replace(/_subquery\d+/g, "_subquery")
		.trimEnd();

/** Runs a query here and there. */
export async function compareQuery({ sql, settings }: RandomQuery) {
	const theirs = await reference(sql, "TSV", settings);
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

/**
 * Compares queries, as many as the first argument of the program says; the second one is the seed. Prints the first ones that differ,
 * and with `ERRORS=1` the errors that are the same. `SHRINK=1` makes what differs as short as it can be, `MOST` says how many of them to print.
 */
export async function compareRandom(make: (random: Random) => RandomQuery): Promise<void> {
	const count = Number(process.argv[2] ?? 200);
	const random = new Random(Number(process.argv[3] ?? 1));
	let same = 0;
	let different = 0;
	/** Queries with functions that are not here yet. */
	let missing = 0;
	let errors = 0;
	let failsHere = 0;
	let failsThere = 0;
	for (let i = 0; i < count; i++) {
		let { sql, settings } = make(random);
		let { ours, theirs, code, isSame } = await compareQuery({ sql, settings });
		if (isSame) {
			same++;
			if (code !== 0) errors++;
			if (code !== 0 && process.env.ERRORS) console.log(`= ${message(ours).slice(0, 200)}`);
			continue;
		}
		if (ours.includes("Unknown") && theirs.code === 0) {
			missing++;
			continue;
		}
		different++;
		if (code !== 0 && theirs.code === 0) failsHere++;
		if (code === 0 && theirs.code !== 0) failsThere++;
		if (different > Number(process.env.MOST ?? 12)) continue;
		if (process.env.SHRINK) {
			({ sql, settings } = await shrink({ sql, settings }));
			({ ours, theirs } = await compareQuery({ sql, settings }));
		}
		const [here, there] = [ours.split("\n"), theirs.text.split("\n")];
		const line = Math.max(
			here.findIndex((text, row) => text !== there[row]),
			0,
		);
		console.log(`-- ${sql}\n   ${JSON.stringify(settings)}; row ${line + 1}`);
		console.log(`   here:   ${here[line]?.slice(0, 300)}\n   Proton: ${there[line]?.slice(0, 300)}`);
	}
	console.log(`${same} are the same (${errors} of them errors), ${different} differ, ${missing} cannot run here`);
	console.log(`of those that differ ${failsHere} fail only here, ${failsThere} only in Proton`);
}
