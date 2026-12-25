import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { ByteReader } from "../../src/common/bytes.ts";
import { Settings } from "../../src/common/settings.ts";
import { formatSettingsFrom } from "../../src/formats/index.ts";
import { getSerialization } from "../../src/serialization/index.ts";
import { parseType } from "../../src/types/index.ts";

setFlagsFromString("--expose-gc");
const collect = runInNewContext("gc") as () => void;

/** Reads a value out of a large block, and gives the block if somebody still has it. */
function readLarge(type: string, text: string): WeakRef<Uint8Array> {
	const block = new Uint8Array(2 << 20).fill(32);
	block.set(new TextEncoder().encode(text));
	const builder = parseType(type).builder();
	getSerialization(parseType(type)).readText("json", new ByteReader(block), builder, formatSettingsFrom(new Settings()));
	return new WeakRef(block);
}

for (const [type, text] of [
	["json", '{"a": 1}'],
	["string", '"a"'],
] as const) {
	test(`a large block does not stay in the memory after a value of the type ${type} was read from it`, async () => {
		const block = readLarge(type, text);
		await setTimeout(5);
		collect();
		assert.equal(block.deref(), undefined);
	});
}
