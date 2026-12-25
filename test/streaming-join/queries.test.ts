import assert from "node:assert/strict";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { StreamClient } from "../stream/client.ts";
import { joinCases } from "./cases.ts";
import { LiveQuery } from "./live.ts";

for (const { name, create, steps, quiet = 0, queries } of joinCases) {
	test(name, async (t) => {
		const client = await StreamClient.start();
		t.after(() => client.engine.stop());
		const run = async (sql: string): Promise<void> => {
			if (sql !== "flush") assert.equal(await client.run(sql), "", sql);
			else for (const stream of ["a", "b"]) await client.stream(stream).flush();
		};
		for (const sql of create) await run(sql);
		const live: LiveQuery[] = [];
		for (const sql of Object.keys(queries)) live.push(await LiveQuery.start(client, sql));
		await LiveQuery.settle(live, 150);
		for (const sql of steps) {
			await run(sql);
			await LiveQuery.settle(live, quiet > 0 ? 200 : 60);
		}
		if (quiet > 0) await LiveQuery.settle(live, quiet);
		const answers = () => Object.fromEntries(Object.keys(queries).map((sql, i) => [sql, live[i]!.text]));
		// On a busy machine the last rows need longer.
		for (let i = 0; i < 25 && !isDeepStrictEqual(answers(), { ...queries }); i++) await LiveQuery.settle(live, 100);
		assert.deepEqual(answers(), queries);
		for (const query of live) if (!query.error) await query.stop();
	});
}
