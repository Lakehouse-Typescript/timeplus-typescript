import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import type { LocalEngine } from "../../src/engine.ts";
import { parseSelect, type SelectQuery } from "../../src/parser/index.ts";
import { backgroundContext } from "../../src/storage/background-context.ts";
import { TableDescriber } from "../../src/storage/describe.ts";
import type { Files } from "../../src/storage/files.ts";
import { writePartCodec } from "../../src/storage/mergetree/codecs.ts";
import { writePartitions } from "../../src/storage/mergetree/insert.ts";
import { mergesHere } from "../../src/storage/mergetree/merge-runner.ts";
import { mergedName } from "../../src/storage/mergetree/merge-task.ts";
import type { DataPart } from "../../src/storage/mergetree/part.ts";
import { newProgress } from "../../src/storage/mergetree/part-log.ts";
import { PartName } from "../../src/storage/mergetree/part-name.ts";
import { PartSchema } from "../../src/storage/mergetree/schema.ts";
import { RecordReader } from "../../src/storage/nativelog/record.ts";
import { RecordJoiner, sequencesOf } from "../../src/storage/stream/records.ts";
import { StreamTable } from "../../src/storage/stream/table.ts";
import { MergeThreads } from "../../src/storage/threads/merge-threads.ts";
import { openOnDisk, recordsOf, run, storeOf } from "./engine.ts";

// A thread writes the same files as the engine does itself, to the last byte.

interface Case {
	readonly what: string;
	/** Behind `CREATE STREAM t`. */
	readonly table: string;
	/** What is inserted, block by block; `$` stands for the number of the block. */
	readonly rows?: string;
	/** Between the inserts and the merge. */
	readonly changes?: readonly string[];
	readonly blocks?: number;
	/** Seconds since 1970 when the merge takes place. */
	readonly time?: number;
	readonly deduplicateBy?: readonly string[];
	readonly settings?: Readonly<Record<string, string>>;
	/** Proton has them in its parts but no syntax for them. */
	readonly projections?: readonly string[];
}

const keyed = "a int64, b string, c nullable(float64), d low_cardinality(string)";
const keyedRows =
	"SELECT number % 300, concat('text ', to_string(number * 7 % 50)), if(number % 5 = 0, null, number / 3), to_string(number % 9) FROM numbers($ * 700, 1500)";
const timed = "a int64, t datetime('UTC'), v int64, s string";
const timedRows =
	"SELECT number % 40, to_datetime('2026-01-01 00:00:00', 'UTC') + number, number, repeat('x', number % 7) FROM numbers($ * 500, 1200)";
/** Half of the rows are before it. */
const middle = 1767225600 + 900;
const wide = "min_bytes_for_wide_part = 0, min_rows_for_wide_part = 0";
const vertical = `${wide}, vertical_merge_algorithm_min_rows_to_activate = 1, vertical_merge_algorithm_min_columns_to_activate = 1`;

