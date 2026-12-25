/** Rows of hybrid joins that leave the memory, and are forgotten after a while. Answers with expiry are those of Proton 3.0.33. */
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { Value } from "../../src/columns/index.ts";
import { ByteReader, ByteWriter } from "../../src/common/bytes.ts";
import { Chunk } from "../../src/processors/chunk.ts";
import type { JoinDescription } from "../../src/processors/descriptions.ts";
import type { ColdSettings } from "../../src/streaming/cold/cold-store.ts";
import { type HashJoinOptions, StreamingHashJoin } from "../../src/streaming/join/hash-join.ts";
import { chunkOf, headerOf, textOf } from "../streaming/chunks.ts";

const columns = { k: "nullable(string)", n: "low_cardinality(string)", at: "datetime64(3, 'UTC')", v: "int64", m: "map(string, int32)" };
const left = headerOf({ ...columns, _tp_delta: "int8" });
const right = headerOf(Object.fromEntries(Object.entries({ ...columns, _tp_delta: "int8" }).map(([name, type]) => [`b.${name}`, type])));
const output = headerOf({ k: columns.k, v: "int64", "b.v": "int64", "b.m": columns.m });
const memory = { hybrid: true, changelog: false, versions: 2, maxBytes: 1 << 30 };
const append = { storage: "append", changelog: false };
const changelog = { storage: "changelog", changelog: true };
const latest = { storage: "changelog_kv", changelog: true };
const all: ColdSettings = { mostHot: Number.POSITIVE_INFINITY, lifetime: 0, options: "" };

type Shape = Pick<JoinDescription, "kind" | "strictness"> &
	Pick<HashJoinOptions, "left" | "right" | "range"> & { readonly ordered?: boolean };

const range = {
	type: "interval",
	lower: -6,
	upper: 9,
	lowerInequality: "greater_or_equals",
	upperInequality: "less",
	maxBuckets: 0,
} as const;
const shapes: Readonly<Record<string, Shape>> = {
	"all rows": { kind: "left", strictness: "all", left: append, right: append },
	"changing rows": { kind: "full", strictness: "all", left: changelog, right: changelog },
	"rows with a primary key": { kind: "inner", strictness: "all", left: latest, right: latest },
	"latest rows": { kind: "full", strictness: "latest", left: append, right: append },
	"nearest rows": { kind: "left", strictness: "asof", left: append, right: append, ordered: true },
	"rows in a range": { kind: "inner", strictness: "all", left: append, right: append, ordered: true, range },
};

function makeJoin({ kind, strictness, ordered, ...options }: Shape, cold: ColdSettings): StreamingHashJoin {
	const keys = ordered ? ["k", "n", "at"] : ["k", "n"];
	return new StreamingHashJoin(
		left,
		right,
		output,
		{
			kind,
			strictness,
			clauses: [{ leftKeys: keys, rightKeys: keys.map((name) => `b.${name}`), leftCondition: "", rightCondition: "" }],
			addedColumns: output.slice(2),
			rightKeysFromLeft: [],
			useNulls: false,
			anyTakesLast: false,
			asofInequality: "greater_or_equals",
			limits: { maxRows: 0, maxBytes: 0, overflow: "throw" },
			maxBlockSize: 0,
			unmatchedBlockSize: 65409,
		},
		{ ...memory, ...options, cold },
	);
}

const start = Date.UTC(2020, 0, 1);

/** `[key, value, delta, second]` */
type Row = readonly [string | null, number, number?, number?];

function take(join: StreamingHashJoin, isLeft: boolean, rows: readonly Row[]): string {
	const values = rows.map(([key, value, delta = 1, second = 0]): Value[] => [
		key,
		`n${key?.length}`,
		BigInt(start + second * 1000),
		BigInt(value),
		[[`m${value}`, value]],
		delta,
	]);
	const chunk = chunkOf(isLeft ? left : right, values);
	if (!join.isBidirectional && !isLeft) {
		join.insertRight(chunk.columns, chunk.rows);
		return "";
	}
	const { retracted, joined } = join.isBidirectional
		? join.take(isLeft, chunk.columns, chunk.rows)
		: join.joinLeft(chunk.columns, chunk.rows);
	const parts = [...(retracted ? [retracted] : []), ...joined];
	return parts.map((part) => textOf(output, new Chunk(part.columns, part.rows))).join("; ");
}

