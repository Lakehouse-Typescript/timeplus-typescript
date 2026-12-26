import assert from "node:assert/strict";
import { test } from "node:test";
import { bytesToString, stringToBytes } from "../../src/common/bstr.ts";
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

for (const damage of ["missing log", "committed range", "damaged rows", "wrong row count"]) {
	test(`a truncated sequence file cannot hide a part with ${damage}`, async (t) => {
		const client = await StreamClient.start();
		t.after(() => client.engine.stop());
		await client.fill("a", "create stream a (id int32)", "insert into a (id) values (1), (2)", "insert into a (id) values (3)");
		let sequence = "";
		await client.restart((files) => {
			const paths = allFiles(files, "store");
			sequence = paths.find((path) => /_1_1_.*sn\.txt$/.test(path))!;
			cut(files, sequence);
			if (damage !== "committed range") files.remove(paths.find((path) => path.endsWith("committed_sn.txt"))!);
			if (damage === "missing log") files.remove("nativelog");
			if (damage === "wrong row count") files.write(sequence, stringToBytes("1\nseqs:2,2"));
			if (damage === "damaged rows") cut(files, paths.find((path) => path.endsWith("data.bin"))!);
		});
		assert.match(await client.run("select count() from table(a)"), /Cannot recover part/);
		assert.ok(client.files.exists(sequence));
	});
}

test("only what the parts do not have comes from the log again after a crash", async () => {
	const client = await StreamClient.start();
	const inserts = [1, 2, 3, 4].map((id) => `(id) values (${id}), (${id + 11})`);
	for (const name of ["broken", "gone", "mixed"]) {
		const create = `create stream ${name} (id int32) partition by id % 2`;
		await client.fill(name, create, ...inserts.map((rows) => `insert into ${name} ${rows}`));
	}
	const folders = Object.fromEntries(["broken", "gone", "mixed"].map((name) => [name, `store/${client.stream(name).id.uuid}/0`]));
	await client.restart((files) => {
		const sequences = (name: string, change: (text: string) => string | undefined): void => {
			for (const path of allFiles(files, folders[name]!).filter((path) => path.endsWith("sn.txt") && !path.includes("committed"))) {
				const text = bytesToString(files.read(path));
				const changed = change(text);
				if (changed === undefined) files.remove(path.slice(0, path.lastIndexOf("/")));
				else files.write(path, stringToBytes(changed));
			}
			files.remove(`${folders[name]}/committed_sn.txt`);
		};
		// The first number is behind the second one, so that nothing says which record it is.
		sequences("broken", (text) => text.replace("seqs:1,1,0,2", "seqs:9,1,0,2"));
		sequences("gone", (text) => (text.includes("seqs:1,1,1,2") ? undefined : text));
		sequences("mixed", (text) => text.replace("seqs:2,2,0,2", "seqs:2,2,0,3"));
	});
	const ids = (name: string): Promise<string> => client.run(`select array_sort(group_array(id)) from table(${name})`);
	assert.equal(await ids("broken"), "[1,1,2,3,4,12,13,14,15]");
	assert.equal(await ids("gone"), "[1,2,3,4,12,13,14,15]");
	assert.equal(await ids("mixed"), "[1,2,2,3,4,12,13,13,14,15]");
	await client.engine.stop();
});

test("an UPDATE changes each row once, even if the server ends before it is noted as done", async () => {
	const client = await StreamClient.start();
	await client.fill("a", "create stream a (id int32, n int32)", "insert into a (id, n) values (1, 0), (2, 0)");
	const update = "alter stream a update n = n + 1 where id = 1 settings mutations_sync = 2";
	await client.run(update, update);
	await client.restart((files) => files.write(`store/${client.stream("a").id.uuid}/0/committed_sn.txt`, stringToBytes("1\n2")));
	await client.fill("a", "insert into a (id, n) values (1, 0)");
	assert.equal(await client.run("select id, n from table(a) order by id, n"), "1\t0\n1\t2\n2\t0");
	await client.engine.stop();
});

test("rows of parts that an ALTER has changed do not come from the log again after a crash", async () => {
	const client = await StreamClient.start();
	await client.fill(
		"a",
		"create stream a (id int32, n int32)",
		"insert into a (id, n) values (1, 0)",
		"insert into a (id, n) values (2, 0)",
	);
	await client.run("alter stream a update n = 5 where id = 1 settings mutations_sync = 2", "alter stream a rename column n to m");
	await client.restart((files) => files.remove(`store/${client.stream("a").id.uuid}/0/committed_sn.txt`));
	await client.fill("a", "insert into a (id, m) values (3, 0)");
	assert.equal(await client.run("select id, m from table(a) order by id"), "1\t5\n2\t0\n3\t0");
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

test("nothing is left of a table if the server ends while it is made", async () => {
	const client = await StreamClient.start();
	await client.run("create stream a (id int32)", "insert into a (id) values (1)");
	const { uuid } = client.stream("a").id;
	const definition = "default.b.1a2b3c4d-0000-4000-8000-000000000001.sql";
	const folders = ["tasks", "user_functions", "named_collections", "metadata"];
	await client.restart((files) => {
		files.write(`metadata_dropped/${definition}`, stringToBytes("ATTACH STREAM _ (`id` int32) ENGINE = Stream(1, rand())"));
		files.makeFolder(`store/${definition.slice(10, -4)}/0`);
		// The other one was there already.
		files.write(`metadata_dropped/default.a.${uuid}.sql`, stringToBytes("ATTACH"));
		files.write(`metadata/versions/${uuid}.json.tmp`, stringToBytes("{"));
		for (const folder of folders) files.write(`${folder}/x.tmp`, stringToBytes("{"));
	});
	for (const folder of folders) assert.ok(!client.files.exists(`${folder}/x.tmp`), folder);
	assert.equal(await client.run("select id from table(a)"), "1");
	assert.deepEqual(client.files.list("metadata_dropped"), []);
	assert.ok(!client.files.exists(`store/${definition.slice(10, -4)}`));
	assert.ok(client.files.list("metadata/versions").every((file) => file.endsWith(".json")));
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

test("a default that nobody can compute does not keep a table away after a restart", async () => {
	const client = await StreamClient.start();
	const table = "create stream a (id int32, n array(tuple(x int8, y string)) default [(1, 'q')]) engine = MergeTree order by id";
	assert.equal(await client.run(table, "insert into a values (1, [2], ['b'])"), "");
	await client.restart();
	assert.equal(await client.run("select * from a"), "1\t[2]\t['b']");
	await client.engine.stop();
});
