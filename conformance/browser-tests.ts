/**
 * Runs Proton's own SQL tests in Chromium, with the library as a bundler puts it into a web page, and then what an application does there:
 * `node conformance/browser-tests.ts <folder> [options of sql-tests.ts] [--workers=2]`. Each worker is a page. It shows how much memory the
 * pages have after all of their tests. `--bundle=<file>` takes what another bundler has made of `browser-page.ts`. Needs esbuild and
 * playwright: `npm install --no-save esbuild playwright`, or their folders in NODE_PATH.
 */
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { type Outcome, type SqlTest, SqlTestRun } from "./sql-results.ts";

/** What is used of the two packages. */
interface Esbuild {
	build(options: object): Promise<{ outputFiles: readonly { contents: Uint8Array }[] }>;
}
interface Page {
	goto(url: string): Promise<unknown>;
	evaluate<Result>(code: string): Promise<Result>;
	on(event: "pageerror", listener: (error: Error) => void): void;
	context(): { newCDPSession(page: Page): Promise<{ send<Result>(method: string): Promise<Result> }> };
	close(): Promise<void>;
}
interface Browser {
	newPage(): Promise<Page>;
	version(): string;
	close(): Promise<void>;
}

const require = createRequire(import.meta.url);
const esbuild = require("esbuild") as Esbuild;
const { chromium } = require("playwright") as { chromium: { launch(): Promise<Browser> } };

const run = new SqlTestRun(process.argv.slice(2));
if (!run.options.has("workers")) run.options.set("workers", "2");
if (!run.options.has("limit")) run.options.set("limit", "120");

async function bundle(): Promise<Uint8Array> {
	const { outputFiles } = await esbuild.build({
		entryPoints: [fileURLToPath(new URL("browser-page.ts", import.meta.url))],
		bundle: true,
		minify: true,
		platform: "browser",
		format: "esm",
		write: false,
		logLevel: "warning",
	});
	return outputFiles[0]!.contents;
}
const given = run.options.get("bundle");
const html = '<!doctype html><meta charset="utf-8"><script type="module" src="page.js"></script>';
const files = new Map<string, readonly [type: string, body: string | Uint8Array, headers?: Record<string, string>]>([
	["/", ["text/html", html]],
	["/strict", ["text/html", html, { "content-security-policy": "default-src 'self'" }]],
	["/page.js", ["text/javascript", given ? readFileSync(given) : await bundle()]],
	["/numbers.csv", ["text/csv", "1\n2\n3\n"]],
]);
const server = createServer(({ url = "" }, response) => {
	const [type, body, headers] = files.get(url) ?? [];
	if (type) response.writeHead(200, { "content-type": type, ...headers }).end(body);
	else response.writeHead(404).end();
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const browser = await chromium.launch();
const memories: string[] = [];

/** A page that runs tests one after the other, and that a new one replaces if it hangs. */
class PageRunner {
	readonly #path: string;
	#page: Page | undefined;
	#tests = 0;
	#firstMemory = 0;

	constructor(path = "/") {
		this.#path = path;
	}

	async #open(): Promise<Page> {
		const page = await browser.newPage();
		page.on("pageerror", (error) => console.log("An error that nothing waits for:", error.stack ?? error));
		await page.goto(origin + this.#path);
		return page;
	}

	/** Bytes in use after a garbage collection. */
	async #memory(): Promise<number> {
		const session = await this.#page!.context().newCDPSession(this.#page!);
		await session.send("HeapProfiler.collectGarbage");
		const { usedSize, backingStorageSize = 0 } = await session.send<{ usedSize: number; backingStorageSize?: number }>(
			"Runtime.getHeapUsage",
		);
		return usedSize + backingStorageSize;
	}

	async evaluate<Result>(code: string, limit: number): Promise<Result | "timeout" | "crash"> {
		const page = (this.#page ??= await this.#open());
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<"timeout">((resolve) => {
			timer = setTimeout(resolve, limit, "timeout");
		});
		const result = await Promise.race([page.evaluate<Result>(code).catch(() => "crash" as const), late]);
		clearTimeout(timer);
		if (result === "timeout" || result === "crash") {
			this.#page = undefined;
			this.#tests = 0;
			await page.close().catch(() => {});
		}
		return result;
	}

	async run(test: SqlTest, limit: number): Promise<Outcome | "timeout" | "crash"> {
		const outcome = await this.evaluate<Outcome>(`runTest(${JSON.stringify(test.text())})`, limit);
		if (this.#page && ++this.#tests === 10) this.#firstMemory = await this.#memory();
		return outcome;
	}

	async close(): Promise<void> {
		if (!this.#page) return;
		if (this.#tests > 10) {
			const [first, last] = [this.#firstMemory, await this.#memory()].map((bytes) => (bytes / 2 ** 20).toFixed(1));
			memories.push(`${first} MiB after 10 tests and ${last} MiB after ${this.#tests}`);
		}
		await this.#page.close();
	}
}

try {
	console.log(`Chromium ${browser.version()}`);
	await run.run(() => new PageRunner());
	run.report();
	for (const memory of memories) console.log(`A page has ${memory}.`);

	for (const [place, path, run] of [
		["in a page", "/", "runUse"],
		["in a page that forbids eval", "/strict", "runUse"],
		["in a worker", "/", "runUseInWorker"],
	] as const) {
		const page = new PageRunner(path);
		for (const name of await page.evaluate<string[]>("uses", 60_000)) {
			// What playwright calls itself does not have to keep to the policy of the page.
			const call = `setTimeout(() => ${run}(${JSON.stringify(name)}, ${JSON.stringify(origin)}).then(resolve))`;
			const problem = await page.evaluate<string | undefined>(`new Promise((resolve) => ${call})`, 60_000);
			console.log(problem ? `wrong ${place}: ${name}: ${problem}` : `ok ${place}: ${name}`);
			if (problem) process.exitCode = 1;
		}
		await page.close();
	}
} finally {
	await browser.close();
	server.close();
}
