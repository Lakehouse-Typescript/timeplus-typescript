/**
 * Makes, fills, changes and drops tables with random statements, here and on a real Proton, and compares after each statement what the
 * servers say about them. At the end both servers start again, and all is compared once more.
 *
 * node conformance/random-statements.ts --program=/usr/local/bin/proton [--folder=/tmp/random-statements] [--port=27200] [--ours=…]
 *   [--sequences=50] [--seed=1] [--length=25] [--restarts=6] [--shrink] [--file=…]
 * With `--restarts=n` both servers also start again after about one of n statements, right after the answer.
 * With `--file` the statements come from a file: one per line, an empty line ends a sequence, and `{db}` is the name of the database.
 */
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ask, firstLine, kindOf, look, patternOf, ServerGone, tablesOf } from "./database-view.ts";
import { Random } from "./random-queries.ts";
import { StatementMaker } from "./random-tables.ts";
import { ServerProcess, sleep } from "./server-process.ts";

const { values: options } = parseArgs({
	options: {
		program: { type: "string" },
		ours: { type: "string" },
		folder: { type: "string", default: "/tmp/random-statements" },
		port: { type: "string", default: "27200" },
		sequences: { type: "string", default: "50" },
		seed: { type: "string", default: "1" },
		length: { type: "string", default: "25" },
		restarts: { type: "string", default: "0" },
		batch: { type: "string", default: "10" },
		most: { type: "string", default: "40" },
		shrink: { type: "boolean", default: false },
		file: { type: "string" },
		verbose: { type: "boolean", default: false },
	},
});
if (!options.program) throw new Error("--program says where the program of a real Proton is");

const port = Number(options.port);
const ours = new ServerProcess({ folder: join(options.folder!, "ours"), port, program: options.ours });
const real = new ServerProcess({ folder: join(options.folder!, "real"), port: port + 10, program: options.program });
const servers = [ours, real] as const;

/** The errors of the real server, by name. */
const errors = new Map<string, number>();

/** Answers that can still change when a statement has ended. */
const comesLate = /^(rows|groups|computed|parts|columns of|mutations|tables|detached)/;

interface Difference {
	/** What was asked, and the kind of the statement before it. */
	readonly kind: string;
	readonly here: string;
	readonly there: string;
}

const signatureOf = ({ kind, here, there }: Difference): string => {
	const error = /Code: (\d+)/;
	const [left, right] = [error.exec(here)?.[1], error.exec(there)?.[1]];
	if (left !== right) return `${kind.split(" | ")[1]}: ${left ?? "no error"} here, ${right ?? "no error"} there: ${patternOf(there)}`;
	return `${kind.replace(/ (of )?t\d+| v\d+| d\d+/, "")}: ${patternOf(there)}`;
};

class Run {
	readonly database: string;
	readonly done: string[] = [];
	readonly differences: Difference[] = [];
	readonly #known = new Set<string>();

	constructor(database: string) {
		this.database = database;
	}

	async start(): Promise<void> {
		for (const server of servers) {
			const answer = await ask(server, "CREATE DATABASE {db}", this.database, { database: "default" });
			if (answer !== "") throw new Error(answer);
		}
	}

	async drop(): Promise<void> {
		for (const server of servers) {
			for (const sql of ["DROP DATABASE {db} CASCADE", "DROP USER IF EXISTS {db}_u", "DROP ROLE IF EXISTS {db}_r"]) {
				await ask(server, sql, this.database, { database: "default", force_drop_big_stream: "1" });
			}
		}
	}

	/** Runs a statement and gives what is not the same afterwards and was the same before. */
	async step(sql: string): Promise<Difference[]> {
		this.done.push(sql);
		if (sql === RESTART) {
			await Promise.all(servers.map((server) => server.stop()));
			await Promise.all(servers.map((server) => server.start()));
			const found = await this.compare("restart");
			this.differences.push(...found);
			return found;
		}
		const answers: string[] = [];
		for (const server of servers) answers.push(await ask(server, sql, this.database));
		const found: Difference[] = [];
		const [here, there] = answers as [string, string];
		const error = /Code: \d+\..*?\(([A-Z_]+)\)$/s.exec(there)?.[1];
		if (error) errors.set(error, (errors.get(error) ?? 0) + 1);
		if (options.verbose) console.log(`${sql}\n${there.replace(/^(?=.)/gm, "      ")}`);
		if (here !== there) found.push({ kind: `answer | ${kindOf(sql)}`, here, there });
		// After an error of one side the tables are different ones, which says nothing more.
		found.push(...(await this.compare(kindOf(sql))));
		this.differences.push(...found);
		return found;
	}

