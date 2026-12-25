import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Configuration } from "../../src/server/config/node.ts";
import { parseXml } from "../../src/server/config/xml.ts";
import { pythonRequirements } from "../../src/server/python-requirements.ts";
import { programPath } from "../../src/storage/node-scripts.ts";
import type { PythonRequirements } from "../../src/udf/python/requirements.ts";
import { FakeS3 } from "../external/fake-s3.ts";
import { TestClient } from "../system/support.ts";

const python = programPath("python3");
const hasPip = python !== undefined && spawnSync(python, ["-m", "pip", "--version"]).status === 0;
const options = hasPip ? {} : { skip: "there is no pip" };

const folder = mkdtempSync(join(tmpdir(), "timeplus-packages-"));
after(() => rmSync(folder, { recursive: true, force: true }));
// pip takes only what is made here, and asks no server.
const wheels = join(folder, "wheels");
Object.assign(process.env, { PIP_NO_INDEX: "1", PIP_FIND_LINKS: wheels, PIP_BREAK_SYSTEM_PACKAGES: "1", PIP_CONFIG_FILE: "/dev/null" });

const makeWheels = `import os, sys, zipfile
os.makedirs(sys.argv[1])
for version in ("1.0", "2.0"):
    info = f"tinyudf-{version}.dist-info"
    with zipfile.ZipFile(f"{sys.argv[1]}/tinyudf-{version}-py3-none-any.whl", "w") as wheel:
        wheel.writestr("tinyudf/__init__.py", f"version = '{version}'")
        wheel.writestr(f"{info}/METADATA", f"Metadata-Version: 2.1\\nName: tinyudf\\nVersion: {version}\\n")
        wheel.writestr(f"{info}/WHEEL", "Wheel-Version: 1.0\\nGenerator: test\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n")
        wheel.writestr(f"{info}/RECORD", f"tinyudf/__init__.py,,\\n{info}/METADATA,,\\n{info}/WHEEL,,\\n{info}/RECORD,,\\n")
`;

class Follower {
	readonly s3 = new FakeS3();
	readonly messages: string[] = [];
	readonly client: TestClient;
	readonly requirements: PythonRequirements | undefined;

	constructor(base: string, more = "", hasPython = true) {
		this.client = new TestClient({
			web: { fetch: this.s3.fetch },
			userFunctions: { python: () => (hasPython ? python : undefined), pythonFolder: join(folder, base) },
			log: (level, _, message) => this.messages.push(`${level}: ${message}`),
		});
		const values = `<url>http://localhost/bucket/list.txt</url><access_key_id>a</access_key_id><secret_access_key>b</secret_access_key>${more}`;
		const config = parseXml(`<proton><python_requirements>${values}</python_requirements></proton>`, "config.xml");
		this.requirements = pythonRequirements(new Configuration(config), this.client.engine);
	}

	/** Looks at a list once. Gives the result and the messages. */
	async follow(list: string, attempt = 1): Promise<[result: boolean, ...messages: string[]]> {
		this.s3.put("list.txt", list);
		this.messages.length = 0;
		const isDone = await this.requirements!.follow(this.client.engine.userFunctions.code.packages, attempt);
		const short = (text: string): string =>
			text.replaceAll("'http://localhost/bucket/list.txt'", "LIST").replace(/\b[0-9a-f]{32}\b/, "DIGEST");
		return [isDone, ...this.messages.map(short)];
	}
}

test("packages that a file in S3 names are installed, and again when it changes", options, async () => {
	spawnSync(python!, ["-c", makeWheels, wheels]);
	const one = new Follower("one");
	const version = "CREATE FUNCTION tiny_version(x int8) RETURNS string LANGUAGE PYTHON AS $$\nimport tinyudf\n";
	const applied = "information: Successfully applied Python requirements from LIST (digest DIGEST)";
	const applying = "information: Applying Python requirements from LIST: 1 requirement(s), digest DIGEST";
	assert.deepEqual(await one.follow("# ours\n tinyudf==1.0 \n"), [true, `${applying} (attempt 1)`, applied]);
	await one.client.run(`${version}def tiny_version(xs):\n    return [tinyudf.version for x in xs]\n$$`);
	assert.equal(await one.client.run("SELECT tiny_version(1::int8)"), "1.0");
	const known = "Python requirements from LIST are already applied (digest DIGEST), skipping";
	assert.deepEqual(await one.follow("# ours\n tinyudf==1.0 \n", 2), [true, `debug: ${known}`]);
	assert.deepEqual(await one.follow("tinyudf==2.0", 3), [true, `${applying} (attempt 3)`, applied]);
	assert.equal(await one.client.run("SELECT tiny_version(1::int8)"), "2.0");
	assert.deepEqual(await new Follower("one").follow("tinyudf==2.0"), [true, `information: ${known}`]);
	const nothing = "Python requirements file LIST has no requirements, nothing to install";
	assert.deepEqual(await one.follow("\n # nothing\n"), [true, `information: ${nothing}`]);
	// what fails takes the place of the last task
	const [isDone, , failure] = await one.follow("nosuchudf", 4);
	assert.equal(isDone, false);
	const reason = "Failed to validate requirements installation: pip command failed";
	assert.match(
		failure!,
		new RegExp(
			`^error: Python requirements install task 's3-requirements-\\w{8}-attempt-4' failed: error_code=702 error_message='${reason}`,
		),
	);
	const tasks = "SELECT substring(task_id, 25), status, package_name, error_code FROM system.python_package_tasks";
	assert.equal(await one.client.run(tasks), "-attempt-4\tFailed\trequirements.txt\t702");
	await assert.rejects(one.follow("-r more.txt"), /Requirements line '-r more\.txt' is not supported/);
	await assert.rejects(one.follow("#".repeat(1_100_000)), /is too large: 1048577 bytes \(max 1048576\)/);
	await assert.rejects(new Follower("one", "<index_url>nowhere</index_url>").follow("tinyudf"), /Invalid --index-url value 'nowhere'/);
});

test("the file is read in the background, and errors are only messages", options, async () => {
	const until = async (one: Follower, text: RegExp): Promise<void> => {
		for (let i = 0; i < 1000 && !one.messages.some((message) => text.test(message)); i++) await new Promise((done) => setTimeout(done, 20));
		assert.ok(
			one.messages.some((message) => text.test(message)),
			one.messages.join("\n"),
		);
	};
	const missing = new Follower("two");
	missing.requirements!.start();
	await until(missing, /^error: Failed to reconcile Python requirements from '\S+' \(attempt 1\): Code: 499\. /);
	await until(missing, /^warning: Python requirements reconciliation attempt 1 did not complete, retrying in 30s$/);
	await missing.requirements!.stop();
	const without = new Follower("two", "", false);
	without.requirements!.start();
	await until(without, /^warning: Skipping Python requirements reconciliation from '\S+': /);
	assert.throws(() => new Follower("two", "<poll_interval_sec>often</poll_interval_sec>"), /Not a valid unsigned integer: often/);
	assert.equal(pythonRequirements(new Configuration(parseXml("<proton/>", "config.xml")), missing.client.engine), undefined);
});
