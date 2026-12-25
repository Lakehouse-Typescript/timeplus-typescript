import assert from "node:assert/strict";
import { test } from "node:test";
import { Block } from "../../src/common/block.ts";
import { DbError } from "../../src/common/errors.ts";
import { columnsOf } from "../../src/interpreter/table-reading.ts";
import { Chunk } from "../../src/processors/chunk.ts";
import type { PlanStep } from "../../src/processors/plan.ts";
import { ColumnsDescription } from "../../src/storage/columns.ts";
import { ExternalTable, registerExternalTableType } from "../../src/storage/external/table.ts";
import { MemoryFiles } from "../../src/storage/files.ts";
import { readFromStorage } from "../../src/storage/rows-table.ts";
import type { ReadRequest, Sink } from "../../src/storage/table.ts";
import { types } from "../../src/types/index.ts";
import { TestClient } from "../system/support.ts";

/** Another system, which has one table with the column `n` and may be away. */
const other = { blocks: [] as Block[], isAway: false, asked: 0 };

class Shelf extends ExternalTable {
	protected override async fetchColumns(): Promise<ColumnsDescription | undefined> {
		if (this.settings.bool("secure")) return undefined;
		other.asked++;
		if (other.isAway) throw new DbError("NETWORK_ERROR", "nobody there");
		return ColumnsDescription.of([{ name: "n", type: types.int32 }]);
	}

	override read(request: ReadRequest): PlanStep {
		const header = columnsOf(this, request.columns);
		const chunks = other.blocks.map(
			(block) =>
				new Chunk(
					header.map(({ name }) => block.find(name)!.column),
					block.rows,
				),
		);
		return readFromStorage(this.engine, header, chunks);
	}

	override write(): Sink {
		const header = columnsOf(this, ["n"]);
		const write = ({ columns, rows }: Chunk): void => {
			other.blocks.push(new Block([{ ...header[0]!, column: columns[0]!.full() }], rows));
		};
		return { header, write, finish: () => {}, abort: () => {} };
	}
}

registerExternalTableType("shelf", {
	create(given) {
		if (given.settings.string("address") === "") throw new DbError("BAD_ARGUMENTS", "address is missing");
		return new Shelf(given);
	},
});

const shelf = "SETTINGS type = 'shelf', address = 'a'";

test("a table that finds its columns", async () => {
	Object.assign(other, { blocks: [], isAway: false, asked: 0 });
	const files = new MemoryFiles();
	const client = new TestClient({ files });
	await client.engine.start();
	assert.equal(await client.run(`CREATE EXTERNAL TABLE t ${shelf}, s3_max_redirects = 3 COMMENT 'so'`), "");
	assert.equal(await client.run("DESCRIBE t"), "n\tint32");
	await client.run("INSERT INTO t VALUES (1), (2)");
	assert.equal(await client.run("SELECT sum(n), count() FROM t"), "3\t2");
	const definition = `CREATE EXTERNAL TABLE default.t\\nSETTINGS type = \\'shelf\\', address = \\'a\\', s3_max_redirects = 3\\nCOMMENT \\'so\\'`;
	assert.equal(await client.run("SHOW CREATE t"), definition);
	assert.equal(await client.run("SELECT engine, comment FROM system.tables WHERE name = 't'"), "ExternalTable\tso");
	await client.engine.stop();

	// The other system is away while the engine starts: the table is there, and finds its columns later.
	other.isAway = true;
	const again = new TestClient({ files });
	await again.engine.start();
	assert.equal(await again.run("SHOW CREATE t"), definition);
	assert.equal(await again.run("DESCRIBE t"), "");
	await again.run("CREATE STREAM s (n int32)");
	const view = await again.run("CREATE MATERIALIZED VIEW v INTO t AS SELECT n FROM s");
	assert.match(view, /The dependencies 'default.t' are not ready yet/);
	await again.engine.stop();
});

test("what a statement may say", async () => {
	Object.assign(other, { blocks: [], isAway: true, asked: 0 });
	const client = new TestClient();
	const fails = async (sql: string, expected: string): Promise<void> => {
		assert.equal(await client.run(sql), `Code: ${expected}`, sql);
	};
	await fails("CREATE EXTERNAL TABLE t SETTINGS type = 'no'", "50. DB::Exception: Unknown external table type no. (UNKNOWN_TYPE)");
	await fails(`CREATE EXTERNAL TABLE t ${shelf}, no = 1`, "471. DB::Exception: Unknow settings 'no'. (INVALID_SETTING_VALUE)");
	await fails("CREATE EXTERNAL TABLE t SETTINGS type = 'shelf'", "36. DB::Exception: address is missing. (BAD_ARGUMENTS)");
	const away = "210. DB::Exception: Failed to create stream 'default.t', error=nobody there. (NETWORK_ERROR)";
	await fails(`CREATE EXTERNAL TABLE t ${shelf}`, away);
	await fails("SELECT * FROM t", "60. DB::Exception: Stream default.t doesn't exist. (UNKNOWN_STREAM)");

	// `secure` stands for a type that takes the columns of the statement.
	assert.equal(await client.run(`CREATE EXTERNAL TABLE t (a int32, b string) PARTITION BY a ${shelf}, secure = 1`), "");
	assert.equal(await client.run("SELECT partition_key FROM system.tables WHERE name = 't'"), "a");
	const no = "is not supported by storage ExternalTable. (NOT_IMPLEMENTED)";
	await fails("ALTER STREAM t ADD COLUMN c int32", `48. DB::Exception: Alter of type 'ADD_COLUMN' ${no}`);
	const settings = "Cannot alter settings, because the engine doesn't support settings changes. (BAD_ARGUMENTS)";
	await fails("ALTER STREAM t MODIFY SETTING address = 'b'", `36. DB::Exception: ${settings}`);
	const comment = "Alter command='COMMENT_COLUMN' is not supported for storage engine='ExternalTable' yet. (NOT_IMPLEMENTED)";
	await fails("ALTER STREAM t COMMENT COLUMN a 'n'", `48. DB::Exception: ${comment}`);
	await fails("OPTIMIZE STREAM t", `48. DB::Exception: Method optimize ${no}`);
	await fails("DETACH STREAM t", "48. DB::Exception: Cannot DETACH external table. (NOT_IMPLEMENTED)");
	await fails("TRUNCATE STREAM t", "62. DB::Exception: Cannot TRUNCATE external table. (SYNTAX_ERROR)");
	assert.equal(await client.run("DROP EXTERNAL TABLE t"), "");

	await client.run("CREATE NAMED COLLECTION c AS type = 'shelf', address = 'x', secure = '1'");
	assert.equal(await client.run("CREATE EXTERNAL TABLE t (a int32) SETTINGS named_collection = 'c'"), "");
	await client.run("CREATE NAMED COLLECTION d AS type = 'shelf', no = 'x'");
	await fails("CREATE EXTERNAL TABLE u SETTINGS named_collection = 'd'", "115. DB::Exception: Unknown setting no. (UNKNOWN_SETTING)");
});
