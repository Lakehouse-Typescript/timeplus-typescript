import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DiskFiles } from "../../src/storage/disk-files.ts";
import { type Files, MemoryFiles, type OpenFile } from "../../src/storage/files.ts";
import { StreamLog } from "../../src/storage/nativelog/log.ts";
import { LogStore } from "../../src/storage/nativelog/log-store.ts";

const EARLIEST = -2;
const LATEST = -1;

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const read = (log: StreamLog, sn: number, bytes = 1 << 20): string[] =>
	log
		.reader(sn)
		.read(bytes)
		.map((entry) => `${entry.sn}:${new TextDecoder().decode(entry.data)}`);

async function withDisk(run: (files: Files) => Promise<void>): Promise<void> {
	const folder = mkdtempSync(join(tmpdir(), "log-"));
	try {
		await run(new DiskFiles(folder));
	} finally {
		rmSync(folder, { recursive: true });
	}
}

test("entries are numbered from 1 and can be read from any of them", () => {
	const log = new StreamLog(new MemoryFiles(), "log");
	assert.deepEqual([log.append(text("a")), log.append(text("b")), log.append(text("c"))], [1, 2, 3]);
	assert.deepEqual(read(log, EARLIEST), ["1:a", "2:b", "3:c"]);
	assert.deepEqual(read(log, 3), ["3:c"]);
	assert.deepEqual(read(log, LATEST), []);
	assert.equal(log.committedSn, 3);
});

test("a log goes on after a restart", () =>
	withDisk(async (files) => {
		const log = new StreamLog(files, "log", { cacheEntries: 1 });
		for (let i = 1; i <= 100; i++) log.append(text(`entry ${i}`));
		log.close();
		const again = new StreamLog(files, "log", { cacheEntries: 1 });
		assert.equal(again.append(text("next")), 101);
		await again.safe();
		assert.deepEqual(read(again, 99), ["99:entry 99", "100:entry 100", "101:next"]);
		const third = new StreamLog(files, "log");
		assert.equal(third.nextSn, 102);
	}));

test("with one entry at a time nobody gets it before it survives a crash", () =>
	withDisk(async (files) => {
		const log = new StreamLog(files, "log", { segmentSize: 300, cacheEntries: 1, flushEntries: 1 });
		const reader = log.reader(EARLIEST);
		const seen: number[] = [];
		const waiting = Array.from({ length: 50 }, async (_, i) => {
			await new Promise((resolve) => setTimeout(resolve, i % 5));
			const sn = log.append(text(`entry ${i}`));
			await log.safe();
			assert.ok(log.nextSn > sn);
			for (const entry of reader.read(1000)) seen.push(entry.sn);
		});
		await Promise.all(waiting);
		assert.equal(log.safe(), undefined);
		assert.deepEqual(
			seen,
			seen.map((_, i) => i + 1),
		);
		log.append(text("last"));
		assert.equal(log.nextSn, 51);
		log.close();
		assert.equal(new StreamLog(files, "log").nextSn, 52);
	}));

/** Files that say when they are asked to keep what was written. `sync` does it. */
function slowFiles(sync: () => Promise<void>): Files {
	const files = new MemoryFiles();
	const open = files.open.bind(files);
	files.open = (path, mode) => Object.assign(open(path, mode), { syncLater: sync });
	return files;
}

test("the disk keeps many entries at once, and nobody waits for it", async () => {
	let syncs = 0;
	const files = slowFiles(async () => void syncs++);
	const log = new StreamLog(files, "log", { flushEntries: 10, flushBytes: 1000, flushMs: 5000 });
	const next = async (count: number, size = 1): Promise<number> => {
		for (let i = 0; i < count; i++) log.append(text("x".repeat(size)));
		assert.equal(log.safe(), undefined);
		await new Promise((resolve) => setTimeout(resolve, 0));
		return syncs;
	};
	assert.deepEqual([await next(9), await next(1), await next(1, 1000), await next(5)], [0, 1, 2, 2]);
	log.syncOld(Date.now() + 4000);
	assert.equal(await next(0), 2);
	log.syncOld(Date.now() + 5000);
	assert.equal(await next(0), 3);
	log.syncOld(Date.now() + 9000);
	assert.equal(await next(0), 3);
	assert.equal(log.nextSn, 17);
});

