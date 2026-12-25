import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DiskFiles } from "../../src/storage/disk-files.ts";
import { Server } from "./support.ts";

test("users and their rights are still there after a restart", async () => {
	const folder = mkdtempSync(join(tmpdir(), "access-"));
	try {
		const server = new Server(new DiskFiles(folder));
		await server.prepare(
			"CREATE ROLE reader",
			"CREATE SETTINGS PROFILE slow SETTINGS max_threads = 3 MIN 1 MAX 8 TO reader",
			"CREATE USER `somebody else` IDENTIFIED WITH sha256_password BY 'geheim' DEFAULT DATABASE system SETTINGS PROFILE slow",
			"CREATE USER gone",
			"GRANT SELECT ON d.* TO reader WITH GRANT OPTION",
			"REVOKE SELECT(secret) ON d.t FROM reader",
			"GRANT reader TO `somebody else` WITH ADMIN OPTION",
			"CREATE QUOTA few KEYED BY user_name FOR INTERVAL 1 hour MAX queries = 10 TO reader",
			"CREATE ROW POLICY some ON d.t USING a = 'ü' AS RESTRICTIVE TO ALL EXCEPT reader",
			"DROP USER gone",
		);
		const everything = [
			"SHOW ACCESS",
			"SELECT id, name FROM system.users WHERE storage = 'metastore'",
			"SELECT id, name FROM system.roles WHERE storage = 'metastore'",
		];
		const all = async (one: Server): Promise<string[]> => {
			const answers: string[] = [];
			for (const sql of everything) answers.push(await one.as("proton", sql));
			return answers;
		};
		const before = await all(server);
		assert.match(before[0]!, /GRANT reader TO `somebody else` WITH ADMIN OPTION/);
		assert.match(before[0]!, /USING a = \\'ü\\' TO ALL EXCEPT reader/);

		// Left by a server that was killed while it made a user.
		writeFileSync(join(folder, "access", "12d5467b-d901-4e37-941f-cbe1a7f17de1.sql.tmp"), "ATTACH USER");
		const next = new Server(new DiskFiles(folder));
		assert.deepEqual(await all(next), before);
		assert.equal(await next.as("somebody else:geheim", "SELECT get_setting('max_threads'), current_database()"), "3\tsystem");
		assert.match(await next.as("somebody else:falsch", "SELECT 1"), /AUTHENTICATION_FAILED/);

		await next.prepare(
			"DROP USER `somebody else`",
			"DROP ROLE reader",
			"DROP SETTINGS PROFILE slow",
			"DROP QUOTA few",
			"DROP ROW POLICY some ON d.t",
		);
		assert.deepEqual(readdirSync(join(folder, "access")), []);
	} finally {
		rmSync(folder, { recursive: true });
	}
});

test("somebody without rights can only stop own queries", async () => {
	const server = new Server();
	await server.prepare(
		"CREATE DATABASE d",
		"CREATE STREAM d.t(a int)",
		"CREATE USER a, b, admin",
		"GRANT SELECT ON d.* TO a, b",
		"GRANT KILL QUERY ON *.* TO admin",
	);
	const wait = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));
	const kill = (user: string): Promise<string> => server.as(user, "KILL QUERY WHERE user = 'a' SYNC");
	for (const [user, stops] of [
		["a", true],
		["b", false],
		["admin", true],
	] as const) {
		let done = "";
		void server.as("a", "SELECT a FROM d.t").then((answer) => (done = answer));
		await wait(300);
		await kill(user);
		await wait(100);
		assert.equal(/QUERY_WAS_CANCELLED/.test(done), stops, `${user}: ${done}`);
		if (!stops) await kill("admin");
	}
});
