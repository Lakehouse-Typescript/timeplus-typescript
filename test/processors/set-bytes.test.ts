import assert from "node:assert/strict";
import { test } from "node:test";
import { setBytes } from "../../src/processors/hash-table/choose.ts";
import { parseType } from "../../src/types/index.ts";

/** What Proton says with `max_bytes_in_set = 1` about sets of 100 and of 1000 keys. */
const known: readonly (readonly [readonly string[], number, number])[] = [
	[["uint8"], 256, 256],
	[["uint16"], 65_536, 65_536],
	[["uint32"], 1024, 16_384],
	[["uint64"], 2048, 32_768],
	[["decimal(9, 1)"], 4096, 65_536],
	[["nullable(uint64)"], 4096, 65_536],
	[["string"], 6144, 98_304],
	[["fixed_string(20)"], 8192, 131_072],
	[["fixed_string(40)"], 6144, 98_304],
	[["array(uint64)"], 4096, 65_536],
	[["string", "uint64"], 4096, 65_536],
	[["uint64", "uint64", "uint64"], 8192, 131_072],
];

test("sets count the bytes that Proton takes for them", () => {
	for (const [names, small, large] of known) {
		const all = names.map((name) => parseType(name));
		const bytes = setBytes(
			all.map((type) => type.createColumn()),
			all,
		);
		assert.deepEqual([bytes(100), bytes(1000)], [small, large], names.join(", "));
	}
});
