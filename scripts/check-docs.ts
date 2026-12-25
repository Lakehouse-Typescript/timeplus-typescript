/**
 * Runs the examples of the documentation with the built package: `npm run build && node --experimental-strip-types scripts/check-docs.ts [page…]`
 *
 * - `ts` blocks are checked for types and run. If a `text` block comes next, it is what the program prints.
 * - The `sql` blocks of a page run one after the other in one database. A `text` block has the rows of the last query before it.
 * - An `sql live` block is a query that goes on. The `text` block after the next `sql` block has the rows it has given by then.
 * - `ts check` blocks are only checked for types, blocks with `ignore` are left alone.
 * - Links lead to files and headings that are there.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { RowStream } from "../src/index.ts";

const root = resolve(import.meta.dirname, "..");
// Inside of the package, so that its name leads to itself.
const work = mkdtempSync(join(root, ".docs-check-"));
const errors: string[] = [];

interface Block {
	readonly page: string;
	readonly line: number;
	readonly language: string;
	readonly marks: readonly string[];
	readonly text: string;
	prints?: string;
}

function blocksOf(page: string): Block[] {
	const blocks: Block[] = [];
	const lines = readFileSync(join(root, page), "utf8").split("\n");
	let last = Number.NEGATIVE_INFINITY;
	for (let i = 0; i < lines.length; i++) {
		const [, indent, language, marks] = /^(\s*)```(\S+)\s*(.*)$/.exec(lines[i]!) ?? [];
		if (indent === undefined) continue;
		const start = i + 1;
		while (lines[++i]!.trim() !== "```");
		const text = lines
			.slice(start, i)
			.map((line) => line.slice(indent.length))
			.join("\n");
		// Only a sentence or two may stand between a program and what it prints.
		if (language === "text") {
			if (start - last <= 6 && blocks.length > 0) blocks.at(-1)!.prints = text.trimEnd();
			last = Number.NEGATIVE_INFINITY;
		} else {
			blocks.push({ page, line: start, language: language!, marks: marks!.split(/\s+/), text });
			last = i;
		}
	}
	return blocks.filter(({ marks }) => !marks.includes("ignore"));
}

const anchorOf = (heading: string): string =>
	heading
		.toLowerCase()
		.replace(/`|[^\p{L}\p{N} _-]/gu, "")
		.trim()
		.replaceAll(" ", "-");

function checkLinks(page: string): void {
	const text = readFileSync(join(root, page), "utf8").replace(/```[\s\S]*?```/g, "");
	for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
		if (/^[a-z]+:/.test(target!)) continue;
		const [path, anchor] = target!.split("#") as [string, string | undefined];
		const file = path === "" ? join(root, page) : resolve(root, dirname(page), path);
		if (!existsSync(file)) errors.push(`${page}: ${target} does not exist`);
		else if (anchor !== undefined) {
			const headings = [...readFileSync(file, "utf8").matchAll(/^#+ (.+)$/gm)].map(([, heading]) => anchorOf(heading!));
			if (!headings.includes(anchor)) errors.push(`${page}: ${target} names no heading`);
		}
	}
}

/** Rows under the names of their columns, as the pages show them. */
function tableOf(names: readonly string[], rows: readonly (readonly unknown[])[]): string {
	const show = (value: unknown): string => {
		if (value === null) return "NULL";
		if (value instanceof Map) return JSON.stringify(Object.fromEntries(value), plain);
		return typeof value === "object" ? JSON.stringify(value, plain) : String(value);
	};
	const lines = [names, ...rows.map((row) => row.map(show))];
	const widths = names.map((_, i) => Math.max(...lines.map((line) => line[i]!.length)));
	return lines
		.map((line) =>
			line
				.map((cell, i) => cell.padEnd(widths[i]!))
				.join("  ")
				.trimEnd(),
		)
		.join("\n");
}

const plain = (_: string, value: unknown): unknown => (typeof value === "bigint" ? Number(value) : value);

