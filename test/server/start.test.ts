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
		const misplaced =
			"Unknown option specified: http_port. Values for the configuration come after --, as in: timeplus server -- --http_port=<value>";
		assert.throws(() => readServerArguments(["--http_port=1"]), { message: misplaced });
		assert.throws(() => readServerArguments(["--confg-file=x"]), { message: /confg-file\. Maybe you meant: \['config-file'\]$/ });
		assert.throws(() => readServerArguments(["x.yaml"]), { message: /^Unexpected argument: x\.yaml\. .*--config-file=x\.yaml$/ });
		assert.throws(() => readServerArguments(["--", "path=x"]), { message: /^Unexpected argument: path=x\. .*--logger\.level=warning$/ });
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
		assert.equal(run("nope").stderr, "There is no command nope. Run timeplus --help for usage.\n");
		assert.equal(run("nope").status, 255);
		assert.equal(run("--help").status, 0);
		const help = run("client", "-h");
		assert.equal(help.status, 0);
		assert.match(help.stdout, /^Usage: timeplus client/);
		assert.deepEqual(help, run("client", "--help"));
	});

	it("says what is wrong with a configuration, also if messages go only to files", () => {
		const start = (config: string, ...values: string[]) => {
			const file = join(folder, "start.yaml");
			writeFileSync(file, `path: ${folder}/start\nlogger: { log: ${folder}/start.log, console: false }\n${config}`);
			const { status, stderr } = run("server", "-C", file, "--", ...values);
			return { status, last: stderr.trimEnd().split("\n").at(-1)! };
		};
		const portAsText = start("node: { tcp: { port: abc } }");
		assert.equal(portAsText.status, 318 & 255);
		assert.match(portAsText.last, /The value of node\.tcp\.port in the configuration is not a valid number: abc\./);
		assert.match(start("", "--http_port=70000").last, /The port 70000 of http_port in the configuration is larger than 65535/);
		assert.match(start("users_config: nobody.yaml").last, /Configuration file .*nobody\.yaml doesn't exist/);
		const mistakes = "node: { tcp: { prot: 1 } }\nsettings: { global: { max_blok_size: 1 } }";
		const withoutProfile = start(mistakes);
		assert.equal(withoutProfile.status, 180);
		assert.match(withoutProfile.last, /Settings profile `default` not found\. \(THERE_IS_NO_PROFILE\)/);
		assert.equal(start(`${mistakes}\nprofiles: { default: { max_threads: 3 } }`).status, 139);
		const log = readFileSync(join(folder, "start.log"), "utf8");
		assert.match(
			log,
			/<Warning> Application: Nothing uses the value node\.tcp\.prot of the configuration\. Maybe you meant: \['node\.tcp\.port'\]/,
		);
		assert.match(log, /<Warning> Settings: Unknown setting settings\.global\.max_blok_size, skipping/);

		writeFileSync(join(folder, "file"), "");
		const refused = run("server", "--", `--path=${folder}/file/data`);
		assert.equal(refused.status, 172);
		assert.match(refused.stderr, /Cannot write to the folder .*\/file\/data.*: .*\/file is a file\. .*--path=<folder>/);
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
