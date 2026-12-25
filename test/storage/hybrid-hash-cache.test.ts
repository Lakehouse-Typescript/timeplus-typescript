import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { ColumnString } from "../../src/columns/string.ts";
import { readValues } from "../../src/dictionaries/row-bytes.ts";
import { RowFile } from "../../src/dictionaries/row-file.ts";
import { MemoryFiles } from "../../src/storage/files.ts";
import { defaultUserFiles } from "../../src/storage/user-files.ts";
import { TestClient } from "../system/support.ts";

/** Values as real Proton gives them for the same statements. */
test("dictionaries of the layout HYBRID_HASH_CACHE keep rows in a file", async () => {
	const files = new MemoryFiles();
	const client = new TestClient({ files });
	await client.engine.start();
	const kept = (): string[] => files.list("user_files/hot").filter((name) => name.startsWith("rows-"));
	const run = async (sql: string): Promise<string> => await client.run(sql);
	await run("CREATE STREAM t (id uint64, a string, b nullable(int32), v uint32) ENGINE = MergeTree ORDER BY id");
	await run(
		"INSERT INTO t SELECT number, repeat(to_string(number), number % 5), if(number % 3 = 0, null, to_int32(number)), number * 2 FROM numbers(5000)",
	);
	const create = (name: string, more = ""): Promise<string> =>
		run(
			`CREATE DICTIONARY ${name} (id uint64, a string DEFAULT 'none', b nullable(int32), v uint32 DEFAULT 77) PRIMARY KEY id
			SOURCE(TIMEPLUS(STREAM 't' USER 'default')) LAYOUT(HYBRID_HASH_CACHE(PATH '/user_files/hot' MAX_HOT_KEY_COUNT 1000 TTL 3000${more}))`,
		);
	const sum = (name: string, attributes: string, keys: number): Promise<string> =>
		run(
			`SELECT sum(city_hash64(to_string(dict_get('${name}', ${attributes}, number)))) FROM numbers(${keys}) SETTINGS max_block_size = 500`,
		);

	assert.equal(await create("d"), "");
	assert.equal(await sum("d", "'v'", 500), await run("SELECT sum(city_hash64(to_string(number * 2))) FROM numbers(500)"));
	assert.equal(kept().length, 0);
	assert.equal(await sum("d", "'v'", 5000), "5413673613661946788");
	assert.equal(kept().length, 1);
	assert.equal(await sum("d", "'a'", 5000), "15442105736557080400");
	assert.equal(await sum("d", "'b'", 5000), "10814635683330713769");
	assert.equal(await sum("d", "('a', 'v')", 5000), "4459149481343649799");
	const some = "SELECT dict_get('d', ('a', 'b', 'v'), array_join([4999, 3, 5500, 12, 12, 0]))";
	const rows = "('4999499949994999',4999,9998)\n('333',NULL,6)\n('none',NULL,77)\n('1212',NULL,24)\n('1212',NULL,24)\n('',NULL,0)";
	assert.equal(await run(some), rows);
	// What is kept stays as it was, also for keys that were not there.
	await run("INSERT INTO t VALUES (12, 'new', 1, 5), (5500, 'late', 2, 6)");
	assert.equal(await run(some), rows);

	// A join that has begun goes on after the dictionary is gone.
	const slow = run(
		`SELECT count(), sum(d.v) FROM (SELECT number FROM numbers(100, 4900) WHERE sleep(0.01) = 0) AS n JOIN d ON n.number = d.id
		SETTINGS max_block_size = 500, max_threads = 1, join_algorithm = 'direct'`,
	);
	await setTimeout(35);
	assert.equal(await run("DROP DICTIONARY d"), "");
	assert.equal(kept().length, 0);
	assert.equal(await slow, "4900\t24985100");
	assert.equal(kept().length, 0);

	await create("stays", " CLEANUP_ON_DISK_DATA 0");
	await sum("stays", "'v'", 2000);
	await run("DROP DICTIONARY stays");
	assert.equal(kept().length, 1);
	await client.engine.stop();
});

test("a file of rows forgets what nobody needs", () => {
	const files = new MemoryFiles();
	const file = new RowFile(defaultUserFiles(files), "elsewhere");
	const column = ColumnString.of(["a", "bb", "", "dddd"]);
	const starts = file.append([column], 4);
	assert.equal(file.size, starts[4]);
	const lengths = Uint32Array.from([0, 1, 2, 3], (row) => starts[row + 1]! - starts[row]!);
	const left = file.keepOnly(Float64Array.of(starts[3]!, starts[1]!), Uint32Array.of(lengths[3]!, lengths[1]!));
	assert.equal(file.size, lengths[1]! + lengths[3]!);
	assert.equal(files.list("user_files/elsewhere").length, 1);
	const { bytes, places } = file.read(left.subarray(0, 2), Uint32Array.of(lengths[3]!, lengths[1]!));
	const read = readValues(column, bytes, places);
	assert.deepEqual([read.get(0), read.get(1)], ["dddd", "bb"]);
	file.close(true);
	assert.deepEqual(files.list("user_files/elsewhere"), []);
});
