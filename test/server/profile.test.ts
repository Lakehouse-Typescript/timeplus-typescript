import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readServerConfig, Server } from "../../src/server/server.ts";

const sleep = (milliseconds: number): Promise<void> => new Promise((done) => setTimeout(done, milliseconds));

/** Runs a test on a server with these profiles. Its user may do everything and has no limits. */
async function withProfiles(
	profiles: string,
	more: string,
	run: (ask: (query: string) => Promise<string>, server: Server) => Promise<void>,
) {
	const folder = mkdtempSync(join(tmpdir(), "profile-test-"));
	const configPath = join(folder, "config.xml");
	const places = `<listen_host>127.0.0.1</listen_host><path>${folder}/data</path><users_config>users.xml</users_config>`;
	writeFileSync(configPath, `<proton>${places}<logger><level>fatal</level></logger>${more}</proton>`);
	const user = "<owner><password>x</password><profile>all</profile><access_management>1</access_management></owner>";
	const all = "<all><readonly>0</readonly><max_rows_to_read>0</max_rows_to_read></all>";
	writeFileSync(join(folder, "users.xml"), `<proton><users>${user}</users><profiles>${profiles}${all}</profiles></proton>`);
	try {
		const server = new Server({ config: readServerConfig(configPath), configPath, ports: { http: 0 } });
		await server.start();
		const ask = async (query: string): Promise<string> => {
			const answer = await fetch(`http://127.0.0.1:${server.ports.http}/?user=owner&password=x`, { method: "POST", body: query });
			return (await answer.text()).trimEnd();
		};
		try {
			await run(ask, server);
		} finally {
			await server.stop();
		}
	} finally {
		rmSync(folder, { recursive: true });
	}
}

const joined = "(SELECT 2 AS a) AS l LEFT JOIN (SELECT 1 AS a, 'x' AS s) AS r ON l.a = r.a";

test("views, tasks and mutations have the settings of the default profile, which come before those for all", async () => {
	const profile = "<default><join_use_nulls>1</join_use_nulls><max_rows_to_read>3</max_rows_to_read><readonly>1</readonly></default>";
	const forAll = "<settings><global><join_use_nulls>0</join_use_nulls><max_threads>2</max_threads></global></settings>";
	await withProfiles(profile, forAll, async (ask, { engine }) => {
		assert.deepEqual(
			["join_use_nulls", "max_rows_to_read", "max_threads"].map((name) => engine.settings.string(name)),
			["1", "3", "2"],
		);
		const statements = [
			"CREATE STREAM l (a int)",
			"CREATE STREAM r (a int, s string) ENGINE = Memory",
			"CREATE STREAM seen (a int, s nullable(string))",
			"CREATE STREAM done (x bool)",
			"CREATE STREAM m (k int, v int) ENGINE = MergeTree ORDER BY k SETTINGS index_granularity = 2",
			"INSERT INTO m SELECT number, 7 FROM numbers(5)",
			"INSERT INTO r (a, s) VALUES (1, 'one')",
			"CREATE MATERIALIZED VIEW v INTO seen AS SELECT l.a AS a, r.s AS s FROM l LEFT JOIN r ON l.a = r.a",
			`CREATE TASK t SCHEDULE 1s TIMEOUT 5s INTO done AS SELECT is_null(r.s) AS x FROM ${joined}`,
			`ALTER STREAM m UPDATE v = (SELECT is_null(r.s) FROM ${joined}) WHERE 1 SETTINGS mutations_sync = 2`,
		];
		for (const sql of statements) assert.equal(await ask(sql), "", sql);
		assert.equal(await ask("SELECT count(), sum(v) FROM m"), "5\t5");
		for (let i = 0; i < 4; i++) assert.equal(await ask("INSERT INTO l (a) VALUES (1), (2)"), "");
		const becomes = async (query: string, expected: string): Promise<void> => {
			for (let i = 0; i < 100 && (await ask(query)) !== expected; i++) await sleep(50);
			assert.equal(await ask(query), expected);
		};
		// The limit is for queries: a view gets all rows.
		await becomes("SELECT a, s, count() FROM table(seen) GROUP BY a, s ORDER BY a", "1\tone\t4\n2\t\\N\t4");
		await becomes("SELECT DISTINCT x FROM table(done)", "true");
	});
});

test("the server itself can have another profile", async () => {
	const profiles = "<default><join_use_nulls>1</join_use_nulls></default><own><max_threads>3</max_threads><profile>base</profile></own>";
	const base = "<base><checkpoint_interval>7</checkpoint_interval></base>";
	await withProfiles(profiles + base, "<system_profile>own</system_profile>", async (_, { engine }) => {
		const names = ["join_use_nulls", "max_threads", "checkpoint_interval"];
		assert.deepEqual(
			names.map((name) => engine.settings.string(name)),
			["0", "3", "7"],
		);
	});
	const message = "There is no settings profile `none` in user directories: , while trying to set settings profile none";
	const missing = withProfiles("<default/>", "<system_profile>none</system_profile>", async () => {});
	await assert.rejects(missing, { codeName: "THERE_IS_NO_PROFILE", message });
});
