import assert from "node:assert/strict";
import { test } from "node:test";
import type { Value } from "../../src/columns/index.ts";
import { ChangelogConvertTransform } from "../../src/streaming/changelog-convert.ts";
import { ChunkSource, chunkOf, headerOf, read, SavedStates } from "./chunks.ts";

const header = headerOf({ k: "int32", v: "int32", s: "string", _tp_time: "int64" });
const output = headerOf({ s: "string", k: "int32", _tp_delta: "int8" });
const rows = (...list: readonly (readonly Value[])[]) => chunkOf(header, list);

function convert(source: ChunkSource, options: { version?: string; lateInsertOverrides?: boolean; to?: typeof output } = {}) {
	const { version, lateInsertOverrides = true, to = output } = options;
	return new ChangelogConvertTransform(source, to, { keys: ["k"], version, lateInsertOverrides, hybrid: false });
}

const taken = "{consecutive=true avoidWatermark=true}";

test("rows with known keys take the old ones back", async () => {
	const chunks = [
		rows([1, 0, "a", 0n], [2, 0, "b", 0n]),
		// The last row of a key counts.
		rows([3, 0, "c", 0n], [1, 0, "d", 0n], [3, 0, "e", 0n], [1, 0, "f", 0n]),
		rows([4, 0, "g", 0n], [4, 0, "h", 0n]),
		rows(),
	];
	assert.deepEqual(await read(convert(new ChunkSource(header, chunks))), ["a 1 1, b 2 1", `a 1 -1 ${taken}`, "e 3 1, f 1 1", "h 4 1", ""]);
	const counted = await read(convert(new ChunkSource(header, chunks), { to: headerOf({ _tp_delta: "int8" }) }));
	assert.deepEqual(counted, ["1, 1", `-1 ${taken}`, "1, 1", "1", ""]);
});

test("rows with an older version are left out", async () => {
	const chunks = [
		rows([1, 0, "a", 5n], [2, 0, "b", 5n]),
		rows([1, 0, "late", 4n]),
		rows([1, 0, "same", 5n], [2, 0, "late", 1n]),
		rows([2, 0, "new", 9n], [2, 0, "late", 8n]),
	];
	assert.deepEqual(await read(convert(new ChunkSource(header, chunks), { version: "_tp_time" })), [
		"a 1 1, b 2 1",
		"",
		`a 1 -1 ${taken}`,
		"same 1 1",
		`b 2 -1 ${taken}`,
		"new 2 1",
	]);
	assert.deepEqual(await read(convert(new ChunkSource(header, chunks), { version: "_tp_time", lateInsertOverrides: false })), [
		"a 1 1, b 2 1",
		"",
		"",
		`b 2 -1 ${taken}`,
		"new 2 1",
	]);
});

test("a checkpoint keeps the last rows and their versions", async () => {
	const states = new SavedStates();
	const chunks = [rows([1, 0, "a", 5n], [2, 0, "b", 5n]), rows([2, 0, "c", 6n]), states.chunk(header)];
	const first = await read(convert(new ChunkSource(header, chunks), { version: "_tp_time" }));
	assert.equal(first.at(-1), "{checkpoint}");
	const next = convert(new ChunkSource(header, [rows([1, 0, "d", 6n], [2, 0, "late", 5n], [3, 0, "e", 0n])]), { version: "_tp_time" });
	next.restore(states);
	assert.deepEqual(await read(next), [`a 1 -1 ${taken}`, "d 1 1, e 3 1"]);

	const empty = new SavedStates();
	await read(convert(new ChunkSource(header, [empty.chunk(header)])));
	const fresh = convert(new ChunkSource(header, [rows([1, 0, "a", 0n])]));
	fresh.restore(empty);
	assert.deepEqual(await read(fresh), ["a 1 1"]);
});

test("the sum of the changes is the last row of each key after many chunks of all sizes", async () => {
	let state = 1;
	const random = (limit: number): number => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return Math.floor((state / 2 ** 32) * limit);
	};
	const last = new Map<number, string>();
	const chunks = Array.from({ length: 900 }, (_, round) => {
		const isLong = round % 100 === 99;
		const list = Array.from({ length: isLong ? 9000 : 1 + random(30) }, (_, i): Value[] => {
			return [random(isLong ? 20_000 : 500), 0, `${round}.${i}`, 0n];
		});
		for (const [k, , s] of list) last.set(k as number, s as string);
		return rows(...list);
	});
	const operator = convert(new ChunkSource(header, chunks));
	const live = new Map<string, number>();
	for (let chunk = await operator.next(); chunk; chunk = await operator.next()) {
		for (let row = 0; row < chunk.rows; row++) {
			const [s, k, delta] = chunk.columns.map((column) => column.get(row));
			const key = `${k}=${s}`;
			const count = (live.get(key) ?? 0) + Number(delta);
			if (count === 0) live.delete(key);
			else live.set(key, count);
		}
	}
	assert.deepEqual([...live].sort(), [...last].map(([k, s]) => [`${k}=${s}`, 1]).sort());
});

test("the shards of a stream do not know the rows of each other", async () => {
	const states = new SavedStates();
	const from = (input: number, ...list: readonly (readonly Value[])[]) => chunkOf(header, list, { input });
	const chunks = [from(0, [1, 0, "a", 0n]), from(1, [1, 0, "b", 0n]), from(0, [1, 0, "c", 0n]), states.chunk(header)];
	assert.deepEqual(await read(convert(new ChunkSource(header, chunks, 2))), [
		"a 1 1 {input=0}",
		"b 1 1 {input=1}",
		"a 1 -1 {consecutive=true avoidWatermark=true input=0}",
		"c 1 1 {input=0}",
		"{checkpoint}",
	]);
	const next = convert(new ChunkSource(header, [from(1, [1, 0, "d", 0n])], 2));
	next.restore(states);
	assert.deepEqual(await read(next), ["b 1 -1 {consecutive=true avoidWatermark=true input=1}", "d 1 1 {input=1}"]);
});
