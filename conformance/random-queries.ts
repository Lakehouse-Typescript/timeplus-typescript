/** Random queries that run here and on a real Proton, to compare the answers. */
import { bytesToString, decodeUtf8, encodeUtf8 } from "../src/common/bstr.ts";
import { toDbError } from "../src/common/errors.ts";
import { runLocally } from "./local.ts";
import { reference } from "./reference.ts";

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

/** Compares queries, as many as the first argument of the program says; the second one is the seed. Prints the first ones that differ. */
export async function compareRandom(make: (random: Random) => RandomQuery): Promise<void> {
	const count = Number(process.argv[2] ?? 200);
	const random = new Random(Number(process.argv[3] ?? 1));
	let same = 0;
	let different = 0;
	/** Queries with functions that are not here yet. */
	let missing = 0;
	let errors = 0;
	for (let i = 0; i < count; i++) {
		const { sql, settings } = make(random);
		const theirs = await reference(sql, "TSV", settings);
		let ours: string;
		let code = 0;
		try {
			ours = decodeUtf8(bytesToString(await runLocally(encodeUtf8(sql), "TSV", settings)));
		} catch (error) {
			const failure = toDbError(error);
			code = failure.code;
			ours = `${decodeUtf8(failure.display())}\n${process.env.STACK ? (error as Error).stack : ""}\n`;
		}
		const expected = theirs.text.replace(" (version 3.0.33)", "");
		// Proton also tells what it was doing, sometimes.
		const message = (text: string): string =>
			text.replace(/\.?: (while executing 'FUNCTION |While executing )[\s\S]*(?=\. \([A-Z_0-9]+\)\s*$)/, "").trimEnd();
		if (code === theirs.code && (code === 0 ? ours === expected : ours.split("\n")[0] === message(expected))) {
			same++;
			if (code !== 0) errors++;
			continue;
		}
		if (ours.includes("Unknown") && theirs.code === 0) {
			missing++;
			continue;
		}
		different++;
		if (different > 12) continue;
		const [here, there] = [ours.split("\n"), expected.split("\n")];
		const line = Math.max(
			here.findIndex((text, row) => text !== there[row]),
			0,
		);
		console.log(`-- ${sql}\n   ${JSON.stringify(settings)}; row ${line + 1}`);
		console.log(`   here:   ${here[line]?.slice(0, 300)}\n   Proton: ${there[line]?.slice(0, 300)}`);
	}
	console.log(`${same} are the same (${errors} of them errors), ${different} differ, ${missing} cannot run here`);
}
