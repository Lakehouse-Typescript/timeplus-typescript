import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { DefinitionFiles } from "../../src/dictionaries/definition-files.ts";
import type { EngineOptions } from "../../src/engine.ts";
import { matchingFiles } from "../../src/server/config/dictionaries.ts";
import type { ConfigNode } from "../../src/server/config/node.ts";
import { parseXml } from "../../src/server/config/xml.ts";
import type { ScriptProcess, Scripts } from "../../src/storage/scripts.ts";
import { TestClient } from "./support.ts";

class FakeFiles implements DefinitionFiles {
	readonly #texts = new Map<string, { readonly text: string; readonly time: number }>();
	#time = 0;

	paths(): readonly string[] {
		return [...this.#texts.keys()];
	}

	modified(path: string): number | undefined {
		return this.#texts.get(path)?.time;
	}

	read(path: string): ConfigNode {
		return parseXml(this.#texts.get(path)!.text, path);
	}

	set(path: string, ...dictionaries: readonly string[]): void {
		this.#texts.set(path, { text: `<dictionaries>${dictionaries.join("")}</dictionaries>`, time: ++this.#time });
	}

	delete(path: string): void {
		this.#texts.delete(path);
	}
}

/** Programs that read all of their input. Those whose name begins with "pool" get the number of lines first, and stay. */
class FakeScripts implements Scripts {
	readonly folder = "/user_scripts";
	readonly started: string[] = [];
	readonly #answer: (command: string, lines: readonly string[]) => string;

	constructor(answer: (command: string, lines: readonly string[]) => string) {
		this.#answer = answer;
	}

	exists(path: string): boolean {
		return path === "known.sh";
	}

	start(path: string, args: readonly string[]): ScriptProcess {
		return this.shell([path, ...args].join("|"));
	}

	shell(command: string): ScriptProcess {
		this.started.push(command);
		const stays = command.startsWith("pool");
		let input = "";
		let output = Promise.withResolvers<Uint8Array | undefined>();
		const answer = (lines: readonly string[]): void => output.resolve(new TextEncoder().encode(this.#answer(command, lines)));
		if (!command.startsWith("keys") && !stays) answer([]);
		return {
			inputs: [
				{
					write: async (bytes) => {
						input += new TextDecoder().decode(bytes);
						const lines = input.split("\n").slice(0, -1);
						if (!stays || lines.length <= Number(lines[0])) return;
						input = "";
						answer(lines.slice(1));
					},
					close: () => answer(input.split("\n").slice(0, -1)),
				},
			],
			read: async () => {
				const bytes = await output.promise;
				output = Promise.withResolvers();
				if (!stays) output.resolve(undefined);
				return bytes;
			},
			stop: () => output.resolve(undefined),
		};
	}
}

const define = (name: string, source: string, layout = "<hashed/>", more = ""): string =>
	`<dictionary><name>${name}</name>${more}<source>${source}</source><layout>${layout}</layout><lifetime>0</lifetime>
	<structure><id><name>id</name></id><attribute><name>v</name><type>string</type><null_value>-</null_value></attribute></structure></dictionary>`;

const program = (command: string, more = "", kind = "executable"): string =>
	`<${kind}><command>${command}</command><format>TSV</format>${more}</${kind}>`;

async function start(options: EngineOptions): Promise<TestClient> {
	const client = new TestClient(options);
	await client.engine.start();
	return client;
}

test("dictionaries from files", async () => {
	const files = new FakeFiles();
	const scripts = new FakeScripts((command) => `1\t${command}\n`);
	files.set(
		"a.xml",
		define("one", program("first"), "<flat/>", "<comment>text</comment>"),
		define("two", program("known.sh a b", "<execute_direct>1</execute_direct>")),
	);
	files.set(
		"b.xml",
		define("one", program("hidden")),
		define("bad", program("x"), "<nope/>"),
		"<other/>",
		define("one", "<null/>", "<flat/>", "<database>d</database>"),
	);
	const client = await start({ scripts, dictionaries: { files } });
	const lines = "SELECT database, name, status, comment, origin FROM system.dictionaries ORDER BY origin, database, name";
	assert.equal(
		await client.run(lines),
		["\tone\tNOT_LOADED\ttext\ta.xml", "\ttwo\tNOT_LOADED\t\ta.xml", "\tbad\tNOT_LOADED\t\tb.xml", "d\tone\tNOT_LOADED\t\tb.xml"].join(
			"\n",
		),
	);
	assert.equal(await client.run("SELECT dict_get('one', 'v', number) FROM numbers(3)"), "-\nfirst\n-");
	assert.equal(await client.run("SELECT * FROM dictionary('two')"), "1\tknown.sh|a|b");
	assert.equal(await client.run("SELECT dict_get('d.one', 'v', 1)"), "-");
	assert.equal(
		await client.run("SELECT dict_get('bad', 'v', 1)"),
		"Code: 137. DB::Exception: bad: unknown dictionary layout type: nope. (UNKNOWN_ELEMENT_IN_CONFIG)",
	);
	assert.equal(await client.run("CREATE DATABASE dicts ENGINE = Dictionary", "SELECT v FROM dicts.one"), "first");

	// A change of the comment loads nothing again, another one does.
	files.set("a.xml", define("one", program("first"), "<flat/>", "<comment>other</comment>"), define("two", program("second")));
	files.delete("b.xml");
	client.engine.dictionaries.readFiles();
	assert.equal(await client.run(lines.replace("status, ", "")), "\tone\tother\ta.xml\n\ttwo\t\ta.xml");
	await client.run("SYSTEM RELOAD DICTIONARY two");
	assert.equal(await client.run("SELECT v FROM dictionary('two')"), "second");
	assert.deepEqual(scripts.started.filter((command) => command === "first").length, 1);
	assert.match(await client.run("SELECT dict_get('bad', 'v', 1)"), /Dictionary \(`bad`\) not found/);

	// Files win over queries.
	files.set("c.xml", define("made", "<null/>", "<flat/>", "<database>default</database>"));
	client.engine.dictionaries.readFiles();
	const create = "CREATE DICTIONARY made (id uint64, v string) PRIMARY KEY id SOURCE(NULL()) LAYOUT(FLAT()) LIFETIME(0)";
	assert.equal(await client.run(create), "Code: 387. DB::Exception: Dictionary default.made already exists. (DICTIONARY_ALREADY_EXISTS)");
	await client.engine.stop();
});

test("dictionaries over programs", async () => {
	const files = new FakeFiles();
	const scripts = new FakeScripts((command, keys) => {
		const value = command === "keys only values" ? "" : command === "pool" ? `\t${keys.length} keys` : `\t${command}`;
		return keys
			.map(
				(key) => `${key}${value}
`,
			)
			.join("");
	});
	files.set(
		"a.xml",
		define("asked", program("keys"), "<direct/>").replace("<lifetime>0</lifetime>", ""),
		define("hidden", program("keys only values", "<implicit_key>1</implicit_key>"), "<cache><size_in_cells>10</size_in_cells></cache>"),
		define("pool", program("pool", "<send_chunk_header>1</send_chunk_header>", "executable_pool"), "<direct/>").replace(
			"<lifetime>0</lifetime>",
			"",
		),
		define("away", program("none.sh", "<execute_direct>1</execute_direct>")),
	);
	const client = await start({ scripts, dictionaries: { files, loadsAtOnce: () => true } });
	assert.equal(await client.run("SELECT dict_get('asked', 'v', number) FROM numbers(2)"), "keys\nkeys");
	assert.equal(await client.run("SELECT dict_get('hidden', 'v', number) FROM numbers(2)"), "0\n1");
	for (const count of [2, 3]) {
		const expected = Array.from({ length: count }, () => `${count} keys`).join("\n");
		assert.equal(await client.run(`SELECT dict_get('pool', 'v', number) FROM numbers(${count})`), expected);
	}
	assert.equal(scripts.started.filter((command) => command === "pool").length, 1);
	assert.match(
		await client.run("SELECT * FROM dictionary('pool')"),
		/ExecutablePoolDictionarySource does not support loadAll method. \(UNSUPPORTED/,
	);
	assert.match(
		await client.run("SELECT dict_get('away', 'v', 1)"),
		/Executable file none.sh does not exist inside user scripts folder \/user_scripts\//,
	);
	const refused =
		"SELECT 1; CREATE DICTIONARY d (id uint64, v string) PRIMARY KEY id SOURCE(EXECUTABLE(COMMAND 'x' FORMAT 'TSV')) LAYOUT(FLAT()) LIFETIME(0)";
	const made = await client.run(refused.slice(10));
	assert.match(
		made,
		/Dictionaries with executable dictionary source are not allowed to be created from DDL query. \(DICTIONARY_ACCESS_DENIED\)/,
	);
	// They are loaded when they are made.
	const late = "CREATE DICTIONARY late (id uint64, v string) PRIMARY KEY id LAYOUT(FLAT()) LIFETIME(0)";
	assert.match(await client.run(`${late} SOURCE(FILE(PATH '/none.csv' FORMAT 'CSV'))`), /File path \/none.csv is not inside/);
	const status = "SELECT status FROM system.dictionaries WHERE name = 'late'";
	assert.equal(await client.run(status), "");
	assert.equal(await client.run(`${late} SOURCE(NULL())`, status), "LOADED");
	await client.engine.stop();
});

test("patterns of files", (context) => {
	const folder = mkdtempSync(join(tmpdir(), "patterns-"));
	context.after(() => rmSync(folder, { recursive: true }));
	mkdirSync(join(folder, "sub"));
	for (const name of ["a_dictionary.xml", "b_dictionary.xml", "c.xml", "[x].xml", "sub/d_dictionary.xml"])
		writeFileSync(join(folder, name), "");
	const find = (pattern: string): string[] => matchingFiles(join(folder, pattern)).map((path) => path.slice(folder.length + 1));
	assert.deepEqual(find("*_dictionary.*ml"), ["a_dictionary.xml", "b_dictionary.xml"]);
	assert.deepEqual(find("*/*.xml"), ["sub/d_dictionary.xml"]);
	assert.deepEqual(find("[!a-b]*.xml"), ["[x].xml", "c.xml"]);
	assert.deepEqual(find("\\[x].xml"), ["[x].xml"]);
	assert.deepEqual(find("?.xml"), ["c.xml"]);
	assert.deepEqual(find("c.xml"), ["c.xml"]);
	assert.deepEqual(find("none.xml"), []);
});
