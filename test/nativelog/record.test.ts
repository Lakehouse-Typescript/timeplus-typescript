import assert from "node:assert/strict";
import { test } from "node:test";
import { Block } from "../../src/common/block.ts";
import { codecByName } from "../../src/common/compression/factory.ts";
import { MemoryFiles } from "../../src/storage/files.ts";
import { StreamLog } from "../../src/storage/nativelog/log.ts";
import { controlHeaders, encodeRecord, operations, RecordReader } from "../../src/storage/nativelog/record.ts";
import { parseType } from "../../src/types/index.ts";

const header = Object.entries({ a: "int32", b: "string", _tp_time: "datetime64(3, 'UTC')", _tp_sn: "int64" }).map(([name, type]) => ({
	name,
	type: parseType(type),
}));

const block = (values: Record<string, unknown[]>): Block => {
	const columns = header.filter(({ name }) => name in values);
	return new Block(
		columns.map(({ name, type }) => ({ name, type, column: type.columnOf(values[name] as never) })),
		Object.values(values)[0]!.length,
	);
};

const rowsOf = (found: Block): unknown[][] =>
	Array.from({ length: found.rows }, (_, row) => found.columns.map(({ column }) => column.get(row)));

/** What Proton 3.0.33 writes for `insert into cs1(a, b) values (1, 'x')`. */
const file = "31000000000000009cf8fabdd56802002480f880100001020300010000000000010002000001000000000178000e5edfaba2010000";

test("reads and writes the bytes of Proton", () => {
	const files = new MemoryFiles();
	files.write("log/00000001-00000000000000000001.log", Uint8Array.from(Buffer.from(file, "hex")));
	const [entry] = new StreamLog(files, "log").reader(-2).read(1000);
	assert.equal(new Date(entry!.appendTime).toISOString(), "2026-12-25T06:24:32.270Z");
	const record = new RecordReader(() => header).read(entry!.data);
	assert.deepEqual(rowsOf(record.block), [[1, "x", 1798179872270n, 0n]]);
	const written = encodeRecord({ ...record, block: new Block(record.block.columns.slice(0, 3), 1), positions: [0, 1, 2] });
	assert.deepEqual(written, entry!.data);
});

test("columns that a record does not have get defaults, and others are left out", () => {
	const data = encodeRecord({
		operation: operations.insert,
		idempotentKey: "key",
		schemaVersion: 3,
		block: block({ b: ["x", "y"], _tp_time: [1n, 2n] }),
		positions: [1, 2],
		codec: codecByName("LZ4"),
	});
	const all = new RecordReader(() => header).read(data);
	assert.deepEqual([all.operation, all.idempotentKey, all.schemaVersion], [operations.insert, "key", 3]);
	assert.deepEqual(rowsOf(all.block), [
		[0, "x", 1n, 0n],
		[0, "y", 2n, 0n],
	]);
	const some = new RecordReader(() => header, [header[1]!, header[0]!]).read(data);
	assert.deepEqual(rowsOf(some.block), [
		["x", 0],
		["y", 0],
	]);
});

test("statements are records too", () => {
	const columns = controlHeaders[operations.truncate];
	const values = [[1], [0n], ["TRUNCATE STREAM a"]];
	const record = {
		operation: operations.truncate,
		idempotentKey: "",
		schemaVersion: 1,
		block: new Block(
			columns.map(({ name, type }, i) => ({ name, type, column: type.columnOf(values[i] as never) })),
			1,
		),
	};
	const read = new RecordReader(() => header).read(encodeRecord(record));
	assert.equal(read.operation, operations.truncate);
	assert.deepEqual(rowsOf(read.block), [[1, 0n, "TRUNCATE STREAM a"]]);
});

test("a record that the log still has gives the same as its bytes", () => {
	const record = {
		operation: operations.insert,
		idempotentKey: "key",
		schemaVersion: 1,
		block: block({ b: ["x", "y"], _tp_time: [1n, 2n] }),
	};
	const log = new StreamLog(new MemoryFiles(), "log");
	log.append(encodeRecord({ ...record, positions: [1, 2] }), 0, record);
	const [entry] = log.reader(1).read(1000);
	assert.equal(entry!.record, record);
	for (const wanted of [undefined, [header[1]!, header[0]!], [header[3]!]]) {
		const reader = new RecordReader(() => header, wanted);
		const [kept, decoded] = [reader.readEntry(entry!), reader.read(entry!.data)];
		assert.deepEqual(
			[kept, decoded].map((found) => [found.block.header.map(({ name, type }) => `${name} ${type.name}`), rowsOf(found.block)]),
			Array(2).fill([(wanted ?? header).map(({ name, type }) => `${name} ${type.name}`), rowsOf(decoded.block)]),
		);
	}
	const other = new RecordReader(() => header, [{ name: "a", type: parseType("string") }]);
	assert.throws(() => other.readEntry(entry!), { codeName: "INCOMPATIBLE_SCHEMA" });
});