test("nothing is added any more once the disk has failed", async () => {
	let fails = false;
	const files = slowFiles(() => (fails ? Promise.reject(new Error("broken disk")) : Promise.resolve()));
	const log = new StreamLog(files, "log", { flushEntries: 1 });
	log.append(text("a"));
	await log.safe();
	fails = true;
	log.append(text("b"));
	log.append(text("c"));
	await assert.rejects(log.safe()!, /broken disk/);
	assert.throws(() => log.append(text("d")), /broken disk/);
	assert.deepEqual(read(log, EARLIEST), ["1:a"]);
	log.close();
});

test("an entry that was not written completely is removed", () => {
	const files = new MemoryFiles();
	const log = new StreamLog(files, "log");
	log.append(text("first"));
	const { size } = log;
	log.append(text("second"));
	const [segment] = log.segments;
	files.open(segment!.path, "write").truncate(log.size - 2);
	const again = new StreamLog(files, "log");
	assert.deepEqual(read(again, EARLIEST), ["1:first"]);
	assert.equal(again.size, size);
	assert.equal(again.append(text("other")), 2);
});

/** Writes a log whose last file has some places in its index, does something to that file, and opens the log again. */
function damaged(change: (file: OpenFile, ends: readonly number[]) => void): { log: StreamLog; warnings: string[] } {
	const files = new MemoryFiles();
	const options = { segmentSize: 400, indexIntervalBytes: 60, cacheEntries: 1 };
	const first = new StreamLog(files, "log", options);
	const ends: number[] = [];
	for (let sn = 1; sn <= 20; sn++) {
		first.append(text("x".repeat((sn * 7) % 23)), 1000 + sn);
		if (first.segments.at(-1)!.baseSn === sn) ends.length = 0;
		ends.push(first.segments.at(-1)!.size);
	}
	const { path } = first.segments.at(-1)!;
	first.close();
	change(files.open(path, "write"), ends);
	const warnings: string[] = [];
	return { log: new StreamLog(files, "log", options, (message) => warnings.push(message)), warnings };
}

test("a log that is cut anywhere keeps all whole entries", () => {
	const { log: whole } = damaged(() => {});
	const last = whole.segments.at(-1)!;
	assert.ok(whole.segments.length > 1 && last.baseSn < 16);
	for (let size = 0; size <= last.size; size++) {
		let left = 0;
		const { log, warnings } = damaged((file, ends) => {
			file.truncate(size);
			left = ends.filter((end) => end <= size).length;
		});
		assert.equal(log.nextSn, last.baseSn + left);
		const isWhole = log.size === whole.size - last.size + size;
		assert.equal(warnings.length, isWhole ? 0 : 1);
		assert.equal(log.append(text("new")), last.baseSn + left);
		assert.equal(read(log, EARLIEST, 1)[0], "1:xxxxxxx");
		assert.deepEqual(read(log, last.baseSn).at(-1), `${last.baseSn + left}:new`);
	}
});

test("something that is not an entry is removed from the end of a log", () => {
	for (const bytes of [
		...[1, 3, 4, 5, 11, 12, 500].map((count) => new Uint8Array(count)),
		new Uint8Array(40).fill(255),
		text("\x08\0\0\0some text"),
	]) {
		const { log, warnings } = damaged((file) => file.append(bytes));
		assert.equal(warnings.length, 1);
		assert.equal(log.append(text("new")), 21);
		assert.equal(read(log, 21)[0], "21:new");
	}
});