const tables: Case[] = [
	{ what: "rows in the order of a key", table: `(${keyed}) ENGINE = MergeTree ORDER BY (a, b)` },
	{ what: "no key", table: `(${keyed}) ENGINE = MergeTree ORDER BY ()` },
	{ what: "a key of expressions", table: `(${keyed}) ENGINE = MergeTree ORDER BY (a % 7, lower(b), length(d)) PRIMARY KEY (a % 7)` },
	{ what: "a key with nulls", table: `(${keyed}) ENGINE = MergeTree ORDER BY (c, a) SETTINGS allow_nullable_key = 1` },
	{
		what: "a partition and a sample",
		table: `(${keyed}) ENGINE = MergeTree PARTITION BY (a % 2, d < '5') ORDER BY int_hash32(a) SAMPLE BY int_hash32(a)`,
	},
	{
		what: "the old syntax",
		table: `(e date, ${keyed}) ENGINE = MergeTree(e, (a, b), 512)`,
		rows: keyedRows.replace("SELECT ", "SELECT to_date('2026-01-05'), "),
	},
	{
		what: "collapsing",
		table: `(${keyed}, g int8) ENGINE = CollapsingMergeTree(g) ORDER BY a`,
		rows: keyedRows.replace(" FROM", ", if(number % 3 = 0, -1, 1) FROM"),
	},
	{ what: "replacing", table: `(${keyed}) ENGINE = ReplacingMergeTree ORDER BY a` },
	{
		what: "replacing by a version",
		table: `(${keyed}, v uint32) ENGINE = ReplacingMergeTree(v) ORDER BY a`,
		rows: keyedRows.replace(" FROM", ", number * 13 % 101 FROM"),
	},
	{
		what: "versioned collapsing",
		table: `(${keyed}, g int8, v uint8) ENGINE = VersionedCollapsingMergeTree(g, v) ORDER BY a`,
		rows: keyedRows.replace(" FROM", ", if(number % 2 = 0, -1, 1), number % 4 FROM"),
	},
	{ what: "only one of equal rows", table: `(${keyed}) ENGINE = MergeTree ORDER BY a`, deduplicateBy: ["a", "d"] },
	{ what: "only one of rows that are equal in all", table: `(${keyed}) ENGINE = MergeTree ORDER BY a`, deduplicateBy: [] },
	{ what: "rows that expire", table: `(${timed}) ENGINE = MergeTree ORDER BY a TTL t + INTERVAL 1 second`, rows: timedRows, time: middle },
	{
		what: "all rows expired",
		table: `(${timed}) ENGINE = MergeTree ORDER BY a TTL t + INTERVAL 1 second`,
		rows: timedRows,
		time: middle + 1e6,
	},
	{
		what: "some rows that expire",
		table: `(${timed}) ENGINE = MergeTree ORDER BY a TTL t DELETE WHERE v % 3 = 0, t + INTERVAL 1 hour`,
		rows: timedRows,
		time: middle,
	},
	{
		what: "values that expire",
		table: `(a int64, t datetime('UTC'), v int64 TTL t + INTERVAL 5 second, s string DEFAULT 'gone' TTL t) ENGINE = MergeTree ORDER BY a SETTINGS ${wide}`,
		rows: timedRows,
		time: middle,
	},
	{
		what: "all values of a column expired",
		table: `(a int64, t datetime('UTC'), v int64 TTL t + INTERVAL 5 second, s string) ENGINE = MergeTree ORDER BY a SETTINGS ${wide}`,
		rows: timedRows,
		time: middle + 1e6,
	},
	{
		what: "groups of rows that expired",
		table: `(${timed}) ENGINE = MergeTree ORDER BY (a, t) TTL t GROUP BY a SET v = sum(v), s = max(s)`,
		rows: timedRows,
		time: middle,
	},
	{
		what: "compressed anew after some time",
		table: `(${timed}) ENGINE = MergeTree ORDER BY a TTL t RECOMPRESS CODEC(ZSTD(3)), t + INTERVAL 1 year RECOMPRESS CODEC(LZ4HC(9)) SETTINGS ${wide}`,
		rows: timedRows,
		time: middle + 1e6,
	},
	{
		what: "rows that move",
		table: `(${timed}) ENGINE = MergeTree ORDER BY a TTL t + INTERVAL 1 day TO VOLUME 'default'`,
		rows: timedRows,
		time: middle,
	},
	{
		what: "projections",
		table: `(${keyed}) ENGINE = MergeTree ORDER BY a`,
		projections: ["SELECT b, a FROM t ORDER BY b", "SELECT d, count(), sum(a), uniq(b), avg(c) FROM t GROUP BY d"],
	},
	{
		what: "projections of wide parts",
		table: `(${keyed}) ENGINE = MergeTree ORDER BY a SETTINGS ${wide}`,
		projections: ["SELECT a, b, c, d FROM t ORDER BY d"],
	},
	{
		what: "indexes",
		table: `(${keyed}, INDEX i1 a + 1 TYPE minmax GRANULARITY 2, INDEX i2 b TYPE set(100) GRANULARITY 1, INDEX i3 b TYPE bloom_filter(0.02) GRANULARITY 1, INDEX i4 lower(b) TYPE ngrambf_v1(3, 256, 2, 0) GRANULARITY 1, INDEX i5 b TYPE tokenbf_v1(256, 2, 0) GRANULARITY 3, INDEX i6 (a, d) TYPE minmax GRANULARITY 1) ENGINE = MergeTree ORDER BY a SETTINGS index_granularity = 128`,
	},
	{
		what: "an index beside a vertical merge",
		table: `(${keyed}, INDEX i c TYPE minmax GRANULARITY 1) ENGINE = MergeTree ORDER BY a SETTINGS ${vertical}, index_granularity = 200`,
	},
	{
		what: "many default values",
		table: `(${keyed}, z int64, y string) ENGINE = MergeTree ORDER BY a SETTINGS ratio_of_defaults_for_sparse_serialization = 0.5, ${wide}`,
		rows: keyedRows.replace(" FROM", ", if(number % 100 = 0, number, 0), if(number % 90 = 0, 'y', '') FROM"),
	},
	{ what: "wide parts", table: `(${keyed}) ENGINE = MergeTree ORDER BY (a, b) SETTINGS ${wide}` },
	{
		what: "one column after the other",
		table: `(${keyed}, e array(string), f tuple(x int8, y string), g map(string, int32)) ENGINE = MergeTree ORDER BY (a, b) SETTINGS ${vertical}`,
		rows: keyedRows.replace(
			" FROM",
			", array_map(x -> to_string(x), range(number % 4)), (number % 100, 'tuple'), map_cast('k', number, 'l', 2) FROM",
		),
	},
	{
		what: "one column after the other, replacing",
		table: `(${keyed}, v uint32) ENGINE = ReplacingMergeTree(v) ORDER BY a SETTINGS ${vertical}`,
		rows: keyedRows.replace(" FROM", ", number * 13 % 101 FROM"),
	},
	{
		what: "one column after the other, collapsing",
		table: `(${keyed}, g int8) ENGINE = CollapsingMergeTree(g) ORDER BY a SETTINGS ${vertical}`,
		rows: keyedRows.replace(" FROM", ", if(number % 3 = 0, -1, 1) FROM"),
	},
	{
		what: "granules by rows",
		table: `(${keyed}) ENGINE = MergeTree ORDER BY a SETTINGS index_granularity = 100, index_granularity_bytes = 0, ${wide}`,
	},
	{
		what: "granules by bytes",
		table: `(${keyed}) ENGINE = MergeTree ORDER BY a SETTINGS index_granularity = 8192, index_granularity_bytes = 2048`,
	},
	{
		what: "marks and keys without compression",
		table: `(${keyed}) ENGINE = MergeTree ORDER BY a SETTINGS compress_marks = 0, compress_primary_key = 0, ${wide}`,
	},
	{
		what: "nested columns",
		table: `(a int64, n nested(x int32, y string)) ENGINE = MergeTree ORDER BY a SETTINGS ${wide}`,
		rows: "SELECT number % 77, range(number % 5), array_map(x -> to_string(x), range(number % 5)) FROM numbers($ * 10, 1000)",
	},
	{
		what: "json",
		table: `(a int64, j json) ENGINE = MergeTree ORDER BY a SETTINGS ${wide}`,
		rows: `SELECT number % 77, concat('{"a": ', to_string(number), ', "b": {"c": "', to_string(number % 5), '"}', if($ = 1, ', "only": [1, 2]', ''), '}') FROM numbers($ * 10, 1000)`,
	},
	{
		what: "json in compact parts",
		table: "(a int64, j json(x int64, max_dynamic_paths = 2)) ENGINE = MergeTree ORDER BY a",
		rows: `SELECT number % 77, concat('{"x": ', to_string(number), ', "p', to_string(number % 6), '": "', to_string(number % 5), '"}') FROM numbers($ * 10, 1000)`,
	},
	{
		what: "dynamic and variant",
		table: `(a int64, d dynamic(max_types = 3), v variant(string, int64, array(int64))) ENGINE = MergeTree ORDER BY a SETTINGS ${wide}`,
		rows: "SELECT number % 77, multi_if(number % 3 = 0, number::dynamic, number % 3 = 1, to_string(number)::dynamic, to_date(number)::dynamic), if(number % 2 = 0, number::int64::variant(string, int64, array(int64)), 'text'::variant(string, int64, array(int64))) FROM numbers($ * 10, 1000)",
	},
	{
		what: "states of aggregate functions",
		table: "(a int64, s aggregate_function(uniq, string), m simple_aggregate_function(max, int64)) ENGINE = MergeTree ORDER BY a",
		rows: "SELECT number % 77 AS k, uniq_state(to_string(number)), max(number) FROM numbers($ * 10, 1000) GROUP BY k",
	},
	{
		what: "all codecs",
		table: `(a int64 CODEC(Delta, LZ4), b uint32 CODEC(DoubleDelta, ZSTD(5)), c float64 CODEC(Gorilla, LZ4HC), d int32 CODEC(T64), e float32 CODEC(Gorilla), f string CODEC(NONE), g string CODEC(ZSTD(1, 20)), h string CODEC(Default), i datetime CODEC(DoubleDelta), j int16 CODEC(Delta(2), Delta, ZSTD)) ENGINE = MergeTree ORDER BY a SETTINGS ${wide}`,
		rows: "SELECT number % 99, number, number / 7, number % 5, number / 3, to_string(number), repeat('ab', number % 9), 'same', number * 60, 4 FROM numbers($ * 10, 1000)",
		settings: { allow_suspicious_codecs: "1" },
	},
	{
		what: "all plain types",
		table:
			"(a uint8, i ipv4 DEFAULT to_ipv4(concat(to_string(a), '.1.2.3')), j ipv6 DEFAULT ipv4_to_ipv6(i), b bool, c uuid, d date32, e datetime64(6, 'Europe/Berlin'), f decimal(30, 5), g enum8('x' = 1, 'y' = 2), h fixed_string(5), k int256, l low_cardinality(nullable(string)) DEFAULT if(a % 3 = 0, null, to_string(a % 5)), m array(array(nullable(string))), n datetime) ENGINE = MergeTree ORDER BY (e, c)",
		rows: "(a, b, c, d, e, f, g, h, k, m, n) SELECT * FROM generate_random('a uint8, b bool, c uuid, d date32, e datetime64(6, \\'Europe/Berlin\\'), f decimal(30, 5), g enum8(\\'x\\' = 1, \\'y\\' = 2), h fixed_string(5), k int256, m array(array(nullable(string))), n datetime', $, 10, 3) LIMIT 700",
	},
	{
		what: "rows that were deleted",
		table: `(${keyed}) ENGINE = MergeTree ORDER BY a`,
		changes: ["DELETE FROM t WHERE a % 3 = 0 SETTINGS mutations_sync = 2"],
	},
	{
		what: "a new column with a default",
		table: `(${keyed}) ENGINE = MergeTree ORDER BY a`,
		changes: ["ALTER STREAM t ADD COLUMN e string DEFAULT concat(b, '!'), ADD COLUMN f int32"],
	},
	{
		what: "changed after it was made",
		table: `(${timed}) ENGINE = MergeTree ORDER BY a`,
		rows: timedRows,
		time: middle,
		changes: [
			"ALTER STREAM t MODIFY TTL t + INTERVAL 1 second",
			"ALTER STREAM t ADD INDEX i s TYPE bloom_filter GRANULARITY 1",
			"ALTER STREAM t MODIFY SETTING merge_max_block_size = 500",
		],
	},
	{
		what: "a part without rows",
		table: `(${timed}) ENGINE = MergeTree ORDER BY a SETTINGS remove_empty_parts = 0`,
		rows: timedRows,
		changes: ["ALTER STREAM t DELETE WHERE v < 1200 SETTINGS mutations_sync = 2"],
	},
	{ what: "a stream", table: `(${keyed})` },
	{ what: "a stream with changes", table: `(${keyed}) PRIMARY KEY a SETTINGS mode = 'changelog_kv', version_column = '_tp_time'` },
	{ what: "a stream with a row for each key", table: `(${keyed}) PRIMARY KEY (a, b) SETTINGS mode = 'versioned_kv'` },
	{
		what: "names that need quotes",
		table: "(`a b` int64, `ü.ü` string, `c'd` int32) ENGINE = MergeTree ORDER BY (`a b`, `c'd` + 1) SETTINGS min_bytes_for_wide_part = 0",
		rows: "SELECT number % 9, to_string(number), number FROM numbers($ * 5, 300)",
	},
	{
		what: "large rows",
		table: `(a int64, b string) ENGINE = MergeTree ORDER BY a SETTINGS merge_max_block_size = 1000`,
		rows: "SELECT number % 1000, repeat(to_string(number), 100) FROM numbers($ * 10000, 12000)",
		blocks: 2,
	},
];

