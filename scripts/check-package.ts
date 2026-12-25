/**
 * Packs the package, installs it into an empty project and uses it there as others would: from strict TypeScript programs for
 * Node.js and for the browser, from JavaScript, and from the command line.
 *
 *     npm run build && node --experimental-strip-types scripts/check-package.ts
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const work = mkdtempSync(join(tmpdir(), "timeplus-package-"));

function run(command: string, args: readonly string[], { cwd = work, input = "" } = {}): string {
	try {
		return execFileSync(command, args, { cwd, input, encoding: "utf8", stdio: "pipe", timeout: 180_000 });
	} catch (error) {
		const { stdout, stderr } = error as { stdout: string; stderr: string };
		throw new Error(`${command} ${args.join(" ")} failed:\n${stdout}${stderr}`);
	}
}

const forAll = `
import { Timeplus, TimeplusError, type OpenOptions, type QueryResult, type RowStream } from "timeplus-typescript";

interface Total { customer: string; n: bigint; total: string }
const check = (is: boolean, what: string): void => { if (!is) throw new Error(what); };
const options: OpenOptions = { settings: { max_block_size: 100 } };
const db = await Timeplus.open(options);
await db.exec("CREATE STREAM bought (customer string, amount decimal(10, 2))");
const totals: RowStream<Total> = await db.stream<Total>(
	"SELECT customer, count() AS n, sum(amount) AS total FROM bought GROUP BY customer EMIT ON UPDATE",
);
await db.insert("bought", [{ customer: "a", amount: "1.50" }, { customer: "a", amount: 2 }]);
for await (const { customer, n, total } of totals) {
	check(customer === "a" && n === 2n && total === "3.5", [customer, n, total].join());
	break;
}
const { rows }: QueryResult<{ n: bigint }> = await db.query<{ n: bigint }>("SELECT count() AS n FROM table(bought)");
check(rows[0]?.n === 2n, "the number of rows");
const error: unknown = await db.query("SELECT * FROM nope").then(() => undefined, (reason: unknown) => reason);
check(error instanceof TimeplusError && error.codeName === "UNKNOWN_STREAM", String(error));
`;

const forNode = `${forAll}
import { serve, type RunningServer } from "timeplus-typescript/server";
const server: RunningServer = await serve(db, { ports: { tableHttp: 0 } });
const answer = await fetch(\`http://127.0.0.1:\${server.ports.tableHttp}/?query=SELECT+sum(amount)+FROM+bought\`);
check((await answer.text()).trim() === "3.5", "the answer of the server");
await server.close();
await db.close();

for (const workers of [true, false]) {
	const onDisk = await Timeplus.open({ path: \`data-\${workers}\`, workers });
	await onDisk.exec("CREATE STREAM t (a string) ENGINE = MergeTree ORDER BY a SETTINGS max_bytes_to_merge_at_max_space_in_pool = 1");
	for (let i = 0; i < 2; i++) await onDisk.exec("INSERT INTO t SELECT to_string(number) || repeat('x', 100) FROM numbers(60000)");
	await onDisk.exec("OPTIMIZE STREAM t FINAL");
	const { rows: metrics } = await onDisk.query<{ value: bigint }>("SELECT value FROM system.metrics WHERE metric = 'GlobalThread'");
	check(metrics[0]?.value === (workers ? 2n : 1n), \`the number of threads with workers: \${workers}\`);
	const { rows: merged } = await onDisk.query<{ rows: bigint }>("SELECT rows FROM system.parts WHERE active AND table = 't'");
	check(merged.length === 1 && merged[0]?.rows === 120000n, "the merged part");
	// The program ends although a thread waits for work.
	if (!workers) await onDisk.close();
}
check(import.meta.resolve("timeplus-typescript/merge-worker").endsWith("merge-worker.js"), "the code of a thread, for bundlers");
console.log("works");
`;

try {
	const [packed] = JSON.parse(run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", work], { cwd: root })) as [
		{ filename: string; size: number; unpackedSize: number; files: { path: string }[] },
	];
	const names = packed.files.map(({ path }) => path);
	const wanted = [
		"README.md",
		"CHANGELOG.md",
		"LICENSE",
		"NOTICE",
		"docs/api.md",
		"dist/index.js",
		"dist/index.d.ts",
		"dist/node.js",
		"dist/cli.js",
		"dist/storage/threads/merge-worker.js",
	];
	for (const name of wanted) assert.ok(names.includes(name), `${name} is not in the package`);
	for (const name of names) assert.match(name, /^(dist|docs)\/|^[A-Z]+(\.md)?$|^package\.json$/, `${name} should not be in the package`);

	writeFileSync(join(work, "package.json"), JSON.stringify({ name: "user", private: true, type: "module" }));
	run("npm", ["install", "--no-audit", "--no-fund", "--omit=dev", join(work, packed.filename)]);
	const installed = Object.keys((JSON.parse(run("npm", ["ls", "--json", "--all"])) as { dependencies: object }).dependencies);
	assert.deepEqual(installed, ["timeplus-typescript"]);

	writeFileSync(join(work, "for-node.ts"), forNode);
	writeFileSync(join(work, "for-browser.ts"), forAll);
	const strict = ["--strict", "--exactOptionalPropertyTypes", "--noUncheckedIndexedAccess", "--target", "ES2024"];
	const tsc = (...args: string[]): string => run(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), ...strict, ...args]);
	// Without skipLibCheck, so that the types of the package are checked too.
	const nodeTypes = ["--lib", "ES2024,ESNext.Disposable", "--typeRoots", join(root, "node_modules/@types"), "--types", "node"];
	tsc(...nodeTypes, "--module", "ESNext", "--moduleResolution", "bundler", "--noEmit", "for-node.ts");
	tsc(...nodeTypes, "--module", "NodeNext", "--outDir", "out", "for-node.ts");
	const browserTypes = ["--lib", "ES2024,DOM,DOM.AsyncIterable", "--types", ""];
	tsc(
		...browserTypes,
		"--module",
		"ESNext",
		"--moduleResolution",
		"bundler",
		"--customConditions",
		"browser",
		"--noEmit",
		"for-browser.ts",
	);
	// Also with the types of an older language, and with neither those of Node.js nor those of the browser.
	writeFileSync(join(work, "plain.ts"), forAll);
	for (const lib of ["ES2022", "ES2022,DOM"]) {
		for (const [module, resolution] of [
			["NodeNext", "NodeNext"],
			["ESNext", "bundler"],
		] as const) {
			tsc("--target", "ES2022", "--lib", lib, "--types", "", "--module", module, "--moduleResolution", resolution, "--noEmit", "plain.ts");
		}
	}
	assert.equal(run(process.execPath, ["out/for-node.js"]).trim(), "works");

	const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
	const cli = (args: readonly string[], input?: string): string => run("npx", ["--no-install", "timeplus-ts", ...args], { input });
	assert.ok(cli(["--version"]).includes(version));
	assert.match(cli(["--help"]), /timeplus-ts server/);
	const counted = [
		"local",
		"--input-format",
		"CSV",
		"--structure",
		"kind string",
		"--table",
		"t",
		"-q",
		"SELECT kind, count() FROM t GROUP BY kind",
	];
	assert.equal(cli(counted, "a\na\n"), "a\t2\n");
	const megabytes = (bytes: number): string => `${(bytes / 1e6).toFixed(1)} MB`;
	const sizes = `${names.length} files, ${megabytes(packed.size)} packed, ${megabytes(packed.unpackedSize)} unpacked`;
	console.log(`${packed.filename}: ${sizes}, works in an empty project`);
} finally {
	rmSync(work, { recursive: true, force: true });
}
