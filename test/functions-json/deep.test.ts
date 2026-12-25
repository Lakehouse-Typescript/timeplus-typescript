import assert from "node:assert/strict";
import { test } from "node:test";
import { stringToBytes } from "../../src/common/bstr.ts";
import { toDbError } from "../../src/common/errors.ts";
import { Timeplus, TimeplusError } from "../../src/index.ts";
import { JsonDocument } from "../../src/serialization/json-document.ts";

test("texts of any depth are read or refused without filling the stack", () => {
	const document = new JsonDocument();
	const nested = (depth: number, open: string, close: string): Uint8Array => stringToBytes(`${open.repeat(depth)}1${close.repeat(depth)}`);
	for (const [open, close] of [
		["[", "]"],
		['{"a":', "}"],
	] as const) {
		for (const [depth, isTolerant, isRead] of [
			[1024, false, true],
			[1025, false, false],
			[4000, true, true],
			[1_000_000, true, false],
		] as const) {
			const bytes = nested(depth, open, close);
			assert.equal(document.parse(bytes, 0, bytes.length, isTolerant), isRead, `${depth} times ${open}`);
			if (isRead) assert.deepEqual([document.size(0), document.next(0)], [1, open === "[" ? depth + 1 : 2 * depth + 1]);
		}
	}
});

test("json_merge_patch refuses what never ends", async () => {
	const db = await Timeplus.open();
	for (const depth of [1, 100, 10_000, 1_000_000]) {
		const merged = db.query(`SELECT json_merge_patch(repeat('{"c":', ${depth}))`);
		await assert.rejects(merged, (error) => error instanceof TimeplusError && error.codeName === "BAD_ARGUMENTS");
	}
	await db.close();
});

test("limits of the machine have the codes that Proton gives them", () => {
	const endless = (): number => endless() + 1;
	const codeOf = (work: () => unknown): string => {
		try {
			work();
		} catch (error) {
			return toDbError(error).codeName;
		}
		return "no error";
	};
	assert.equal(codeOf(endless), "TOO_DEEP_RECURSION");
	assert.equal(
		codeOf(() => new Uint8Array(2 ** 52)),
		"MEMORY_LIMIT_EXCEEDED",
	);
	assert.equal(
		codeOf(() => new Uint8Array(2 ** 60)),
		"MEMORY_LIMIT_EXCEEDED",
	);
	assert.equal(
		codeOf(() => new Uint8Array(-1)),
		"STD_EXCEPTION",
	);
});