/** Keeps the engine from merging by itself. */
const noMerges = [{ name: "max_bytes_to_merge_at_max_space_in_pool", value: { type: "uint64", value: 1n } }] as const;

function addProjections(engine: LocalEngine, queries: readonly string[]): void {
	const store = storeOf(engine, "t");
	const { metadata, settings } = store.schema;
	const describer = new TableDescriber(metadata.columns, backgroundContext(engine));
	const projections = queries.map((sql, i) => {
		const { select, groupBy, orderBy } = parseSelect(sql).queries[0] as SelectQuery;
		const query = {
			kind: "projection_select",
			select,
			...(groupBy && { groupBy }),
			...(orderBy && { orderBy: orderBy[0]!.expression }),
		} as const;
		return describer.projection({ kind: "projection", name: `p${i}`, query });
	});
	store.schema = new PartSchema({ ...metadata, projections: [...projections, ...(metadata.projections ?? [])] }, settings);
}

/** All files in a folder with what is in them. */
function filesIn(files: Files, folder: string): Map<string, string> {
	const found = new Map<string, string>();
	const look = (path: string, name: string): void => {
		if (!files.isFolder(path)) found.set(name, Buffer.from(files.read(path)).toString("base64"));
		else for (const entry of files.list(path)) look(`${path}/${entry}`, name ? `${name}/${entry}` : entry);
	};
	look(folder, "");
	return found;
}