test("an index that was not written completely is cut off", () => {
	for (const bytes of [new Uint8Array(5), new Uint8Array(16), new Uint8Array(40)]) {
		const files = new MemoryFiles();
		const options = { indexIntervalBytes: 1, cacheEntries: 1 };
		const log = new StreamLog(files, "log", options);
		for (let i = 1; i <= 5; i++) log.append(text(`${i}`), 1000 + i);
		log.close();
		for (const name of ["sn-pos.idx", "ts-sn.idx"]) files.open(`log/${name}`, "write").append(bytes);
		const again = new StreamLog(files, "log", options);
		assert.equal(again.append(text("6"), 2000), 6);
		again.close();
		const third = new StreamLog(files, "log", options);
		assert.deepEqual(read(third, 4), ["4:4", "5:5", "6:6"]);
		assert.equal(third.snOfTime(2000), 6);
	}
});

test("files are found by the number of their first entry", () => {
	const files = new MemoryFiles();
	const log = new StreamLog(files, "log", { segmentSize: 100, indexIntervalBytes: 40, cacheEntries: 1 });
	for (let i = 1; i <= 20; i++) log.append(text(`entry number ${i}`));
	assert.ok(log.segments.length > 3);
	assert.equal(log.segments[1]!.path, `log/00000002-0000000000000000000${log.segments[1]!.baseSn}.log`);
	for (let sn = 1; sn <= 20; sn++) assert.equal(read(log, sn, 1)[0], `${sn}:entry number ${sn}`);
	const reader = log.reader(1);
	const all: number[] = [];
	for (let entries = reader.read(1); entries.length > 0; entries = reader.read(1)) all.push(...entries.map(({ sn }) => sn));
	assert.deepEqual(
		all,
		Array.from({ length: 20 }, (_, i) => i + 1),
	);
});

test("old files go away once their entries are in the parts", () => {
	const files = new MemoryFiles();
	const log = new StreamLog(files, "log", { segmentSize: 100, retentionSize: 1, minSizeToKeep: 1, cacheEntries: 1 });
	for (let i = 1; i <= 20; i++) log.append(text(`entry number ${i}`));
	assert.equal(log.removeOldSegments(0), 0);
	assert.ok(log.removeOldSegments(12) > 0);
	assert.ok(log.startSn > 1 && log.startSn < 12);
	assert.throws(() => read(log, 1), /not in the log any more/);
	assert.equal(read(log, EARLIEST)[0], `${log.startSn}:entry number ${log.startSn}`);
	assert.equal(new StreamLog(files, "log").startSn, log.startSn);
});

test("a log in memory keeps the newest entries only", () => {
	const files = new MemoryFiles();
	const log = new StreamLog(files, "log", { inMemory: true, cacheEntries: 2 });
	for (const name of ["a", "b", "c"]) log.append(text(name));
	assert.deepEqual(read(log, 1), ["2:b", "3:c"]);
	assert.deepEqual(files.list(""), []);
});

test("readers wait for the next entry", async () => {
	const log = new StreamLog(new MemoryFiles(), "log");
	const reader = log.reader(LATEST);
	const waiting = reader.wait(10_000);
	log.append(text("now"));
	await waiting;
	assert.deepEqual(
		reader.read(1).map(({ sn }) => sn),
		[1],
	);
	const start = Date.now();
	await reader.wait(20);
	assert.ok(Date.now() - start >= 15);
});

test("logs of streams that are gone are removed", () => {
	const files = new MemoryFiles();
	const background = { schedule: () => () => {}, stop: async () => {} };
	const options = { files, background, log: () => {} };
	const [kept, gone] = ["11111111-0000-4000-8000-000000000000", "22222222-0000-4000-8000-000000000000"];
	const store = new LogStore(options);
	store.open("default", kept, 0, {}, () => 0).append(text("a"));
	store.open("default", gone, 0, {}, () => 0).append(text("b"));
	store.stop();
	files.write("nativelog/.nlog_cleanshutdown", text(""));

	const next = new LogStore(options);
	assert.ok(!files.exists("nativelog/.nlog_cleanshutdown"));
	// The log is found although the stream is in another database now.
	assert.equal(next.open("other", kept, 0, {}, () => 0).nextSn, 2);
	next.start(new Set([kept]));
	assert.deepEqual(files.list("nativelog/default"), [`${kept}.0`]);
	next.remove(kept, 0);
	assert.deepEqual(files.list("nativelog/default"), []);
});
