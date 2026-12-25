import assert from "node:assert/strict";
import { test } from "node:test";
import { stringToBytes } from "../../src/common/bstr.ts";
import type { Files } from "../../src/storage/files.ts";
import { StreamClient } from "./client.ts";

const allFiles = (files: Files, folder: string): string[] =>
	files.list(folder).flatMap((name) => {
		const path = `${folder}/${name}`;
		return files.isFolder(path) ? allFiles(files, path) : [path];
	});

const cut = (files: Files, path: string): void => {
	const bytes = files.read(path);
	files.write(path, bytes.slice(0, bytes.length / 2));
};

test("a part that does not know its records comes from the log again", async () => {
	const client = await StreamClient.start();
	await client.fill("a", "create stream a (id int32)", "insert into a (id) values (1), (2)", "insert into a (id) values (3)");
	await client.restart((files) => {
		const paths = allFiles(files, "store");
		cut(files, paths.find((path) => /_1_1_.*sn\.txt$/.test(path))!);
		// After a crash it is behind.
		files.remove(paths.find((path) => path.endsWith("committed_sn.txt"))!);
	});
	await client.fill("a", "insert into a (id) values (4)");
	assert.equal(await client.run("select array_sort(group_array(id)) from table(a)"), "[1,2,3,4]");
	assert.equal(await client.run("select count() from system.detached_parts where table = 'a'"), "1");
	await client.engine.stop();
});

test("a broken definition keeps neither the other tables nor its own log away", async () => {
	const client = await StreamClient.start();
	await client.fill("a", "create stream a (id int32)", "insert into a (id) values (1)");
	await client.fill("b", "create stream b (id int32)", "insert into b (id) values (2)");
	const { database, uuid } = { ...client.stream("a").id };
	const path = allFiles(client.files, "store").find((name) => name.endsWith("/a.sql"))!;
	const whole = client.files.read(path);
	const versions = `metadata/versions/${uuid}.json`;
	await client.restart((files) => {
		cut(files, path);
		cut(files, versions);
	});
	assert.equal(await client.run("select id from table(b)"), "2");
	assert.match(await client.run("select id from table(a)"), /UNKNOWN_STREAM|doesn't exist/);
	assert.ok(client.files.exists(`nativelog/${database}/${uuid}.0`));
	await client.restart((files) => files.write(path, whole));
	assert.equal(await client.run("alter stream a modify comment 'x'", "select id from table(a)"), "1");
	await client.engine.stop();
});

test("a database whose definition is broken is not taken for one that is missing", async () => {
	const client = await StreamClient.start();
	await client.run("create database d");
	await assert.rejects(
		client.restart((files) => files.write("metadata/d.sql", stringToBytes("ATTACH DATA"))),
		/in file metadata\/d\.sql/,
	);
});