/** All that the engine knows about a part. */
function contentOf(part: DataPart): unknown {
	const { columns, sparsity, rows, checksums, markType, granularity, partition, ranges, ttl, codec, metadataVersion, uuid, sequences } =
		part.content;
	return {
		name: String(part.name),
		columns: columns.map(({ name, type }) => [name, type.name]),
		sparsity: sparsity.toJson(),
		rows,
		checksums: checksums
			.names()
			.sort()
			.map((file) => [file, checksums.get(file)!.size, String(checksums.get(file)!.hash)]),
		markType,
		granules: Array.from({ length: granularity.marks }, (_, mark) => granularity.rowsIn(mark, mark + 1)),
		partition,
		ranges: [...ranges.write(part.schema.partitionColumns)],
		ttl,
		codec: writePartCodec(codec),
		metadataVersion,
		uuid,
		sequences,
		index: part.primaryIndex.map((column) => Array.from({ length: column.size }, (_, i) => column.get(i))),
		sizes: [...part.columnSizes],
		projections: Array.from(part.content.projections, ([name, projection]) => [name, contentOf(projection)]),
	};
}

interface Written {
	readonly files: ReadonlyMap<string, string>;
	readonly content: unknown;
}

function assertSame(there: Written, here: Written): void {
	assert.ok(here.files.size > 5);
	assert.deepEqual([...there.files.keys()], [...here.files.keys()]);
	assert.deepEqual(
		[...there.files].filter(([file, bytes]) => here.files.get(file) !== bytes).map(([file]) => file),
		[],
	);
	assert.deepEqual(there.content, here.content);
}

