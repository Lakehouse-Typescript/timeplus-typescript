import assert from "node:assert/strict";
import { test } from "node:test";
import { ColumnConst } from "../../src/columns/index.ts";
import { Settings } from "../../src/common/settings.ts";
import { argument, callFunction } from "../../src/functions/core/define.ts";
import type { FunctionContext } from "../../src/functions/function.ts";
import "../../src/functions/hashing/index.ts";
import { parseType } from "../../src/types/index.ts";

const settings = new Settings([["allow_experimental_hash_functions", "1"]]);
const context = { settings } as unknown as FunctionContext;

/** An argument as `value::type`; a constant if the type starts with `=`. */
type Given = [type: string, value: unknown];

function run(name: string, args: readonly Given[]): unknown {
	const columns = args.map(([text, value]) => {
		const type = parseType(text.replace("=", ""));
		const column = type.columnOf([value as never]);
		return argument(type, text.startsWith("=") ? new ColumnConst(column, 1) : column);
	});
	return callFunction(name, columns, 1, context).column.get(0);
}

const hex = (text: unknown) => Buffer.from(text as string, "latin1").toString("hex");

test("hashes of any arguments", () => {
	const abc: Given = ["string", "abc"];
	const a: Given = ["string", "a"];
	const b: Given = ["string", "b"];
	const one: Given = ["uint8", 1];
	const expected: [name: string, args: Given[], result: unknown][] = [
		["city_hash64", [], 16324913028386710556n],
		["city_hash64", [one, a, ["array(float64)", [1.5, 2]]], 9948501887537783449n],
		["sip_hash64", [abc, ["uint8", 5]], 3370459231828446150n],
		["sip_hash64", [["=uint8", 5], one], 17634310678081269319n],
		["half_md5", [abc, one], 1230921960100557646n],
		["xx_hash32", [a, b], 1353805580],
		["xx_hash64", [a, b], 14756808377901732262n],
		["xxh3", [a, one], 977956593189362609n],
		[
			"wy_hash64",
			[
				["string", "ClickHouse"],
				["string", "efesto"],
			],
			14907544663588610061n,
		],
		["murmur_hash2_32", [a, b], 2171431463],
		["murmur_hash3_64", [a, b], 18305627054227103971n],
		["java_hash", [abc], 96354],
		["java_hash", [["int64", -5000000000n]], 705032702],
		["hive_hash", [["string", "xyzzy"]], 114548376],
		["farm_hash64", [a, one], 9435956406127488341n],
		["farm_fingerprint64", [a, one], 1408376547489760543n],
		["metro_hash64", [a, one], 9478229582222957089n],
	];
	for (const [name, args, result] of expected) assert.equal(run(name, args), result, name);
	assert.equal(hex(run("sip_hash128", [abc, ["tuple(uint8, string)", [1, "x"]]])), "984839df16a43e51d29713414c542532");
	assert.equal(hex(run("murmur_hash3_128", [a, b])), "ae1329b79bab34f991e2ec6715f7f92f");
	assert.throws(() => run("java_hash", [one]), /Unsigned types are not supported/);
});

test("hashes of one argument and buckets", () => {
	const expected: [name: string, args: Given[], result: unknown][] = [
		["crc32", [["string", "abc"]], 891568578],
		["int_hash32", [["int8", -1]], 3545659993],
		["int_hash64", [["int8", -1]], 14600443904207254319n],
		["weak_hash32", [["array(uint8)", [1, 2]]], 2637224327],
		[
			"url_hash",
			[
				["string", "http://a.b/c/d?e"],
				["=uint8", 1],
			],
			8221617853224851587n,
		],
		["url_hash", [["string", "http://a.b/"]], 16080275394145983356n],
		[
			"hashid",
			[
				["uint64", 12345n],
				["=string", "salt"],
				["=uint8", 12],
			],
			"qzxkX4j1kZWa",
		],
		[
			"jump_consistent_hash",
			[
				["uint32", 123456789],
				["=uint8", 100],
			],
			34,
		],
		[
			"yandex_consistent_hash",
			[
				["uint32", 123456789],
				["=uint16", 1000],
			],
			0,
		],
	];
	for (const [name, args, result] of expected) assert.equal(run(name, args), result, name);
	assert.equal(hex(run("md4", [["string", "abc"]])), "a448017aaf21d8525fc10ae87aa6729d");
});

test("a salt of any bytes gives a text", () => {
	const salts = Array.from({ length: 256 }, (_, byte) => String.fromCharCode(byte, 255 - byte, 128, byte));
	for (const salt of salts)
		assert.match(
			run("hashid", [
				["uint64", 7n],
				["=string", salt],
				["=uint8", 40],
			]) as string,
			/^[a-zA-Z0-9]{40}$/,
		);
	assert.throws(
		() =>
			run("hashid", [
				["uint64", 7n],
				["=string", "x"],
				["=uint8", 1],
				["=string", "abc"],
			]),
		/at least 16 unique/,
	);
});

test("hashes of similar texts", () => {
	const words: Given = ["string", "one two three four five six"];
	const two: Given = ["=uint8", 2];
	assert.equal(run("ngram_sim_hash", [["string", "ClickHouse"]]), 1627567969n);
	assert.equal(run("ngram_sim_hash", [["string", ""]]), 2n ** 64n - 1n);
	assert.equal(run("word_shingle_sim_hash", [words, two]), 6663n);
	const text = Buffer.from("漢字かな交じり文").toString("latin1");
	assert.deepEqual(run("ngram_min_hash_utf8", [["string", text]]), [7932165041448739535n, 16202232926568519235n]);
	assert.deepEqual(run("word_shingle_min_hash_arg", [words, two, two]), [
		["four five", "three four"],
		["three four", "four five"],
	]);
	assert.throws(
		() =>
			run("ngram_min_hash", [
				["string", ""],
				["=uint8", 26],
			]),
		/cannot be greater then 25/,
	);
});