function save(join: StreamingHashJoin): Uint8Array {
	const saved = new ByteWriter();
	join.save(saved);
	join.close();
	return saved.copy();
}

/** Always the same numbers below `limit`. */
function numbers(seed: number): (limit: number) => number {
	let state = seed;
	return (limit) => {
		state = (Math.imul(state, 1103515245) + 12345) >>> 0;
		return Math.floor((state / 2 ** 32) * limit);
	};
}

test("rows are found wherever they are", () => {
	for (const [name, shape] of Object.entries(shapes)) {
		const random = numbers(7);
		let joins = [all, { ...all, mostHot: 3 }].map((cold) => makeJoin(shape, cold));
		const present: Row[][] = [[], []];
		let matches = 0;
		for (let step = 0; step < 150; step++) {
			if (step % 40 === 39) {
				// Each goes on with what the other has saved.
				const [first, second] = joins.map(save);
				joins = [makeJoin(shape, all), makeJoin(shape, { ...all, mostHot: 3 })];
				for (const [i, bytes] of [second!, first!].entries()) joins[i]!.load(new ByteReader(bytes), 2);
			}
			const side = random(2);
			const known = present[side]!;
			const takesBack = (side === 0 ? shape.left : shape.right).changelog && random(3) === 0 && known.length > 4;
			const rows = Array.from({ length: 1 + random(4) }, (): Row => {
				if (takesBack) {
					const [key, value, , second] = known.splice(random(known.length), 1)[0]!;
					return [key, value, -1, second];
				}
				const key = random(12);
				return [key === 0 ? null : "x".repeat(key % 3) + key, random(100), 1, step + random(5)];
			});
			if (!takesBack) known.push(...rows);
			const [expected, actual] = joins.map((join) => take(join, side === 0, rows));
			assert.equal(actual, expected, `${name}, step ${step}`);
			matches += expected!.split(", ").length;
		}
		assert.ok(matches > 100, name);
		for (const join of joins) join.close();
	}
});

/** Four rows, then every two seconds many others on one side, and a look at one of the four. */
function lookEveryTwoSeconds(context: TestContext, shape: Shape, fillsLeft: boolean): string[] {
	let now = start + 400;
	const clock = context.mock.method(Date, "now", () => now);
	const options = "write_buffer_size=65536;level0_file_num_compaction_trigger=1";
	const join = makeJoin(shape, { mostHot: 2, lifetime: 2, options });
	const keys = ["a", "b", "c", "d"];
	take(
		join,
		false,
		keys.map((key) => [key, 1]),
	);
	const seen = Array.from({ length: 6 }, (_, round) => {
		now += 1010;
		take(
			join,
			fillsLeft,
			Array.from({ length: 5000 }, (_, i) => [`f_${round}_${i}`, 1]),
		);
		now += 700;
		const found = take(join, true, [[keys[round % 4]!, round]]);
		now += 300;
		return found;
	});
	join.close();
	clock.mock.restore();
	return seen.map((text) => text.split(" ").slice(0, 3).join(" "));
}

test("rows are forgotten when RocksDB would put its files together", (context) => {
	const shape = shapes["all rows"]!;
	assert.deepEqual(lookEveryTwoSeconds(context, shape, false), ["a 0 1", "b 1 1", "c 2 0", "d 3 0", "a 4 0", "b 5 0"]);
	// The files of the right side have no keys in common then.
	assert.deepEqual(lookEveryTwoSeconds(context, shape, true), ["a 0 1", "b 1 1", "c 2 1", "d 3 1", "a 4 1", "b 5 1"]);
});

test("a row cannot be taken back when it is forgotten already", (context) => {
	let now = start;
	context.mock.method(Date, "now", () => now);
	const join = makeJoin(shapes["changing rows"]!, { mostHot: 1, lifetime: 2, options: "level0_file_num_compaction_trigger=2" });
	take(join, false, [
		["a", 1],
		["b", 1],
	]);
	join.save(new ByteWriter());
	now += 1000;
	// To look for a row does not make it younger.
	assert.equal(take(join, true, [["a", 5]]), "a 5 1 {'m1':1}");
	take(join, false, [
		["a", 2],
		["c", 1],
	]);
	now += 1000;
	join.save(new ByteWriter());
	take(join, false, [["a", 1, -1]]);
	assert.throws(() => take(join, false, [["b", 1, -1]]), {
		codeName: "INTERNAL_ERROR",
		message: "Existing key is not found in joined hash table",
	});
	join.close();
});