describe("parts from a thread", () => {
	const threads = new MergeThreads({ startSize: 0, leastSize: 0, most: 1 });
	after(() => threads.close());

	async function mergeTwice(engine: LocalEngine, { deduplicateBy, time = 1767000000 }: Case): Promise<void> {
		const store = storeOf(engine, "t");
		const { active: parts } = store.parts;
		assert.ok(parts.length > 1, "there is nothing to merge");
		const name = mergedName(parts);
		const [here, there] = await Promise.all(
			[mergesHere, threads].map(async (runner, i) => {
				const progress = newProgress();
				const part = await runner.merge({
					files: store.files,
					parts,
					schema: store.schema,
					rules: store.rules,
					context: backgroundContext(engine),
					name,
					path: `${store.folder}/tmp_${i}_${name}`,
					time,
					removesExpired: true,
					deduplicateBy,
					uuid: "61f0c404-5cb3-11e7-907b-a6006ad3dba0",
					committedSequence: 1,
					progress,
					pause: () => {},
				});
				return { progress, files: filesIn(store.files, part.path), content: contentOf(part) };
			}),
		);
		assertSame(there!, here!);
		assert.ok(there!.progress.thread > 1);
		assert.deepEqual({ ...there!.progress, thread: 1 }, here!.progress);
	}

	/** Writes the rows of the table once more, as if they came from the log. */
	async function writeTwice(engine: LocalEngine, isStream: boolean): Promise<void> {
		const store = storeOf(engine, "t");
		const { schema, folder, rules, dateColumn } = store;
		const context = backgroundContext(engine);
		context.settings.set("max_partitions_per_insert_block", "0");
		const header = store.physicalHeader;
		const records = await recordsOf(engine, header, isStream);
		const keys = [{ time: 5, name: "first" }];
		const batch = { version: 1, start: 5, end: 2 * records.length + 6, keys, indexTime: 1767000000123, records, header };
		const there = await threads.write({ store, context, batch });
		if (store.places.disks.length > 1 || schema.metadata.ttl?.moves?.length) {
			assert.equal(there, undefined);
			return;
		}
		const reader = new RecordReader(() => header);
		const block = new RecordJoiner(schema.metadata.columns, context).join(
			records.map(({ sn, data }) => ({ sn, block: reader.read(data).block })),
			batch,
		);
		const target = { files: store.files, folder, prefix: "tmp_here_", schema, rules, dateColumn };
		const here = writePartitions(block, target, context, sequencesOf(batch));
		assert.ok(here.length > 0);
		assert.equal(there!.length, here.length);
		const written = (part: DataPart): Written => {
			// Blocks get their numbers later.
			part.name = new PartName(part.name.partition, 1, 1, 0, 0, part.name.days);
			return { files: filesIn(store.files, part.path), content: contentOf(part) };
		};
		for (const [i, part] of here.entries()) assertSame(written(there![i]!), written(part));
	}

	for (const one of tables) {
		test(one.what, async (t) => {
			const messages: string[] = [];
			const engine = await openOnDisk(t, {
				log: (_, source, message) => source === "MergeThreads" && messages.push(message),
				streamSettings: noMerges,
				...(one.settings && { settings: one.settings }),
			});
			await run(engine, `CREATE STREAM t ${one.table}`);
			if (one.projections) addProjections(engine, one.projections);
			const table = engine.catalog.find({ database: "default", name: "t" });
			for (let block = 0; block < (one.blocks ?? 3); block++) {
				const isStream = table instanceof StreamTable;
				const names = isStream ? "(a, b, c, d)" : "";
				await run(engine, `INSERT INTO t ${names} ${(one.rows ?? keyedRows).replaceAll("$", String(block))}`);
				if (isStream) await table.flush();
			}
			await run(engine, ...(one.changes ?? []));
			await mergeTwice(engine, one);
			await writeTwice(engine, table instanceof StreamTable);
			assert.deepEqual(messages, []);
			assert.equal(threads.threads, 1);
		});
	}
});