	/** Compares what the servers say. Rows of streams need a while until they are in the tables. */
	async compare(after: string): Promise<Difference[]> {
		const tables = await tablesOf(real, this.database);
		let found: Difference[] = [];
		const begin = performance.now();
		do {
			if (found.length > 0) await sleep(200);
			const [here, there] = await Promise.all([look(ours, this.database, tables), look(real, this.database, tables)]);
			found = [];
			for (const [name, text] of there) {
				const other = here.get(name)!;
				if (other === text || this.#known.has(name)) continue;
				const [left, right] = firstLine(other, text);
				found.push({ kind: `${name} | ${after}`, here: left, there: right });
			}
		} while (found.some(({ kind }) => comesLate.test(kind)) && performance.now() - begin < 4000);
		for (const { kind } of found) this.#known.add(kind.split(" | ")[0]!);
		return found;
	}
}

/** Runs some statements in a database of their own, and says whether a difference with this signature comes up. */
async function comesUp(statements: readonly string[], signature: string, database: string): Promise<boolean> {
	const run = new Run(database);
	await run.start();
	try {
		for (const sql of statements) if ((await run.step(sql)).some((difference) => signatureOf(difference) === signature)) return true;
		return false;
	} finally {
		await run.drop();
	}
}

/** Stands in a sequence for a normal end and a new start of the servers. */
const RESTART = "-- restart";

let databases = 0;
const nextDatabase = (): string => `r${options.seed}_${++databases}`;

async function shorter(statements: readonly string[], signature: string): Promise<readonly string[]> {
	let left = statements;
	for (let i = left.length - 2; i >= 0; i--) {
		const fewer = left.toSpliced(i, 1);
		if (await comesUp(fewer, signature, nextDatabase())) left = fewer;
	}
	return left;
}

const seen = new Map<string, number>();
let statements = 0;
let sequences = 0;
let sameSequences = 0;

async function report(run: Run, found: readonly Difference[]): Promise<void> {
	for (const difference of found) {
		const signature = signatureOf(difference);
		const times = seen.get(signature) ?? 0;
		seen.set(signature, times + 1);
		if (times > 0 || seen.size > Number(options.most)) continue;
		let list: readonly string[] = run.done;
		if (options.shrink && (await comesUp(list, signature, nextDatabase()))) list = await shorter(list, signature);
		console.log(
			`\n-- ${difference.kind}\n${list.join("\n")}\n   here:   ${difference.here.slice(0, 600)}\n   Proton: ${difference.there.slice(0, 600)}`,
		);
	}
}

/** Sequences of statements: from a file, or random ones that are made as they run. */
function* sources(): Generator<(run: Run) => AsyncGenerator<string>> {
	if (options.file) {
		for (const text of readFileSync(options.file, "utf8")
			.trim()
			.split(/\n\s*\n/)) {
			yield async function* () {
				yield* text.split("\n").filter((line) => line !== "" && (line === RESTART || !line.startsWith("--")));
			};
		}
		return;
	}
	for (let i = 0; i < Number(options.sequences); i++) {
		const random = new Random(Number(options.seed) * 1000 + i);
		yield async function* (run) {
			const maker = new StatementMaker(random);
			const length = Math.ceil(Number(options.length) / 2) + random.below(Number(options.length));
			for (let k = 0; k < length; k++) {
				maker.tables = await tablesOf(real, run.database);
				yield maker.make();
				if (Number(options.restarts) > 0 && random.once(Number(options.restarts))) yield RESTART;
			}
		};
	}
}

/** Starts both servers again and compares the databases once more. */
async function restart(runs: readonly Run[]): Promise<void> {
	for (const server of servers) await server.stop();
	for (const server of servers) await server.start();
	for (const run of runs) {
		const found = await run.compare("restart");
		run.differences.push(...found);
		await report(run, found);
		if (run.differences.length === 0) sameSequences++;
		await run.drop();
	}
}

process.on("exit", () => {
	for (const { isRunning, pid } of servers) if (isRunning) process.kill(pid!, "SIGKILL");
});
process.on("SIGTERM", () => process.exit(1));

/** Starts both servers without any databases. A server that a table brought down would not come up with it. */
async function startEmpty(): Promise<void> {
	for (const server of servers) if (server.isRunning) await server.stop();
	rmSync(options.folder!, { recursive: true, force: true });
	for (const server of servers) await server.start();
}

await startEmpty();
let open: Run[] = [];
for (const source of sources()) {
	const run = new Run(nextDatabase());
	sequences++;
	try {
		await run.start();
		for await (const sql of source(run)) {
			statements++;
			const found = await run.step(sql);
			if (found.length > 0) await report(run, found);
		}
		open.push(run);
	} catch (error) {
		if (!(error instanceof ServerGone)) throw error;
		console.log(`\n-- ${error.message}\n${run.done.join("\n")}`);
		await startEmpty();
		open = [];
	}
	if (open.length >= Number(options.batch)) {
		await restart(open);
		open = [];
	}
}
await restart(open);
for (const server of servers) await server.stop();
console.log(
	`\n${sequences} sequences with ${statements} statements, ${sameSequences} of them the same all the way; ${seen.size} kinds of differences:`,
);
console.log(`errors of Proton: ${[...errors].map(([name, times]) => `${name} ${times}`).join(", ")}`);
for (const [signature, times] of [...seen].sort((a, b) => b[1] - a[1]))
	console.log(`${String(times).padStart(4)}  ${signature.replaceAll("\n", " ")}`);
