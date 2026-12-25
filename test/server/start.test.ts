import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { readServerArguments, serverHelp } from "../../src/server/arguments.ts";
import { LogFile } from "../../src/server/logs.ts";
import { lockFolder } from "../../src/storage/folder-lock.ts";

describe("start of the program", () => {
	let folder: string;
	before(() => {
		folder = mkdtempSync(join(tmpdir(), "timeplus-start-"));
	});
	after(() => rmSync(folder, { recursive: true, force: true }));

	const program = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
	const run = (...args: string[]) => {
		const all = ["--experimental-strip-types", "--no-warnings", program, ...args];
		const { status, stdout, stderr } = spawnSync(process.execPath, all, { cwd: folder, encoding: "utf8" });
		return { status, stdout, stderr };
	};

	it("reads options, short or cut short, and values for the configuration", () => {
		const { given, overrides } = readServerArguments(["-Cx.xml", "--log=a.log", "--daemon", "--", "--tcp_port=1", "--path", "/x"]);
		assert.deepEqual([...given], Object.entries({ "config-file": "x.xml", "log-file": "a.log", daemon: "" }));
		assert.deepEqual([...overrides], Object.entries({ "logger.log": "a.log", tcp_port: "1", path: "/x" }));
		assert.throws(() => readServerArguments(["--nope"]), { message: "Unknown option specified: nope" });
		assert.throws(() => readServerArguments(["--pid"]), { message: "Ambiguous option specified: pid" });
		assert.throws(() => readServerArguments(["--version=1"]), { message: "Unexpected option argument: version=1" });
		assert.throws(() => readServerArguments(["-C"]), { message: "Missing option argument: config-file requires <file>" });
		assert.match(serverHelp(), /^-C<file>, --config-file=<file> {4}load configuration from a given file$/m);
	});

	it("tells what is wrong in one line, with the exit codes of Proton", () => {
		const taken = join(folder, "taken");
		const unlock = lockFolder(taken);
		const refused = run("server", "--", `--path=${taken}`, "--logger.log=", "--logger.errorlog=");
		unlock();
		assert.equal(refused.status, 76);
		const last = refused.stderr.trimEnd().split("\n").at(-1)!;
		const message = `Cannot lock file ${taken}/status. Another server instance in same directory is already running.`;
		assert.ok(last.endsWith(`<Error> Application: Code: 76. DB::Exception: ${message} (CANNOT_OPEN_FILE) (version 3.0.33)`));
		assert.deepEqual(run("server", "--nope"), { status: 78, stdout: "", stderr: "Unknown option specified: nope\n" });
		assert.equal(run("server", "--version").stdout, "proton server version 3.0.33.\n");
		assert.equal(run("nope").status, 255);
		assert.equal(run("--help").status, 0);
	});

	it("lets nobody have a folder twice, except for one that is left from a process that has died", () => {
		const path = join(folder, "data");
		const unlock = lockFolder(path);
		assert.match(
			readFileSync(join(path, "status"), "utf8"),
			new RegExp(`^PID: ${process.pid}\nStarted at: [-\\d]+ [:\\d]+\nRevision: 168\n$`),
		);
		assert.throws(() => lockFolder(path), { codeName: "CANNOT_OPEN_FILE" });
		unlock();
		assert.ok(!existsSync(join(path, "status")));
		writeFileSync(join(path, "status"), "PID: 999999999\nStarted at: 2020-01-01 00:00:00\nRevision: 168\n");
		lockFolder(path)();
	});

	it("keeps as many full log files as the configuration says", () => {
		const place = join(folder, "log");
		const file = new LogFile(join(place, "a.log"), { size: "10", count: 2, compress: false });
		for (const line of ["first line\n", "second line\n", "third line\n", "fourth line\n"]) file.write(line);
		file.close();
		assert.deepEqual(readdirSync(place).sort(), ["a.log", "a.log.0", "a.log.1"]);
		assert.equal(readFileSync(join(place, "a.log.1"), "utf8"), "second line\n");
	});
});
