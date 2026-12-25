import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../../src/server/config/load.ts";
import { readMemoryLimits } from "../../src/server/config/memory.ts";
import { Configuration } from "../../src/server/config/node.ts";
import { parseXml } from "../../src/server/config/xml.ts";
import { parseYaml } from "../../src/server/config/yaml.ts";

test("a configuration in YAML has the elements that the same one in XML has", () => {
	const xml = parseXml(
		`<?xml version="1.0"?><proton><!-- c --><a>1 &amp; 2</a><list>x</list><list>y</list><m k="v"><n>3</n></m><e/></proton>`,
	);
	const yaml = parseYaml(`a: '1 & 2'  # c\nlist:\n  - x\n  - y\nm:\n  '@k': v\n  n: 3\ne:\n`);
	assert.deepEqual(yaml, xml);
});

test("limits of memory come from the settings and from the memory that there is", () => {
	const read = (xml: string) => readMemoryLimits(new Configuration(parseXml(`<proton>${xml}</proton>`)), 1000 * 2 ** 20);
	const size = (mebibytes: number): number => mebibytes * 2 ** 20;
	const usual = read("");
	assert.deepEqual(usual.limits, { total: size(900), merges: size(500), query: size(800) });
	assert.deepEqual(usual.notes[0], [
		"information",
		"Setting max_server_memory_usage was set to 900.00 MiB (1000.00 MiB available * 0.90 max_server_memory_usage_to_ram_ratio)",
	]);
	const small = read(`<max_server_memory_usage>${size(300)}</max_server_memory_usage>`);
	assert.deepEqual(small.limits, { total: size(300), merges: size(300), query: size(800) });
	assert.deepEqual(small.notes[1], [
		"warning",
		"Setting merges_mutations_memory_usage_soft_limit was lowered to 300.00 MiB to not exceed max_server_memory_usage (300.00 MiB)",
	]);
	const large = `<max_server_memory_usage>${size(5000)}</max_server_memory_usage>`;
	const ratios = "<max_server_memory_usage_to_ram_ratio>0.5</max_server_memory_usage_to_ram_ratio>";
	const other = "<max_query_memory_usage_to_ram_ratio>0</max_query_memory_usage_to_ram_ratio>";
	assert.deepEqual(read(large + ratios + other).limits, { total: size(500), merges: size(500), query: 0 });
});

test("texts of several lines, flow style and references in YAML", () => {
	const config = new Configuration(
		parseYaml("engine: |-\n    engine Stream\n         order by x\nf: {a: [1, 2], b: 'q'}\nbase: &b\n  p: 1\nother:\n  <<: *b\n  q: 2\n"),
	);
	assert.equal(config.get("engine"), "engine Stream\n     order by x");
	assert.deepEqual(config.list("f", "a"), ["1", "2"]);
	assert.equal(config.get("other.p"), "1");
	assert.equal(config.get("other.q"), "2");
});

test("files beside a configuration change it, and values come from the environment", () => {
	const folder = mkdtempSync(join(tmpdir(), "timeplus-config-"));
	try {
		mkdirSync(join(folder, "config.d"));
		writeFileSync(join(folder, "config.xml"), "<proton><a>1</a><b><c>2</c><d>3</d></b><r><x>1</x></r><p from_env='SRV_PORT'/></proton>");
		writeFileSync(join(folder, "config.d", "more.yaml"), "a: 5\nb:\n  c:\n    '@remove': 1\nr:\n  '@replace': 1\n  y: 2\n");
		const config = new Configuration(loadConfig(join(folder, "config.xml"), undefined, { SRV_PORT: "77" }), new Map([["z.port", "9"]]));
		assert.deepEqual(
			["a", "b.c", "b.d", "r.x", "r.y", "p", "z.port"].map((path) => config.get(path)),
			["5", undefined, "3", undefined, "2", "77", "9"],
		);
	} finally {
		rmSync(folder, { recursive: true });
	}
});

test("values from the command line take the place of a list, and names that look like a mistake are found", () => {
	const root = parseXml(
		"<proton><listen_host>::</listen_host><listen_host>0.0.0.0</listen_host><a><prot>1</prot></a><mine>1</mine></proton>",
	);
	const config = new Configuration(root, new Map([["loger.level", "debug"]]));
	assert.deepEqual(config.list("", "listen_host"), ["::", "0.0.0.0"]);
	assert.equal(new Configuration(root, new Map([["listen_host", "127.0.0.1"]])).list("", "listen_host").join(), "127.0.0.1");
	assert.equal(config.number("a.port", 5), 5);
	assert.equal(config.section("a")?.has("nothing"), false);
	assert.equal(config.string("logger.level"), "");
	assert.deepEqual(config.misspelled(), [
		["loger.level", ["logger.level"]],
		["a.prot", ["a.port"]],
	]);
	assert.throws(() => config.section("a")!.number("prot[1]", 0) || config.bool("listen_host"), {
		message: "The value of listen_host in the configuration is not a valid yes or no: ::",
	});
});
