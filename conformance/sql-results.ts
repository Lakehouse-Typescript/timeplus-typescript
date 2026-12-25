/** Which of Proton's own SQL tests to run, and what came of them. */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bytesToString, decodeUtf8 } from "../src/common/bstr.ts";
import type { ScriptFailure } from "./sql-script.ts";

export interface Outcome {
	readonly output: string;
	readonly failure?: ScriptFailure | undefined;
	/** How many times worker threads grouped rows. */
	readonly inThreads?: number | undefined;
}

export interface Result extends Outcome {
	readonly file: string;
	readonly verdict: "ok" | "error" | "different" | "timeout" | "crash";
	/** First line that differs. */
	readonly line?: { readonly number: number; readonly ours: string; readonly theirs: string } | undefined;
	readonly milliseconds: number;
}

/** A test and the output that it has to give, both as byte strings. */
export interface SqlTest {
	readonly file: string;
	readonly path: string;
	text(): string;
	expected(): string;
}

const readBytes = (path: string): string => bytesToString(readFileSync(path));

export function judge({ file, expected }: SqlTest, outcome: Outcome | "timeout" | "crash", milliseconds: number): Result {
	if (typeof outcome === "string") return { file, verdict: outcome, output: "", milliseconds };
	const { output, failure } = outcome;
	if (failure) return { file, verdict: "error", output, failure, milliseconds };
	const wanted = expected();
	if (output === wanted) return { file, verdict: "ok", output: "", milliseconds };
	const [ours, theirs] = [output.split("\n"), wanted.split("\n")];
	const at = ours.findIndex((line, i) => line !== theirs[i]);
	const number = at < 0 ? ours.length : at;
	return {
		file,
		verdict: "different",
		output,
		line: { number: number + 1, ours: ours[number] ?? "", theirs: theirs[number] ?? "" },
		milliseconds,
	};
}

/** `<folder> [--list=file with names] [--only=regex] [--part=1/8] [--seconds=3600] [--limit=20] [--workers=3] [--out=report.json] [--top=50]` */
export class SqlTestRun {
	readonly options = new Map<string, string>();
	readonly tests: readonly SqlTest[];
	readonly results: Result[] = [];

	constructor(args: readonly string[]) {
		const [folder] = args.filter((arg) => {
			const found = /^--(\w+)=(.*)$/.exec(arg);
			if (found) this.options.set(found[1]!, found[2]!);
			return !found;
		});
		if (!folder) throw new Error("Which folder has the tests?");
		const list = this.options.get("list");
		const all = (list ? readFileSync(list, "utf8").split("\n") : readdirSync(folder)).filter((name) => name !== "");
		// Proton's own runner makes `.gen.sql` of a template.
		const names = [...new Set(all.map((name) => name.replace(/\.sql\.j2$/, ".gen.sql")))].filter((name) => name.endsWith(".sql"));
		const only = this.options.get("only") && new RegExp(this.options.get("only")!);
		const tests = names.flatMap((file): SqlTest[] => {
			const path = join(folder, file);
			const base = path.slice(0, -4);
			const reference = [`${base}.reference`, `${base.replace(/\.gen$/, "")}.reference`].find((path) => existsSync(path));
			if (!reference || !existsSync(path) || (only && !only.test(file))) return [];
			return [{ file, path, text: () => readBytes(path), expected: () => readBytes(reference) }];
		});
		if (list && !only && tests.length < names.length) {
			const known = new Set(tests.map(({ file }) => file));
			console.log(`not run, a file is missing: ${names.filter((name) => !known.has(name)).join(" ")}`);
		}
		const [part, parts] = (this.options.get("part") ?? "1/1").split("/").map(Number) as [number, number];
		this.tests = tests.filter((_, i) => i % parts === part - 1);
	}

	/** Gives the tests to so many workers, each of which runs one after the other. */
	async run(
		open: () => { run(test: SqlTest, limit: number): Promise<Outcome | "timeout" | "crash">; close(): Promise<void> },
	): Promise<void> {
		const end = performance.now() + Number(this.options.get("seconds") ?? 3600) * 1000;
		const limit = Number(this.options.get("limit") ?? 20) * 1000;
		let next = 0;
		const work = async (): Promise<void> => {
			const worker = open();
			while (next < this.tests.length && performance.now() < end) {
				const test = this.tests[next++]!;
				const start = performance.now();
				const outcome = await worker.run(test, limit);
				this.results.push(judge(test, outcome, Math.round(performance.now() - start)));
			}
			await worker.close();
		};
		await Promise.all(Array.from({ length: Number(this.options.get("workers") ?? 3) }, work));
		this.results.sort((a, b) => (a.file < b.file ? -1 : 1));
	}

	/** Shows the reasons why tests fail, the most frequent first. */
	report(): void {
		const { results, options } = this;
		const out = options.get("out");
		if (out) writeFileSync(out, JSON.stringify(results, null, 1));
		const count = new Map<string, number>();
		for (const { verdict } of results) count.set(verdict, (count.get(verdict) ?? 0) + 1);
		console.log(`${results.length} of ${this.tests.length} tests:`, Object.fromEntries(count));
		const reasons = new Map<string, string[]>();
		for (const { file, verdict, failure, line } of results) {
			if (verdict === "ok") continue;
			const text = failure ? failure.message : line ? `different: ${line.ours} | ${line.theirs}` : verdict;
			const reason = decodeUtf8(text).replace(/\s+/g, " ").slice(0, 110);
			reasons.set(reason, [...(reasons.get(reason) ?? []), file.slice(0, 5)]);
		}
		const sorted = [...reasons].sort((a, b) => b[1].length - a[1].length).slice(0, Number(options.get("top") ?? 50));
		for (const [reason, where] of sorted) console.log(String(where.length).padStart(5), reason, ` [${where.slice(0, 3).join(" ")}]`);
	}
}
