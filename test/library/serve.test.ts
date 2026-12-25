import assert from "node:assert/strict";
import { test } from "node:test";
import { Timeplus } from "../../src/node.ts";
import { serve } from "../../src/server/index.ts";

test("clients use a database that a program has open", async () => {
	const db = await Timeplus.open();
	await db.exec("CREATE STREAM t (id int32)");
	const server = await serve(db, { ports: { http: 0, tableHttp: 0 } });
	assert.deepEqual(Object.keys(server.ports).sort(), ["http", "tableHttp"]);
	const ask = async (port: number, sql: string): Promise<string> =>
		(await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: sql })).text();
	const { http, tableHttp } = server.ports as { http: number; tableHttp: number };

	const live = await db.stream("SELECT id FROM t LIMIT 2");
	assert.equal(await ask(http, "INSERT INTO t (id) VALUES (1), (2)"), "");
	const seen: unknown[] = [];
	for await (const row of live) seen.push(row);
	assert.deepEqual(seen, [{ id: 1 }, { id: 2 }]);
	await db.query("SELECT count() FROM table(t)");
	assert.equal(await ask(tableHttp, "SELECT sum(id) FROM t"), "3\n");

	await server.close();
	await assert.rejects(ask(http, "SELECT 1"));
	assert.equal((await db.query("SELECT 1")).rows.length, 1);
	await db.close();
});
