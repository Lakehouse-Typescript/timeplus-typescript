/** A real Proton and the server of this project side by side, both of their own, for programs that ask both the same. */

import { join } from "node:path";
import { ServerProcess } from "./server-process.ts";

/** Options of the programs that use such a pair. */
export const pairOptions = {
	folder: { type: "string", default: "/tmp/pair" },
	/** The first of six ports of the real server. Those of ours begin twenty higher. */
	port: { type: "string", default: "27600" },
	proton: { type: "string", default: "/usr/local/bin/proton" },
	/** A bundle of `src/cli.ts`. Without it the source of this project runs. */
	program: { type: "string" },
	/** Only cases whose names or texts have this. */
	only: { type: "string", default: "" },
} as const;

export interface PairOptions {
	readonly folder: string;
	readonly port: string;
	readonly proton: string;
	readonly program?: string | undefined;
}

export interface ServerPair {
	readonly real: ServerProcess;
	readonly ours: ServerProcess;
	/** Gives both the same work at once. */
	both<Result>(work: (server: ServerProcess) => Promise<Result>): Promise<[real: Result, ours: Result]>;
	stop(): Promise<void>;
}

export async function startPair(options: PairOptions, config: Readonly<Record<string, string>> = {}): Promise<ServerPair> {
	const port = Number(options.port);
	const real = new ServerProcess({ folder: join(options.folder, "real"), port, program: options.proton, config });
	const ours = new ServerProcess({ folder: join(options.folder, "ours"), port: port + 20, program: options.program, config });
	const pair: ServerPair = {
		real,
		ours,
		both: (work) => Promise.all([work(real), work(ours)]),
		stop: async () => void (await Promise.all([real.stop(), ours.stop()])),
	};
	try {
		await real.start();
		await ours.start();
	} catch (error) {
		await pair.stop();
		throw error;
	}
	return pair;
}

/** Counts answers that are the same, and shows the lines that only one of two has. */
export class Comparison {
	#same = 0;
	readonly #different: string[] = [];

	add(name: string, real: string, ours: string): void {
		if (real === ours) {
			this.#same++;
			return;
		}
		this.#different.push(name);
		console.log(`=== ${name}`);
		const [a, b] = [real.split("\n"), ours.split("\n")];
		const onlyReal = without(a, b);
		const onlyOurs = without(b, a);
		for (const line of onlyReal.slice(0, 12)) console.log(`  real ${line.slice(0, 300)}`);
		for (const line of onlyOurs.slice(0, 12)) console.log(`  ours ${line.slice(0, 300)}`);
		if (onlyReal.length === 0 && onlyOurs.length === 0) console.log("  the same lines in another order");
	}

	/** Says how many were the same, and lets the program end with an error if there are others. */
	finish(): void {
		const { length } = this.#different;
		console.log(`${this.#same} of ${this.#same + length} are the same`);
		if (length > 0) process.exitCode = 1;
	}
}

/** The lines of one text that another does not have as often. */
function without(lines: readonly string[], others: readonly string[]): string[] {
	const left = new Map<string, number>();
	for (const line of others) left.set(line, (left.get(line) ?? 0) + 1);
	return lines.filter((line) => {
		const count = left.get(line) ?? 0;
		left.set(line, count - 1);
		return count <= 0;
	});
}

/** Leaves out what is different each time: identifiers, dates, times and the ports of the two servers. */
export function withoutChance(text: string, server: ServerProcess): string {
	const first = Number(new URL(server.url).port);
	let result = text
		.replace(/^Date: .*$/gm, "Date: …")
		.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "‹uuid›")
		.replace(/"elapsed": ?[\d.e-]+/g, '"elapsed": …')
		.replaceAll(server.folder, "‹folder›");
	for (let i = 0; i < 6; i++) result = result.replace(new RegExp(`\\b${first + i}\\b`, "g"), `‹port ${i}›`);
	return result;
}