async function runPrograms(programs: readonly Block[]): Promise<void> {
	mkdirSync(join(work, "src"));
	const nameOf = ({ page, line }: Block): string => `${page.replace(/\W/g, "_")}_${line}`;
	for (const block of programs) writeFileSync(join(work, "src", `${nameOf(block)}.ts`), `${block.text}\nexport {};\n`);
	const compilerOptions = {
		target: "ES2024",
		lib: ["ES2024", "ESNext.Disposable", "DOM"],
		module: "NodeNext",
		strict: true,
		noUncheckedIndexedAccess: true,
		exactOptionalPropertyTypes: true,
		types: ["node"],
		outDir: "out",
		rootDir: "src",
	};
	writeFileSync(join(work, "tsconfig.json"), JSON.stringify({ compilerOptions, include: ["src"] }));
	try {
		execFileSync(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", work], { encoding: "utf8" });
	} catch (error) {
		errors.push(`The examples have type errors:\n${(error as { stdout: string }).stdout}`);
	}
	for (const block of programs) {
		if (block.marks.includes("check")) continue;
		const cwd = mkdtempSync(join(work, "run-"));
		const run = spawnSync(process.execPath, [join(work, "out", `${nameOf(block)}.js`)], { cwd, encoding: "utf8", timeout: 30_000 });
		const place = `${block.page}:${block.line}`;
		if (run.status !== 0) errors.push(`${place} ends with ${run.status ?? run.signal}:\n${run.stderr}`);
		else if (block.prints !== undefined && run.stdout.trim() !== block.prints) {
			errors.push(`${place} prints\n${run.stdout}\nand not\n${block.prints}`);
		}
	}
}

async function runScripts(blocks: readonly Block[]): Promise<void> {
	const { Timeplus } = (await import(join(root, "dist/node.js"))) as typeof import("../src/node.ts");
	const db = await Timeplus.open({ values: { datetime: "string" } });
	let live: RowStream<unknown[]> | undefined;
	for (const { page, line, text, marks, prints } of blocks) {
		try {
			if (marks.includes("live")) {
				live = await db.stream<unknown[]>(text.replace(/;\s*$/, ""), {}, { rowMode: "array" });
				continue;
			}
			let shown: string | undefined;
			if (live) {
				await db.exec(text);
				const names = live.columns.map(({ name }) => name);
				const rows: unknown[][] = [];
				const enough = (prints ?? "").split("\n").length - 1;
				const timer = setTimeout(() => live!.close(), 5000);
				for await (const row of live) if (rows.push(row) === enough) break;
				clearTimeout(timer);
				live = undefined;
				shown = tableOf(names, rows);
			} else if (prints === undefined) await db.exec(text);
			else {
				const at = text.trimEnd().replace(/;$/, "").lastIndexOf(";") + 1;
				if (at > 0) await db.exec(text.slice(0, at));
				const { columns, rows } = await db.query<unknown[]>(text.slice(at).replace(/;\s*$/, ""), {}, { rowMode: "array" });
				shown = tableOf(
					columns.map(({ name }) => name),
					rows,
				);
			}
			if (prints !== undefined && shown !== prints) errors.push(`${page}:${line} gives\n${shown}\nand not\n${prints}`);
		} catch (error) {
			errors.push(`${page}:${line}: ${(error as Error).message}`);
		}
	}
	await db.close();
}

const given = process.argv.slice(2);
const pages = given.length > 0 ? given : ["README.md", ...globSync("docs/*.md", { cwd: root }).sort()];
for (const page of pages) checkLinks(page);
const blocks = pages.flatMap(blocksOf);
const programs = blocks.filter(({ language }) => language === "ts");
const scripts = blocks.filter(({ language }) => language === "sql");
try {
	await runPrograms(programs);
	for (const page of pages) await runScripts(scripts.filter((block) => block.page === page));
} finally {
	rmSync(work, { recursive: true, force: true });
}
console.log(`${pages.length} pages, ${programs.length} programs, ${scripts.length} blocks of SQL`);
if (errors.length > 0) {
	console.error(`\n${errors.join("\n\n")}\n\n${errors.length} problems`);
	process.exitCode = 1;
}
