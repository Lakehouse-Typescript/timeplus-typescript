import assert from "node:assert/strict";
import type { Socket } from "node:net";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { ByteWriter } from "../../src/common/bytes.ts";
import { ByteInput } from "../../src/server/wire/byte-input.ts";
import { readTypedSettings } from "../../src/server/wire/wire-settings.ts";

test("settings of old clients, such as the JDBC driver, come with their type", async () => {
	const output = new ByteWriter();
	const numbers = { max_block_size: 1000, extremes: 1, max_execution_time: 60, max_threads: 0 };
	for (const [name, value] of Object.entries(numbers)) {
		output.string(name);
		output.varUInt(value);
	}
	for (const [name, value] of Object.entries({ totals_mode: "after_having_auto", totals_auto_threshold: "0.5", of_a_later_version: "x" })) {
		output.string(name);
		output.string(value);
	}
	output.string("");
	output.string("behind");
	const socket = new PassThrough();
	const input = new ByteInput(socket as unknown as Socket);
	socket.end(output.copy());
	const settings = await readTypedSettings(input);
	assert.deepEqual(Object.fromEntries(settings.map(({ name, value }) => [name, value])), {
		max_block_size: "1000",
		extremes: "1",
		max_execution_time: "60",
		max_threads: "0",
		totals_mode: "after_having_auto",
		totals_auto_threshold: "0.5",
		of_a_later_version: "x",
	});
	assert.equal(await input.string(), "behind");
});
